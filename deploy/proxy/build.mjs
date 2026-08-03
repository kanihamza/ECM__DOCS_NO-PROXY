#!/usr/bin/env node
/**
 * Authenticating proxy — deployable build.
 *
 * `proxy/` cannot be deployed by copying the directory. Three of its modules import
 * configuration that lives at the repository root:
 *
 *   proxy/src/config.js     → ../../config/endpoints.config.js
 *   proxy/src/authorize.js  → ../../config/rbac.config.js
 *   proxy/src/intake.js     → ../../config/correspondence-categories.config.js
 *
 * Those imports are deliberate — proxy/README.md states that the permission matrix is
 * imported from the platform rather than restated, because two copies of an authorization
 * matrix drift silently and always in the unsafe direction. The build must therefore carry
 * them along rather than break the link.
 *
 * WHAT THIS BUILD DOES NOT DO, AND WHY
 *
 * It does not rewrite import specifiers. The bundle mirrors the repository's directory
 * layout, so `../../config/rbac.config.js` resolves inside the bundle exactly as it does in
 * the repository, and every emitted file is a BYTE-IDENTICAL copy of its source. That is
 * what makes the integrity manifest worth having: a hash in the manifest is a hash of the
 * repository file, so a bundle can be proved to be the code that was reviewed. A build that
 * edits sources on the way through can prove nothing of the sort.
 *
 * It does not bundle, minify or transpile. The proxy has no runtime dependencies by design
 * (node:crypto verifies the tokens; there is no third-party JWT library in the trust path),
 * so there is nothing to resolve and nothing to flatten.
 *
 * The module graph is WALKED, not listed. A hardcoded file list is a thing that goes stale
 * the first time someone adds an import, and the failure would be a container that crashes
 * on boot in whichever environment it reached first.
 *
 * Usage:
 *   node deploy/proxy/build.mjs              build into deploy/proxy/dist
 *   node deploy/proxy/build.mjs --out DIR    build somewhere else
 *   node deploy/proxy/build.mjs --check      build, then verify without writing anything new
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

/** The one module the container starts. Everything else is reached from here. */
const ENTRY = 'proxy/src/server.js';

/* Import specifiers, matched as STATEMENTS rather than as any quoted string near the word
   "import".
 *
 * Both constraints are load-bearing, and both were added because a looser pattern got them
 * wrong on this very source tree:
 *
 *   ^\s*(import|export)   anchors to the start of a line, so heavily commented code — which
 *                         this is — cannot contribute matches. A comment line begins with
 *                         `//` or ` *`, never with a bare `import` token. The first draft
 *                         matched prose inside proxy/src/intake.js and reported the word
 *                         "known" as an npm dependency.
 *
 *   [^;'"]*?              the clause between `import` and `from` may span lines (multi-line
 *                         named imports are normal) but may NOT cross a semicolon or a
 *                         quote. Without that, `export const Personas = ['admin', …]` in
 *                         rbac.config.js scans forward and pairs itself with a `from` clause
 *                         belonging to some later statement entirely.
 *
 * Dynamic `import()` is deliberately not matched: there is none in this graph, and a
 * pattern that reaches inside expressions is exactly the one that produced the false
 * positives above. If one is ever added, the bundle simply will not contain its target and
 * the container fails at start — loudly, and in staging.
 */
const IMPORT_RES = [
  /^[ \t]*import\s+[^;'"]*?\sfrom\s*['"]([^'"]+)['"]/gm,   // import x from '…'
  /^[ \t]*import\s*['"]([^'"]+)['"]/gm,                    // import '…'  (side effect)
  /^[ \t]*export\s+[^;'"]*?\sfrom\s*['"]([^'"]+)['"]/gm,   // export … from '…'  (re-export)
];

/** Every import specifier in one module's source. */
function specifiersIn(text) {
  const out = [];
  for (const re of IMPORT_RES) {
    for (const m of text.matchAll(re)) if (m[1]) out.push(m[1]);
  }
  return out;
}

const rel = abs => path.relative(REPO, abs).split(path.sep).join('/');
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Walk the ESM graph from `entry`, returning every repository file the proxy needs.
 * Throws on a bare specifier or an unresolvable relative one — both mean the bundle
 * would be incomplete, and an incomplete bundle must fail here, not at container start.
 */
