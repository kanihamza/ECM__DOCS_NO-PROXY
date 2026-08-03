#!/usr/bin/env node
/**
 * Static ES-module graph checker.
 *
 * Walks every relative `import` / `export … from` / `import()` specifier reachable
 * from each app's entry points and asserts the target exists on disk.
 *
 * This exists because 12 config modules were referenced by the runtime but never
 * committed. Because they are STATIC imports, resolution failed before core/boot.js
 * could run its try/catch — so no error was thrown, no `pageerror` fired, and the app
 * simply held its boot spinner forever. Nothing in the repository detected it.
 *
 * The check is deliberately dependency-free and does not need a browser, so it can run
 * as the very first CI step and fail fast.
 *
 * Usage:  node tests/check-imports.mjs [--json]
 * Exit:   0 = every relative import resolves, 1 = at least one is missing
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSON_OUT = process.argv.includes('--json');

/**
 * HTML entry points. Every page of every app, not just the two module-based ones.
 *
 * AUDIT F-014. This list used to hold `index.html` and `ECM_ActivityHub_Portal/index.html`,
 * which left `document-portal/` (6 pages) and `newack/` (3 pages) entirely unchecked — two of
 * the four applications in the repository. The gap was not an oversight in the list so much as
 * in the premise: those two apps load CLASSIC scripts, not modules, so adding them here alone
 * would have added zero coverage and looked like a fix.
 *
 * Both tag styles fail the same way — a `src` that was never committed leaves a page that
 * loads, renders its markup, and does nothing, with no error a user would see. So classic
 * `<script src>` targets are checked for existence too (they are not walked for imports;
 * they have none to walk).
 */
const HTML_ENTRIES = [
  'index.html',
  'ECM_ActivityHub_Portal/index.html',
  'document-portal/index.html',
  'document-portal/submit.html',
  'document-portal/track.html',
  'document-portal/support.html',
  'document-portal/admin.html',
  'document-portal/404.html',
  'newack/index.html',
  'newack/ack.html',
  'newack/email.html',
];

/** Extra roots that are loaded dynamically rather than via a module tag. */
const EXTRA_ENTRIES = [];

/**
 * Scripts that are OPTIONAL by design and whose absence is not a defect. Each is loaded with
 * `onerror="void 0"` precisely because it is git-ignored local configuration; a clean clone
 * has none of them, and failing on that would make the check fail out of the box.
 */
const OPTIONAL_SCRIPTS = new Set([
  'config/config.local.js',
  'ECM_ActivityHub_Portal/config.local.js',
  'document-portal/config.local.js',
  'newack/config.local.js',
]);

const rel = p => path.relative(ROOT, p).split(path.sep).join('/');

/**
 * Every local `<script src>` in a page, split by whether it is a module.
 * `module` entries seed the import graph; `classic` entries are existence-checked only.
 */
function scriptsFrom(htmlPath) {
  const abs = path.join(ROOT, htmlPath);
  if (!fs.existsSync(abs)) return { module: [], classic: [], missingPage: true };
  const html = fs.readFileSync(abs, 'utf8');
  const out = { module: [], classic: [], missingPage: false };
  // <script … src="…">  (attribute order independent)
  const tagRe = /<script\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(html))) {
    const attrs = m[1];
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (!src || /^(https?:)?\/\//i.test(src) || src.startsWith('data:')) continue;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(htmlPath), src));
    out[/type\s*=\s*["']module["']/i.test(attrs) ? 'module' : 'classic'].push(resolved);
  }
  return out;
}

/**
 * Match static and dynamic module specifiers.
 * Groups: 1 = `from '…'` / bare `import '…'`, 2 = `import('…')`.
 */
const SPEC_RE =
  /(?:^|[^\w$.])(?:import|export)\s*(?:[\s\S]*?\sfrom\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function scan(file, seen, missing, edges) {
  if (seen.has(file)) return;
  seen.add(file);

  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) return; // reported by whoever referenced it
  const src = fs.readFileSync(abs, 'utf8');

  let m;
  SPEC_RE.lastIndex = 0;
  while ((m = SPEC_RE.exec(src))) {
    const spec = m[1] ?? m[2];
    if (!spec || !spec.startsWith('.')) continue; // bare specifiers are not our concern
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
    edges.push([file, target]);
    if (fs.existsSync(path.join(ROOT, target))) scan(target, seen, missing, edges);
    else missing.push({ from: file, spec, target });
  }
}

const pages = HTML_ENTRIES.map(p => ({ page: p, ...scriptsFrom(p) }));
const missingPages = pages.filter(p => p.missingPage).map(p => p.page);

const entries = [...pages.flatMap(p => p.module), ...EXTRA_ENTRIES];
const seen = new Set();
const missing = [];
const edges = [];
entries.forEach(e => scan(e, seen, missing, edges));

// Classic <script src> targets: existence only. An optional local config is not a defect.
const classicMissing = [];
let classicChecked = 0;
for (const p of pages) {
  for (const target of p.classic) {
    if (OPTIONAL_SCRIPTS.has(target)) continue;
    classicChecked++;
    if (!fs.existsSync(path.join(ROOT, target))) classicMissing.push({ from: p.page, target });
  }
}

// Group by missing target so one absent file is reported once, with all its importers.
const byTarget = new Map();
for (const x of missing) {
  if (!byTarget.has(x.target)) byTarget.set(x.target, new Set());
  byTarget.get(x.target).add(x.from);
}

const report = {
  pagesChecked: HTML_ENTRIES.length,
  missingPages,
  entries,
  modulesReachable: seen.size,
  edges: edges.length,
  missingTargets: [...byTarget.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([target, from]) => ({ target, importedBy: [...from].sort() })),
  brokenEdges: missing.length,
  classicScriptsChecked: classicChecked,
  missingClassicScripts: classicMissing.sort((a, b) => a.target.localeCompare(b.target)),
};

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`pages checked    : ${report.pagesChecked}`);
  console.log(`module entries   : ${entries.join(', ') || '(none)'}`);
  console.log(`modules reachable: ${report.modulesReachable}`);
  console.log(`import edges     : ${report.edges}`);
  console.log(`classic scripts  : ${report.classicScriptsChecked}`);

  if (missingPages.length) {
    console.log(`\n❌ ${missingPages.length} listed page(s) do not exist:\n`);
    for (const p of missingPages) console.log(`  ${p}`);
    console.log('\nRemove them from HTML_ENTRIES, or restore the page.');
  }
  if (report.missingTargets.length) {
    console.log(`\n❌ ${report.missingTargets.length} missing import target(s), ${report.brokenEdges} broken edge(s):\n`);
    for (const { target, importedBy } of report.missingTargets) {
      console.log(`  ${target}`);
      for (const f of importedBy) console.log(`      imported by ${f}`);
    }
  }
  if (classicMissing.length) {
    console.log(`\n❌ ${classicMissing.length} classic <script src> target(s) missing:\n`);
    for (const { from, target } of classicMissing) console.log(`  ${target}\n      referenced by ${from}`);
  }
  if (!missingPages.length && !report.missingTargets.length && !classicMissing.length) {
    console.log('\n✅ every module import and script src resolves on disk');
  }
  console.log('');
}

if (!entries.length && !classicChecked) {
  console.error('No script entry points found at all — check HTML_ENTRIES in this file.');
  process.exit(1);
}
process.exit(report.missingTargets.length || classicMissing.length || missingPages.length ? 1 : 0);
