#!/usr/bin/env node
/**
 * Endpoint inventory — every Power Automate URL that exists anywhere, and whether the proxy
 * has somewhere to put it.
 *
 * WHY THIS EXISTS
 * The target architecture's load-bearing rule is that **no client holds a credential for the
 * systems of record — the proxy is the only component that does** (TARGET_ARCHITECTURE.md
 * §3.1). That rule is only true if the proxy can hold *all* of them. A workflow with no
 * configuration slot is a workflow that must keep being invoked from somewhere else, which
 * leaves exactly the credential-in-client-code problem the proxy was built to retire.
 *
 * So the question this answers is not "which endpoints does the platform call today" but
 * **"which endpoints exist at all, and is there a slot for each one"** — including flows
 * nothing currently calls, and flows that survive only inside the archive.
 *
 * SIGNATURES ARE NEVER PRINTED. Reproducing a credential to evidence it is what caused
 * F-003 in the first place. Each signature is reported as an 8-character SHA-256 prefix,
 * which is enough to count them and correlate across files, and useless for invoking a flow.
 *
 * Usage:  node deploy/proxy/endpoint-inventory.mjs [--json]
 * Exit:   0 always — this is a report, not a gate. The gate is tests/check-secrets.mjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

const { EndpointKeys } = await import(path.join(REPO, 'config/endpoints.config.js'));

/** Intake destinations. Not contract keys — see proxy/src/config.js for why they are separate. */
const INTAKE_SLOTS = ['INTAKE_SUBMISSION', 'INTAKE_UPLOAD', 'INTAKE_SUPPORT', 'INTAKE_STATUS', 'SCAN_UPLOAD'];

/* A trigger URL, anchored on the workflow GUID. The scheme is optional because the archive
   holds these line-wrapped and HTML-escaped as well as whole — requiring `https://` missed
   six signatures on the first pass, which is precisely the kind of undercount that makes an
   inventory worse than none. */