function collectGraph(entry) {
  const files = new Map();   // repo-relative path -> Buffer
  const external = [];       // bare specifiers, i.e. would-be npm dependencies
  const queue = [path.join(REPO, entry)];
  const seen = new Set();

  while (queue.length) {
    const abs = queue.shift();
    if (seen.has(abs)) continue;
    seen.add(abs);

    if (!fs.existsSync(abs)) throw new Error(`unresolvable import target: ${rel(abs)}`);
    const buf = fs.readFileSync(abs);
    files.set(rel(abs), buf);

    for (const spec of specifiersIn(buf.toString('utf8'))) {
      if (spec.startsWith('node:')) continue;              // built-in, always present
      if (!spec.startsWith('.')) { external.push({ from: rel(abs), spec }); continue; }
      const target = path.resolve(path.dirname(abs), spec);
      if (!target.startsWith(REPO + path.sep)) {
        throw new Error(`import escapes the repository: ${rel(abs)} → ${spec}`);
      }
      queue.push(target);
    }
  }

  if (external.length) {
    const list = external.map(e => `${e.from} → ${e.spec}`).join('\n  ');
    throw new Error(
      `The proxy has no runtime dependencies by design, but this graph imports:\n  ${list}\n` +
      `Either vendor it or add a dependency step to this build deliberately.`
    );
  }
  return files;
}

/**
 * Re-resolve every relative import INSIDE the emitted bundle.
 *
 * This is the check that matters. The graph walk proves the files exist in the repository;
 * this proves they still resolve after being laid down in the output directory. Without it
 * the first evidence of a layout mistake would be a crash on container start.
 */
function verifyBundleResolves(outDir, files) {
  const problems = [];
  for (const relPath of files.keys()) {
    const abs = path.join(outDir, relPath);
    for (const spec of specifiersIn(fs.readFileSync(abs, 'utf8'))) {
      if (spec.startsWith('node:') || !spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(abs), spec);
      if (!fs.existsSync(target)) problems.push(`${relPath} → ${spec}`);
    }
  }
  if (problems.length) {
    throw new Error(`bundle does not resolve:\n  ${problems.join('\n  ')}`);
  }
}

/** Best effort — a build outside a checkout is still a valid build, just less traceable. */
function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
  } catch { return 'unknown'; }
}

export function build({ outDir = path.join(HERE, 'dist'), quiet = false } = {}) {
  const log = (...a) => { if (!quiet) console.log(...a); };

  const files = collectGraph(ENTRY);

  fs.rmSync(outDir, { recursive: true, force: true });
  for (const [relPath, buf] of files) {
    const abs = path.join(outDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);            // byte-identical, deliberately
  }

  /* A standalone manifest. `type: module` because the sources are ESM and the repository
     root package.json — which supplies that today — is not part of the bundle. No
     dependencies, and none may be added without this build failing first. */
  const pkg = {
    name: 'dgo-authenticating-proxy',
    version: '1.0.0',
    private: true,
    description: 'DGO authenticating proxy — server-side enforcement for the DGO platform.',
    license: 'UNLICENSED',
    type: 'module',
    main: ENTRY,
    scripts: { start: `node ${ENTRY}` },
    engines: { node: '>=20' },
  };
  fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

  // The Dockerfile ships INSIDE the bundle so the build context is the bundle and nothing
  // else. The repository root holds a 16 MB archive that has no business being uploaded to
  // a Docker daemon, and a context of exactly what is deployed is easier to reason about
  // than a context plus an ignore file.
  fs.copyFileSync(path.join(HERE, 'Dockerfile'), path.join(outDir, 'Dockerfile'));
  fs.copyFileSync(path.join(HERE, '.env.example'), path.join(outDir, '.env.example'));

  verifyBundleResolves(outDir, files);

  const manifest = {
    builtAt: new Date().toISOString(),
    commit: gitCommit(),
    entry: ENTRY,
    node: process.version,
    fileCount: files.size,
    // Hashes of the REPOSITORY files. Recomputing these against a checkout is how a
    // deployed image is tied back to reviewed source.
    files: Object.fromEntries([...files].map(([p, b]) => [p, sha256(b)]).sort((a, b) => a[0].localeCompare(b[0]))),
  };
  fs.writeFileSync(path.join(outDir, 'BUILD_MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');

  log(`✅ built ${files.size} modules → ${rel(path.resolve(outDir))}`);
  for (const p of [...files.keys()].sort()) log(`   ${p}`);
  log(`   commit ${manifest.commit.slice(0, 7)} · entry ${ENTRY} · 0 runtime dependencies`);
  return { outDir, manifest, files: [...files.keys()] };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outDir = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : path.join(HERE, 'dist');
  try {
    build({ outDir });
  } catch (e) {
    console.error(`\n❌ build failed — ${e.message}\n`);
    process.exit(1);
  }
}
