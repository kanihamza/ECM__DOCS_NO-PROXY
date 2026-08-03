#!/usr/bin/env node
/**
 * One-command local setup.
 *
 *   npm run setup
 *
 * Writes the two git-ignored config.local.js files the platform expects, seeded from
 * placeholders (or from your environment, see below). Nothing is committed — both targets
 * are in .gitignore.
 *
 * Idempotent. Never overwrites an existing config.local.js unless --force is passed,
 * so a hand-edited file is safe.
 *
 * ── WHY THIS NO LONGER READS ECM_DOCS_DEV.zip ────────────────────────────────────────
 * This script used to recover live Power Automate endpoint URLs by extracting
 *   DGO_Targets_References/NITDA_operations_manifest_ai_ready_UNREDACTED-1.json
 * from ECM_DOCS_DEV.zip. A Power Automate HTTP-trigger URL carries its SAS signature in
 * the query string, so possession of the URL IS the credential — that made `npm run setup`
 * an active credential-distribution path: anyone who could clone the repository could mint
 * a working config with one command, leaving no trace at the flow.
 *
 * Endpoints now come from the environment or from you. Supply them one of three ways:
 *
 *   1. Environment variables — one per contract key, prefixed DGO_ENDPOINT_ :
 *        DGO_ENDPOINT_FETCH_ACTIVITIES="https://…/invoke?sig=…" npm run setup
 *      Or point at a dotenv-style file (KEY=VALUE per line, # comments allowed):
 *        npm run setup -- --from-env-file ./endpoints.env
 *
 *   2. A JSON file you control, shaped { "FETCH_ACTIVITIES": "https://…", … } :
 *        npm run setup -- --from-json ./my-endpoints.json
 *
 *   3. Nothing at all — placeholders are written and every call fails gracefully.
 *      Diagnostics reports each unconfigured contract. Fill in
 *      config/config.local.js by hand when you have rotated URLs.
 *
 * Neither the env file nor the JSON file should live inside the repository; if one must,
 * add it to .gitignore first. This script never reads, extracts from, or writes to any
 * archive.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGV = process.argv.slice(2);
const FORCE = ARGV.includes('--force');

const ENV_PREFIX = 'DGO_ENDPOINT_';
const PLACEHOLDER = 'https://YOUR_ENV.api.powerplatform.com/powerautomate/.../invoke?sig=ROTATE_ME';

const ok = s => console.log(`  ✅ ${s}`);
const info = s => console.log(`  ·  ${s}`);
const warn = s => console.log(`  ⚠️  ${s}`);

function argValue(flag) {
  const i = ARGV.indexOf(flag);
  return i === -1 ? null : ARGV[i + 1] || null;
}

/** KEY=VALUE per line; `#` comments and blank lines ignored; surrounding quotes stripped. */
function parseEnvFile(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const eq = s.indexOf('=');
    if (eq === -1) continue;
    const k = s.slice(0, eq).trim();
    let v = s.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (k) out[k] = v;
  }
  return out;
}

/**
 * Collect endpoints from the environment and any explicitly-passed file.
 * Later sources win: process env  <  --from-env-file  <  --from-json.
 */
function collectEndpoints(keys) {
  const found = {};
  const sources = {};

  const take = (bag, label, strip) => {
    for (const [rawKey, value] of Object.entries(bag)) {
      const key = strip && rawKey.startsWith(ENV_PREFIX) ? rawKey.slice(ENV_PREFIX.length) : rawKey;
      if (!keys.includes(key)) continue;
      if (typeof value !== 'string' || !value.trim()) continue;
      found[key] = value.trim();
      sources[key] = label;
    }
  };

  take(process.env, 'environment', true);

  const envFile = argValue('--from-env-file');
  if (envFile) {
    const abs = path.resolve(process.cwd(), envFile);
    if (!fs.existsSync(abs)) { warn(`--from-env-file: not found — ${abs}`); process.exit(1); }
    take(parseEnvFile(fs.readFileSync(abs, 'utf8')), path.basename(abs), true);
  }

  const jsonFile = argValue('--from-json');
  if (jsonFile) {
    const abs = path.resolve(process.cwd(), jsonFile);
    if (!fs.existsSync(abs)) { warn(`--from-json: not found — ${abs}`); process.exit(1); }
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(abs, 'utf8')); }
    catch (e) { warn(`--from-json: not valid JSON — ${e.message}`); process.exit(1); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warn('--from-json: expected an object of { CONTRACT_KEY: "url" }');
      process.exit(1);
    }
    take(parsed, path.basename(abs), false);
  }

  return { found, sources };
}