const TRIGGER = /\/workflows\/([0-9A-Fa-f]{32})\/triggers\/([^/\s"'`<>]+)\/[^\s"'`<>()\\]*?sig=([A-Za-z0-9_\-%]{20,})/g;

/* The name a URL was assigned to in code, read backwards from the URL. This is how a GUID
   becomes something a person can act on in the Power Automate console. */
const URL_START = /["'`]?(https?:\/\/[^\s"'`<>()\\]*?)$/;
const ASSIGNED_NAME = /["']?([A-Za-z_$][A-Za-z0-9_$]{2,})["']?\s*[:=]\s*$/;

/** Inferred code name → the proxy slot that will hold it. */
const NAME_TO_SLOT = Object.freeze({
  ...Object.fromEntries(EndpointKeys.map(k => [k, k])),
  LOOKUPS_URL: 'REFERENCE_DATA',
  SUPPORTING_ACTIONS_URL: 'SUBSIDIARY_ACTIONS',
  UNIVERSAL_DYNAMIC_ACTIONS_URL: 'DYNAMIC_ACTIONS',
  FORM_FLOW_URL: 'BULK_ASSIGNMENT_DIRECT',
  EMAILS: 'SUBSIDIARY_ACTIONS',
  submission: 'INTAKE_SUBMISSION',
  support: 'INTAKE_SUPPORT',
  tracking: null,        // portal tracking — read-back predates POST /intake/status
  API_GET: null,         // newack — the component was retired at D6(b)
  EVENT_INFO_URL: null,
  DOCS_API_URL: null,
});

const fingerprint = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);

const inventory = new Map();   // guid -> { sigs:Set, triggers:Set, names:Map, tracked:Set, archive:Set }
const entry = g => {
  if (!inventory.has(g)) inventory.set(g, { sigs: new Set(), triggers: new Set(), names: new Map(), tracked: new Set(), archive: new Set() });
  return inventory.get(g);
};

function scan(text, where, isTracked) {
  for (const m of text.matchAll(TRIGGER)) {
    const guid = m[1].toLowerCase();
    const e = entry(guid);
    e.sigs.add(fingerprint(m[3]));
    e.triggers.add(m[2]);
    (isTracked ? e.tracked : e.archive).add(where);

    // Walk back past the URL to whatever it was assigned to.
    const head = text.slice(Math.max(0, m.index - 400), m.index);
    const urlStart = URL_START.exec(head);
    const before = (urlStart ? head.slice(0, urlStart.index) : head).replace(/\s+$/, '');
    const named = ASSIGNED_NAME.exec(before);
    if (named) e.names.set(named[1], (e.names.get(named[1]) || 0) + 1);
  }
}

/* ── tracked files ── */
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 })
  .toString('utf8').split('\0').filter(Boolean);

const SKIP_BINARY = /\.(png|jpe?g|gif|ico|svg|woff2?|ttf|eot|pdf|docx|xlsx|pptx)$/i;
const archives = [];
for (const f of tracked) {
  if (f.endsWith('.zip')) { archives.push(f); continue; }
  if (SKIP_BINARY.test(f)) continue;
  try { scan(fs.readFileSync(path.join(REPO, f), 'utf8'), f, true); } catch { /* unreadable */ }
}

/* ── archives. Text in a container, not an opaque blob — skipping them is how nine
      signatures went unaudited until the ratchet started opening them. ── */
let archiveScanned = true;
for (const a of archives) {
  const abs = path.join(REPO, a);
  let members;
  try {
    members = execFileSync('unzip', ['-Z1', abs], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8').split('\n').filter(Boolean);
  } catch { archiveScanned = false; continue; }
  for (const member of members) {
    if (member.endsWith('/') || SKIP_BINARY.test(member) || member.endsWith('.zip')) continue;
    try {
      const raw = execFileSync('unzip', ['-p', abs, member], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      if (raw.includes(0)) continue;
      scan(raw.toString('utf8'), `${a}!${member}`, false);
    } catch { /* unreadable member */ }
  }
}

/* ── resolve each workflow to a slot ── */
const rows = [...inventory.entries()].map(([guid, e]) => {
  const ranked = [...e.names.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const known = ranked.filter(n => n in NAME_TO_SLOT);
  const name = known[0] || ranked[0] || '(unidentified)';
  const slot = known.length ? NAME_TO_SLOT[known[0]] : undefined;
  return {
    guid, name, slot: slot ?? null,
    resolved: known.length > 0,
    ambiguous: [...new Set(known.map(n => NAME_TO_SLOT[n]).filter(Boolean))].length > 1,
    alternates: known.slice(1),
    signatures: e.sigs.size,
    triggers: [...e.triggers],
    tracked: [...e.tracked],
    archiveMembers: e.archive.size,
  };
}).sort((a, b) => (a.slot || 'zzz').localeCompare(b.slot || 'zzz') || a.guid.localeCompare(b.guid));

const captured = rows.filter(r => r.slot);
const uncaptured = rows.filter(r => !r.slot);
const inTracked = rows.filter(r => r.tracked.length);
const totalSigs = new Set([...inventory.values()].flatMap(e => [...e.sigs])).size;
const slotsUsed = new Set(captured.map(r => r.slot));
const emptySlots = [...EndpointKeys, ...INTAKE_SLOTS].filter(k => !slotsUsed.has(k));

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ rows, totalSigs, archiveScanned }, null, 2));
  process.exit(0);
}

const pad = (s, n) => String(s).padEnd(n);
console.log(`\nEndpoint inventory — every Power Automate URL that exists anywhere\n`);
console.log(`  distinct workflows            ${inventory.size}`);
console.log(`  distinct signatures           ${totalSigs}`);
console.log(`  still in tracked files        ${inTracked.length}${inTracked.length ? '  ⚠️' : ''}`);
console.log(`  archive-only                  ${rows.length - inTracked.length}`);
console.log(`  captured by a proxy slot      ${captured.length}`);
console.log(`  NOT captured                  ${uncaptured.length}${uncaptured.length ? '  ⚠️' : ''}`);
if (!archiveScanned) console.log(`  ⚠️  an archive could not be opened — \`unzip\` missing. THIS REPORT IS INCOMPLETE.`);

