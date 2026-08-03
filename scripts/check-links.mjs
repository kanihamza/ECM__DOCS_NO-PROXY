#!/usr/bin/env node
/**
 * Link / asset checker.
 *
 * Starts http-server, then crawls every application's entry page and asserts that every
 * SAME-ORIGIN link and asset resolves. A stylesheet, image, page or script that a page
 * references but that is not on disk produces a page which loads and is quietly broken —
 * this is what catches that.
 *
 * ── Two things this deliberately does NOT do ─────────────────────────────────────────────
 *
 * 1. It does not check external hosts. Whether nitda.gov.ng answers today is not a fact
 *    about this repository, and a check that fails for that reason teaches people to ignore
 *    it. Every off-origin URL is skipped, so the result depends only on the tree.
 *    Run with --external to include them; that mode is informational and never gates.
 *
 * 2. It does not invoke tooling through `npx`. `npx` consults the registry before running,
 *    so on a sandboxed or offline machine the crawl appeared to hang for minutes when
 *    nothing was actually being crawled — the crawls themselves take under a second each.
 *    The local binaries in node_modules/.bin are used directly, which is also what makes
 *    this check fast and deterministic enough to gate on.
 *
 * Usage:  node scripts/check-links.mjs [--external]
 * Exit:   0 = every same-origin link resolves, 1 = at least one does not
 */

import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8081; // separate port so it does not conflict with the test server
const INCLUDE_EXTERNAL = process.argv.includes('--external');

const bin = name => {
  const p = path.join(ROOT, 'node_modules', '.bin', name);
  if (!fs.existsSync(p)) {
    console.error(`Missing ${name} — run "npm ci" first (looked in node_modules/.bin).`);
    process.exit(1);
  }
  return p;
};

/**
 * Anything not served by our own test server. A lookahead is used rather than listing CDN
 * hosts one by one: the previous list had to be extended every time a page gained a new
 * outbound link, and it had already fallen behind — nitda.gov.ng was being crawled for real.
 */
const SKIP_EXTERNAL = `^(?!http://localhost:${PORT}/)`;

/** Git-ignored local configuration: absent in a clean clone, and absence is not a defect. */
const SKIP_OPTIONAL = [
  `localhost:${PORT}/config/config\\.local\\.js$`,
  `localhost:${PORT}/ECM_ActivityHub_Portal/config\\.local\\.js$`,
  `localhost:${PORT}/document-portal/config\\.local\\.js$`,
  `localhost:${PORT}/newack/config\\.local\\.js$`,
];

/**
 * AUDIT F-014. document-portal/ and newack/ were not crawled at all — two of the four
 * applications in the repository. Both are multi-page (unlike the two SPAs, whose internal
 * navigation is hash routing a crawler cannot follow), so a broken href between their pages
 * is precisely the defect this check exists to catch, and precisely what it was not looking at.
 */
const ENTRY_PAGES = [
  'index.html',
  'ECM_ActivityHub_Portal/index.html',
  'document-portal/index.html',
  'newack/index.html',
];

async function main() {
  const server = spawn(bin('http-server'), ['.', '-p', String(PORT), '--cors', '-c-1', '--silent'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  await sleep(2000);

  const skip = [...(INCLUDE_EXTERNAL ? [] : [SKIP_EXTERNAL]), ...SKIP_OPTIONAL].join('|');
  const failed = [];

  try {
    for (const page of ENTRY_PAGES) {
      const url = `http://localhost:${PORT}/${page}`;
      console.log(`\nChecking links in: ${url}`);
      try {
        execFileSync(
          bin('linkinator'),
          [url, '--skip', skip, '--format', 'text', '--timeout', '10000'],
          // Hard ceiling per entry point. Same-origin crawls finish in well under a second;
          // anything approaching this limit is a hang, and a hang should fail, not stall CI.
          { cwd: ROOT, stdio: 'inherit', timeout: 120_000 }
        );
      } catch (err) {
        if (err?.killed || err?.signal === 'SIGTERM') console.error(`\n✗ Timed out after 120s crawling ${url}`);
        failed.push(page);
      }
    }
  } finally {
    server.kill();
  }

  if (failed.length) {
    console.error(`\n❌ Broken links under: ${failed.join(', ')}`);
  } else {
    console.log(
      `\n✅ every same-origin link resolves across ${ENTRY_PAGES.length} entry pages` +
        (INCLUDE_EXTERNAL ? ' (external hosts included)' : '')
    );
  }

  // --external is advisory: an unreachable third-party host is not a defect in this tree.
  process.exit(failed.length && !INCLUDE_EXTERNAL ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