function writeIfAbsent(file, contents, label) {
  const abs = path.join(ROOT, file);
  if (fs.existsSync(abs) && !FORCE) { info(`${label} already exists — left untouched (use --force to replace)`); return false; }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  ok(`${label} written → ${file}`);
  return true;
}

console.log('\nDGO Digital Operations — local setup\n');

const { EndpointKeys } = await import('../config/endpoints.config.js');
const { found, sources } = collectEndpoints(EndpointKeys);
const unset = EndpointKeys.filter(k => !found[k]);

if (Object.keys(found).length) {
  console.log('  Endpoints supplied:');
  for (const k of EndpointKeys) {
    if (found[k]) console.log(`    ✅ ${k}  (from ${sources[k]})`);
  }
} else {
  console.log('  No endpoints supplied — writing placeholders.');
  console.log(`  Set ${ENV_PREFIX}<CONTRACT_KEY>, or pass --from-env-file / --from-json.`);
  console.log('  See the header of scripts/setup-local.mjs for the three ways to supply them.');
}
console.log('');

/* Values are embedded as JSON string literals, so a URL cannot break out of the literal
   and inject code into the generated config. */
const endpointBody = EndpointKeys
  .map(k => `    ${JSON.stringify(k)}: ${JSON.stringify(found[k] || PLACEHOLDER)},${found[k] ? '' : '   // UNCONFIGURED'}`)
  .join('\n');

const rootCfg = `// GENERATED by "npm run setup" — git-ignored, never committed.
//
// Power Automate HTTP-trigger URLs carry their SAS signature in the query string, so each
// value below is a CREDENTIAL. Do not commit this file, paste it into an issue, or copy it
// into an archive. Rotate in Power Automate and re-run with --force when it changes.
//
// ${unset.length} contract(s) are unconfigured and left as placeholders:
//   ${unset.join(', ') || '(none)'}
// Those calls fail gracefully — Diagnostics reports them as unconfigured.

window.DGO_CONFIG = {
  endpoints: {
${endpointBody}
  },

  // Authentication stays INERT for local testing: no sign-in, no token, identity comes
  // from the local profile exactly as it does today. Set enabled:true only once the
  // proxy is deployed and an Entra app is registered — see AUTHENTICATION_CONTRACT.md.
  auth: { enabled: false }
};
`;

const portalCfg = `// GENERATED by "npm run setup" — git-ignored, never committed.
// The ECM Activity Hub Portal talks to a single gateway URL.
window.DGO_CONFIG = Object.assign(window.DGO_CONFIG || {}, {
  API_URL: ${JSON.stringify(found.SUBSIDIARY_ACTIONS || found.DYNAMIC_ACTIONS || PLACEHOLDER)},

  // Local-only identity, ignored once authentication is enforced. The route guard in
  // js/core/router.js evaluates ROUTE_ROLES in both postures, so "Officer" cannot open
  // /admin, /audit or /directory. Use "SystemAdmin" to work on those screens locally.
  // See ECM_ActivityHub_Portal/config.example.js.
  devIdentity: { email: 'operator@localhost', name: 'Development Operator', role: 'Officer' }
});
`;

writeIfAbsent('config/config.local.js', rootCfg, 'Root runtime config');
writeIfAbsent('ECM_ActivityHub_Portal/config.local.js', portalCfg, 'ECM Portal config');

console.log(`\n  ${Object.keys(found).length} of ${EndpointKeys.length} endpoint contracts configured.`);
if (unset.length) console.log(`  Unconfigured: ${unset.join(', ')}`);

console.log(`
  Ready. Start everything with:

     npm start

  Then open:
     Root runtime    http://localhost:8080/
     ECM Portal      http://localhost:8080/ECM_ActivityHub_Portal/
     Document Portal http://localhost:8080/document-portal/

  Check wiring at  http://localhost:8080/#/diagnostics  (URLs are redacted there).
`);