console.log(`\n── Captured — a DGO_ENDPOINT_* variable exists for these\n`);
console.log(`  ${pad('proxy slot', 26)}${pad('workflow GUID', 34)}sigs  identified as`);
for (const r of captured) {
  console.log(`  ${pad(r.slot, 26)}${pad(r.guid, 34)}${pad(r.signatures, 6)}${r.name}` +
    (r.ambiguous ? `  ⚠️ also ${r.alternates.join(', ')}` : ''));
}

if (uncaptured.length) {
  console.log(`\n── NOT captured — no proxy slot. Each needs a decision before cutover\n`);
  for (const r of uncaptured) {
    console.log(`  ${pad(r.guid, 34)}${pad(r.signatures, 6)}${r.name}`);
    console.log(`  ${' '.repeat(34)}      ${r.tracked.length ? `tracked: ${r.tracked.join(', ')}` : `archive-only (${r.archiveMembers} members)`}`);
  }
  console.log(`\n  Two ways to resolve each, and only these two:`);
  console.log(`    DECOMMISSION  the flow is dead — delete the trigger at cutover, nothing to configure`);
  console.log(`    ADD A SLOT    the flow is live — it needs a contract key in config/endpoints.config.js`);
  console.log(`                  and a permission in proxy/src/authorize.js ACTION_PERMISSION`);
  console.log(`\n  Leaving one unresolved means it keeps being invoked from outside the proxy,`);
  console.log(`  which is the credential-in-client-code problem the proxy exists to retire.`);
}

/* A slot holds ONE URL. Two workflows resolving to the same slot is not a cosmetic
   duplicate — it means one of the two cannot be configured, and whichever loses keeps being
   invoked from wherever it is invoked from today. Silent truncation to the last one wins is
   how a flow ends up outside the proxy without anybody deciding that it should be. */
const bySlot = new Map();
for (const r of captured) {
  if (!bySlot.has(r.slot)) bySlot.set(r.slot, []);
  bySlot.get(r.slot).push(r);
}
const collisions = [...bySlot.entries()].filter(([, rs]) => rs.length > 1);
if (collisions.length) {
  console.log(`\n── Slot collisions — more than one workflow claims the same variable\n`);
  for (const [slot, rs] of collisions) {
    console.log(`  DGO_ENDPOINT_${slot} is claimed by ${rs.length} workflows:`);
    for (const r of rs) console.log(`    ${r.guid}  ${r.signatures} sig(s)  identified as ${r.name}`);
  }
  console.log(`\n  A variable holds one URL. One of each pair will not be configured, and the`);
  console.log(`  one that loses stays reachable from wherever it is invoked today. Decide which`);
  console.log(`  is current, decommission the other, or add a distinct contract key.`);
}

if (emptySlots.length) {
  console.log(`\n── Slots with no workflow found\n`);
  console.log(`  ${emptySlots.join(', ')}`);
  console.log(`\n  Expected for DISPATCH_OUTBOUND and ARCHIVE_REFERENCE, which deliberately route`);
  console.log(`  through the DYNAMIC_ACTIONS flow. Anything else here is a contract the platform`);
  console.log(`  declares but no flow was ever found for — confirm before issuing a URL for it.`);
}

console.log(`\n── Configuration checklist — every variable to set at cutover\n`);
for (const r of captured) console.log(`  DGO_ENDPOINT_${r.slot}=`);
for (const k of emptySlots) console.log(`  DGO_ENDPOINT_${k}=            # no workflow found — confirm this is wanted`);
console.log(`\n  ${captured.length + emptySlots.length} variables. Set them as container secrets, never in an image layer.`);
console.log(`  Signatures are shown as 8-char SHA-256 prefixes throughout — never the values.\n`);
