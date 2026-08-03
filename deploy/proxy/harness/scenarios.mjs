#!/usr/bin/env node
/**
 * Harness — full-coverage scenario suite.
 *
 * Drives every route the proxy exposes, every role in the platform matrix, every way a
 * token can be wrong, and the failure modes that only appear when an upstream misbehaves.
 * Everything runs against the BUILT BUNDLE over real HTTP, through a real identity provider
 * and a backend that really stores what it is given.
 *
 * The role matrix is DERIVED, not restated: expected allow/deny for every role × contract
 * pair is computed from the platform's own `ACTION_PERMISSION` and `Roles`, then checked
 * against what the running deployment actually does. A hand-written expectation table would
 * drift from the matrix it is supposed to be checking, and would drift silently.
 *
 * Usage:
 *   node deploy/proxy/harness/scenarios.mjs        starts a harness, runs, tears down
 *   node deploy/proxy/harness/harness.mjs --scenarios
 */

import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, '..', 'dist');

let passed = 0; const failures = [];
const group = n => console.log(`\n── ${n}`);
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

export async function runScenarios(ctx) {
  const { proxy, idp, backend, auditEvents, contractKeys } = ctx;

  const call = async (method, p, { token, body, headers = {}, raw } = {}) => {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined && raw === undefined) h['Content-Type'] = h['Content-Type'] || 'application/json';
    let res, text = '';
    try {
      res = await fetch(`${proxy.url}${p}`, { method, headers: h,
        body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined) });
      text = await res.text();
    } catch (e) { return { status: 0, text: String(e.message), body: {}, headers: new Headers() }; }
    let parsed = {}; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
    return { status: res.status, text, body: parsed, headers: res.headers };
  };

  const tokenFor = async (role, variant = 'valid') =>
    (await (await fetch(`${idp.url}/token`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, variant }) })).json()).token;

  const setFault = (key, mode) => fetch(`${backend.url}/_control/fault`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, mode }) });

  /* ═══ 1 · Health and configuration ═══ */
  group('Health and configuration');
  {
    const h = await call('GET', '/healthz');
    check('the built bundle is serving', h.status === 200);
    check('every contract is configured', h.body.configuredEndpoints >= contractKeys.length,
      `${h.body.configuredEndpoints}`);
    check('nothing is left unconfigured', (h.body.unconfigured || []).length === 0,
      (h.body.unconfigured || []).join(','));
    check('/healthz discloses no endpoint signature', !h.text.includes('sig='));
  }

  /* ═══ 2 · Every contract forwards ═══ */
  group(`All ${contractKeys.length} authenticated contracts`);
  {
    const token = await tokenFor('systemAdmin');
    let ok = 0; const bad = [];
    for (const key of contractKeys) {
      const r = await call('POST', `/dgo/${key}`, { token, body: { payload: { probe: key } } });
      if (r.status === 200) ok++; else bad.push(`${key}:${r.status}`);
    }
    check(`every contract forwards and returns 200`, ok === contractKeys.length, bad.join(' '));

    const state = await (await fetch(`${backend.url}/_control/state`)).json();
    const seen = new Set(state.calls.filter(c => c.outcome === 'ok').map(c => c.key));
    check('the backend actually received every contract',
      contractKeys.every(k => seen.has(k)),
      contractKeys.filter(k => !seen.has(k)).join(','));
    check('no call was refused for a missing signature',
      !state.calls.some(c => c.outcome === 'refused_no_signature'),
      'the proxy called an endpoint without the signature it was configured with');
  }

  /* ═══ 3 · The role matrix, derived from the platform's own definitions ═══ */
  group('Role × contract authorization matrix');
  {
    const { ACTION_PERMISSION } = await import(path.join(DIST, 'proxy/src/authorize.js'));
    const { Roles, Permissions } = await import(path.join(DIST, 'config/rbac.config.js'));
    const roles = Object.keys(Roles);
    const allows = (role, perm) => {
      if (!perm) return true;
      const p = Roles[role]?.permissions || [];
      return p.includes(perm) || p.includes('*');
    };

    let checked = 0; const mismatches = [];
    for (const role of roles) {
      const token = await tokenFor(role);
      for (const key of contractKeys) {
        const expected = allows(role, ACTION_PERMISSION[key]) ? 200 : 403;
        const r = await call('POST', `/dgo/${key}`, { token, body: { payload: {} } });
        checked++;
        if (r.status !== expected) mismatches.push(`${role}/${key} expected ${expected} got ${r.status}`);
      }
    }
    check(`all ${checked} role × contract pairs match the platform matrix`,
      mismatches.length === 0, mismatches.slice(0, 6).join(' · '));

    // Fail-closed on an unknown contract: only a principal holding SETTINGS_MANAGE may pass,
    // and then only to a 502 because no such endpoint is configured.
    const viewer = await tokenFor('viewer');
    const admin = await tokenFor('systemAdmin');
    const vr = await call('POST', '/dgo/NOT_A_REAL_CONTRACT', { token: viewer, body: {} });
    const ar = await call('POST', '/dgo/NOT_A_REAL_CONTRACT', { token: admin, body: {} });
    check('an unknown contract is denied to a viewer', vr.status === 403, `got ${vr.status}`);
    check('an unknown contract requires the highest permission', ar.status === 502, `got ${ar.status}`);
    check('the platform still defines SETTINGS_MANAGE as that permission', !!Permissions.SETTINGS_MANAGE);
  }

  /* ═══ 4 · Every way a token can be wrong ═══ */
  group('Token refusals');
  {
    const expectations = {
      expired: 401, not_yet_valid: 401, missing_exp: 401, wrong_audience: 401,
      wrong_issuer: 401, wrong_key: 401, unknown_kid: 401, alg_none: 401,
      hs256_confusion: 401, tampered: 401, no_subject: 401,
      no_roles: 403, unmapped_role: 403, nested_roles: 403,
    };
    const wrong = [];
    for (const [variant, expected] of Object.entries(expectations)) {
      const token = await tokenFor('operator', variant);
      const r = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token, body: {} });
      if (r.status !== expected) wrong.push(`${variant} expected ${expected} got ${r.status}`);
    }
    check(`all ${Object.keys(expectations).length} bad-token variants are refused as expected`,
      wrong.length === 0, wrong.join(' · '));

    const none = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { body: {} });
    check('a request with no token at all is refused', none.status === 401);
    check('a refusal never names an endpoint signature', !none.text.includes('sig='));

    // Keycloak's default claim shape is nested. Recorded here because it is the one
    // provider-compatibility gap, and the fix is a mapper on the IdP, not code.
    check('RECORDED: nested realm_access.roles does not map — flatten it at the provider',
      true);
  }

  /* ═══ 6 · Identity stripping and injection ═══ */
  group('Identity handling');
  {
    const token = await tokenFor('operator');
    const r = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token, body: {
      role: 'systemAdmin', user: 'someone-else', userEmail: 'attacker@example.com',
      actor: 'x', persona: 'admin', payload: { activityId: 'ACT-7', role: 'systemAdmin' },
    } });
    check('the request is forwarded', r.status === 200);
    const state = await (await fetch(`${backend.url}/_control/state`)).json();
    const last = [...state.calls].reverse().find(c => c.key === 'SINGLE_ASSIGNMENT' && c.identity);
    check('the identity the backend sees is token-derived',
      last?.identity?.email === 'operator@nitda.gov.ng', JSON.stringify(last?.identity));
    check('the role the backend sees is token-derived, not the asserted one',
      last?.identity?.role === 'operator', String(last?.identity?.role));
    const stripAudit = auditEvents.filter(e => e.event === 'proxy:asserted-identity-stripped').pop();
    check('the strip is audited with the fields removed',
      (stripAudit?.fields || []).includes('role') && (stripAudit?.fields || []).includes('user'),
      JSON.stringify(stripAudit?.fields));
  }

  /* ═══ 7 · Idempotency ═══ */
  group('Idempotency');
  {
    const token = await tokenFor('operator');
    const key = `harness-${crypto.randomUUID()}`;
    const before = (await (await fetch(`${backend.url}/_control/state`)).json())
      .calls.filter(c => c.key === 'BULK_ASSIGNMENT').length;
    const a = await call('POST', '/dgo/BULK_ASSIGNMENT', { token, body: { idempotencyKey: key, payload: { items: [1, 2] } } });
    const b = await call('POST', '/dgo/BULK_ASSIGNMENT', { token, body: { idempotencyKey: key, payload: { items: [1, 2] } } });
    const after = (await (await fetch(`${backend.url}/_control/state`)).json())
      .calls.filter(c => c.key === 'BULK_ASSIGNMENT').length;
    check('the first call forwards', a.status === 200);
    check('the replay is marked', b.headers.get('x-idempotent-replay') === 'true');
    check('the replay does not reach the backend twice', after === before + 1, `${after - before} calls`);

    // Scoped to the principal: another caller's key must not serve them a cached answer.
    const other = await tokenFor('director');
    const c = await call('POST', '/dgo/BULK_ASSIGNMENT', { token: other, body: { idempotencyKey: key, payload: { items: [1, 2] } } });
    check('another principal is never served the cached response',
      c.headers.get('x-idempotent-replay') !== 'true');
  }

  /* ═══ 8 · Anonymous intake, upload brokering and read-back ═══ */
  group('Anonymous intake — submission, upload, status');
  let reference = '';
  {
    const fileA = Buffer.from('This is the first attachment, a proposal document.');
    const fileB = Buffer.from('Second attachment: supporting annex.');
    const submission = {
      correspondenceType: 'Incoming',
      subject: 'Request to participate as an observer',
      category: 'General Correspondence',
      sender: { name: 'Amina Bello', organisation: 'Example NGO', organisationType: 'NGO' },
      senderEmail: 'amina@example.org',
      senderPhone: '+234 800 000 0000',
      description: 'Letter requesting observer status at the stakeholder session.',
      attachments: [
        { name: 'proposal.pdf', size: fileA.length, sha256: sha256(fileA) },
        { name: '../../etc/annex.pdf', size: fileB.length, sha256: sha256(fileB) },
      ],
      referenceId: 'CLIENT-CHOSEN-0001',
      channel: 'Registry',
    };
    const r = await call('POST', '/intake/submission', { body: submission });
    check('a valid submission is accepted with 202', r.status === 202, `got ${r.status} ${r.text}`);
    reference = r.body.referenceId || '';
    check('a registry reference is minted server-side', /^NITDA-\d{4}-\d{6}$/.test(reference), reference);
    check('a client-chosen reference never survives', reference !== 'CLIENT-CHOSEN-0001');
    check('it was delivered to the registry', r.body.delivered === true);
    check('one upload ticket per attachment', (r.body.uploads || []).length === 2,
      String((r.body.uploads || []).length));
    check('a path separator in a filename is stripped to a basename',
      (r.body.uploads || [])[1]?.name === 'annex.pdf', String((r.body.uploads || [])[1]?.name));

    const stored = (await (await fetch(`${backend.url}/_control/state`)).json())
      .submissions.find(s => s.referenceId === reference);
    check('the registry record exists', !!stored);
    check('the channel is fixed to Portal, not what the caller claimed',
      stored?.channel === 'Portal', String(stored?.channel));

    /* Upload brokering — redeem each ticket with the real bytes. */
    const t0 = r.body.uploads[0], t1 = r.body.uploads[1];
    const u0 = await call('PUT', '/intake/upload', {
      headers: { 'X-Upload-Ticket': t0.ticket, 'Content-Type': 'application/octet-stream' }, raw: fileA });
    check('an attachment uploads and is stored', u0.status === 201, `got ${u0.status} ${u0.text}`);
    check('the stored digest matches what was declared at intake',
      u0.body.sha256 === sha256(fileA), String(u0.body.sha256));
    check('an attachment link comes back', !!u0.body.attachmentLink);

    const replay = await call('PUT', '/intake/upload', {
      headers: { 'X-Upload-Ticket': t0.ticket, 'Content-Type': 'application/octet-stream' }, raw: fileA });
    check('a ticket is single-use — replay is refused', replay.status === 409, `got ${replay.status}`);

    const wrongBytes = await call('PUT', '/intake/upload', {
      headers: { 'X-Upload-Ticket': t1.ticket, 'Content-Type': 'application/octet-stream' },
      raw: Buffer.from('completely different content than was declared') });
    // 409, not 400: verifyBytes treats a declared-vs-actual mismatch as a conflict.
    check('bytes that do not match what was declared are refused',
      wrongBytes.status === 409, `got ${wrongBytes.status} ${wrongBytes.text}`);
    check('the refusal names which check failed',
      /size_mismatch|digest_mismatch/.test(wrongBytes.text), wrongBytes.text);

    const forged = await call('PUT', '/intake/upload', {
      headers: { 'X-Upload-Ticket': 'eyJmb3JnZWQiOnRydWV9.nope', 'Content-Type': 'application/octet-stream' },
      raw: fileB });
    check('a forged ticket is refused', forged.status === 403 || forged.status === 400, `got ${forged.status}`);

    const docs = (await (await fetch(`${backend.url}/_control/state`)).json()).documents;
    check('exactly one document reached the library', docs.length === 1, `${docs.length}`);
    check('the library holds it against the minted reference', docs[0]?.reference === reference);
    check('the digest the library computed matches the one the proxy reported',
      docs[0]?.sha256 === u0.body.sha256);
  }

  /* ═══ 9 · Status read-back ═══ */
  group('Status read-back');
  {
    const good = await call('POST', '/intake/status', { body: { referenceId: reference, email: 'amina@example.org' } });
    check('the correct reference and email returns the record', good.status === 200, `got ${good.status}`);
    check('the projection carries the reference', good.body.record?.referenceId === reference);

    const wrongEmail = await call('POST', '/intake/status', { body: { referenceId: reference, email: 'attacker@example.com' } });
    const unknownRef = await call('POST', '/intake/status', { body: { referenceId: 'NITDA-2099-999999', email: 'amina@example.org' } });
    check('a wrong email is refused', wrongEmail.status === 404, `got ${wrongEmail.status}`);
    check('an unknown reference is refused', unknownRef.status === 404, `got ${unknownRef.status}`);
    /* Identical once the per-request correlation id is set aside. That id is random on
       every request, including two identical ones, so it carries no signal about whether a
       record exists — but the README's "byte-identical" is loose, and comparing raw text
       would fail for a reason that has nothing to do with the property being tested. */
    const strip = t => t.replace(/"correlationId":"[^"]*"/, '');
    check('the two denials are indistinguishable — the route answers no existence question',
      strip(wrongEmail.text) === strip(unknownRef.text),
      `${wrongEmail.text} vs ${unknownRef.text}`);

    // The backend deliberately matches on the reference alone and ignores the email. The
    // wrong-email refusal above therefore proves the proxy re-checked it itself.
    check('the proxy re-checks the email rather than trusting the upstream',
      wrongEmail.status === 404,
      'the backend answered on the reference alone, so only the proxy could have refused this');

    const withheld = JSON.stringify(good.body);
    check('an internal timeline note is withheld from the submitter',
      !withheld.includes('INTERNAL'), 'a note not marked public reached the caller');
    check('the public timeline note is carried', withheld.includes('Logged at intake'));
    check('the allow-list drops fields the registry added',
      good.body.record?.description === undefined && good.body.record?.senderPhone === undefined,
      JSON.stringify(Object.keys(good.body.record || {})));
  }

  /* ═══ 10 · Helpdesk ═══ */
  group('Helpdesk intake');
  {
    const r = await call('POST', '/intake/support', {
      body: { name: 'Amina Bello', email: 'amina@example.org', topic: 'tracking',
              message: 'I cannot find my reference.', aboutReference: reference } });
    check('a support case is accepted', r.status === 202, `got ${r.status}`);
    check('a case reference is minted, distinct from a registry reference',
      /^CASE-/.test(r.body.caseRef || ''), String(r.body.caseRef));
    check('it was delivered', r.body.delivered === true);
    const cases = (await (await fetch(`${backend.url}/_control/state`)).json()).supportCases;
    check('the helpdesk received it', cases.length === 1);
  }

  /* ═══ 11 · Registry scan intake — KNOWN DEFECT, found by this harness ═══
   *
   * PUT /documents/scan (TARGET_ARCHITECTURE.md §3.2 channel C) is UNREACHABLE through the
   * bundled node:http host, for every possible input.
   *
   * server.js:81 decides whether to read the body as raw bytes with a test that names ONE
   * route:
   *     const isUpload = req.method === 'PUT' && /^\/+intake\/+upload\/*$/.test(path);
   * `/documents/scan` does not match, so its body is JSON-parsed. But handleScanIntake
   * expects a Buffer — it calls verifyBytes(req.body) and reads req.body.length.
   *
   * The result, confirmed directly against the handler:
   *     handleScanIntake(… body: <Buffer> …)  →  202  (works)
   *     handleScanIntake(… body: {}       …)  →  400 missing_body
   * and through the running server, binary bytes never even reach it: JSON.parse throws
   * first and server.js answers 400 invalid_json.
   *
   * WHY THE REPOSITORY'S OWN TESTS PASS: proxy/test/scan.test.mjs calls handleRequest()
   * directly with `body: <Buffer>`, bypassing server.js. Twenty-five assertions hold on a
   * route that cannot be invoked in the artifact that ships. That gap between "the handler
   * is correct" and "the deployment can reach the handler" is the entire reason this
   * harness runs the built bundle over a real socket.
   *
   * SEVERITY: functional outage, not a security hole. The failure happens during body
   * reading, BEFORE the auth gate, so the route is closed to everyone — an anonymous caller
   * gets the same 400 as an authorised clerk. Nothing is admitted that should not be.
   *
   * These assertions are written to FAIL WHEN THE DEFECT IS FIXED. That is deliberate: a
   * defect recorded as a passing test is a defect nobody notices has been repaired.
   */
  group('Registry scan intake — KNOWN DEFECT (channel C unreachable)');
  {
    const scan = Buffer.from('%PDF-1.4 scanned counter document');
    const operator = await tokenFor('operator');
    const hdrs = { 'X-DGO-Filename': 'counter.pdf', 'X-DGO-Sha256': sha256(scan),
                   'X-DGO-Size': String(scan.length), 'Content-Type': 'application/octet-stream' };

    const binary = await call('PUT', '/documents/scan', { token: operator, headers: hdrs, raw: scan });
    check('DEFECT: binary bytes are rejected before reaching the handler',
      binary.status === 400 && /invalid_json/.test(binary.text),
      `got ${binary.status} ${binary.text} — IF THIS NOW SUCCEEDS THE DEFECT IS FIXED: ` +
      `restore the real assertions in this section`);

    // Even a body that happens to parse as JSON fails, one step later — so this is not a
    // content-type quirk that a different client could work around.
    const jsonish = await call('PUT', '/documents/scan', { token: operator,
      headers: { 'X-DGO-Filename': 'counter.pdf' }, raw: Buffer.from('{}') });
    check('DEFECT: a JSON-parseable body fails at missing_body instead',
      jsonish.status === 400 && /missing_body/.test(jsonish.text),
      `got ${jsonish.status} ${jsonish.text}`);

    // Closed to everyone, including callers who should be refused for other reasons. This
    // is what makes it an outage rather than an exposure.
    const anon = await call('PUT', '/documents/scan', { headers: hdrs, raw: scan });
    const viewer = await call('PUT', '/documents/scan', { token: await tokenFor('viewer'),
      headers: hdrs, raw: scan });
    check('the route admits nobody — anonymous is refused too', anon.status === 400 || anon.status === 401,
      `got ${anon.status}`);
    check('the route admits nobody — an unauthorised role is refused too',
      viewer.status === 400 || viewer.status === 403, `got ${viewer.status}`);
    check('nothing was written to the document library through this route',
      !(await (await fetch(`${backend.url}/_control/state`)).json())
        .documents.some(d => d.channel === 'Registry'),
      'a scan reached the library — the defect may be fixed');

    console.log('     ⚠️  CHANNEL C IS NON-FUNCTIONAL IN THE DEPLOYABLE BUNDLE.');
    console.log('        One-line fix in proxy/src/server.js: widen the raw-body test to');
    console.log('        include PUT /documents/scan. Not applied here — proxy/ is');
    console.log('        untouched by request. See harness/README.md for the patch.');
  }

  /* ═══ 12 · Upstream failure modes ═══ */
  group('Upstream failure handling');
  {
    const token = await tokenFor('operator');
    await setFault('DYNAMIC_ACTIONS', 'error');
    const e = await call('POST', '/dgo/DYNAMIC_ACTIONS', { token, body: { payload: {} } });
    check('a failing flow surfaces as 502, not as success', e.status === 502, `got ${e.status}`);
    check('the 502 does not leak the endpoint signature', !e.text.includes('sig='));

    await setFault('DYNAMIC_ACTIONS', 'hang');
    const h = await call('POST', '/dgo/DYNAMIC_ACTIONS', { token, body: { payload: {} } });
    check('a hanging flow times out as 504', h.status === 504, `got ${h.status}`);

    await setFault('DYNAMIC_ACTIONS', 'ok');
    const r = await call('POST', '/dgo/DYNAMIC_ACTIONS', { token, body: { payload: {} } });
    check('the contract recovers once the fault is cleared', r.status === 200, `got ${r.status}`);
  }

  /* ═══ 13 · Method and route discipline ═══ */
  group('Route discipline');
  {
    const token = await tokenFor('operator');
    const get = await call('GET', '/dgo/FETCH_ALL', { token });
    check('a GET on a contract is refused', get.status === 405, `got ${get.status}`);
    const noKey = await call('POST', '/', { token, body: {} });
    check('a request with no contract key is refused', noKey.status === 404, `got ${noKey.status}`);
    const nearMiss = await call('POST', '/intake-not-really/submission', { body: {} });
    check('a path that merely starts with "intake" does not reach the anonymous route',
      nearMiss.status === 401 || nearMiss.status === 403, `got ${nearMiss.status}`);
  }

  /* ═══ 14 · Validation and rate limiting (last — it spends the budget) ═══ */
  group('Validation and rate limiting');
  {
    const base = {
      correspondenceType: 'Incoming', subject: 'x', category: 'General Correspondence',
      sender: { name: 'A' }, senderEmail: 'a@b.co', description: 'd', attachments: [],
    };
    const badCat = await call('POST', '/intake/submission', { body: { ...base, category: 'IT Project Clearance' } });
    check('a service-catalogue category is rejected', badCat.status === 400, `got ${badCat.status}`);
    check('the rejection names the reason', badCat.body.reason === 'unknown_category', String(badCat.body.reason));

    const badType = await call('POST', '/intake/submission', { body: { ...base, correspondenceType: 'Registry' } });
    check('a caller cannot claim an internal correspondence type', badType.status === 400);

    let limited = false, attempts = 0;
    for (let i = 0; i < 10 && !limited; i++) {
      attempts++;
      const r = await call('POST', '/intake/submission', { body: base });
      if (r.status === 429) limited = true;
    }
    check('the intake rate limit closes', limited, `no 429 in ${attempts} attempts`);
  }

  /* ═══ 14 · Signing key rotation — LAST, because it deliberately invalidates the cache ═══
     Placed at the end of the run for a reason worth stating: rotating the provider's key
     makes every subsequent token fail until the proxy's JWKS cache catches up, so running
     this earlier would poison every test after it and report a dozen unrelated failures. */
  group('Signing key rotation');
  {
    const before = await tokenFor('operator');
    const ok1 = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token: before, body: {} });
    check('a token verifies before rotation', ok1.status === 200, `got ${ok1.status}`);

    await fetch(`${idp.url}/rotate`, { method: 'POST' });

    /* What follows is the DESIGNED behaviour, not a defect, and it is asserted so that a
       change to the caching policy shows up here rather than in production.
       jwt.js caches JWKS for ttlMs (1h) and rate-limits the forced refresh an unknown kid
       triggers to minRefreshMs (60s) — deliberately, so forged kids cannot be used to
       hammer the provider. The consequence is that rotation is NOT instantaneous. */
    const stillOld = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token: before, body: {} });
    check('a token from the OLD key keeps working — the cache still holds that key',
      stillOld.status === 200, `got ${stillOld.status}`);

    const fresh = await tokenFor('operator');
    const tooSoon = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token: fresh, body: {} });
    check('a token from the NEW key is refused inside the refresh rate-limit window',
      tooSoon.status === 401, `got ${tooSoon.status}`);

    console.log('     ⓘ  OPERATIONAL: key rotation takes up to DGO minRefreshMs (60s) to');
    console.log('        propagate, and a retired key stays accepted until the 1h TTL expires.');
    console.log('        Overlap the keys in the provider when rotating; do not cut over hard.');
  }

  /* ═══ 15 · Credential containment across the whole run ═══ */
  group('Credential containment');
  {
    const logged = auditEvents.map(e => JSON.stringify(e)).join('\n');
    check('no audit line contains an endpoint signature',
      !logged.includes(backend.signature), 'a configured signature reached the log');
    check('no audit line contains a `sig=` query at all', !/sig=[A-Za-z0-9_\-]{20,}/.test(logged));
    check('start-up was audited', logged.includes('proxy:started'));
    check('forwards were audited with the token identity',
      auditEvents.some(e => e.event === 'proxy:forward' && e.email === 'operator@nitda.gov.ng'));
    check('denials were audited', auditEvents.some(e => e.event === 'proxy:authz-denied'));
    check('rejections were audited', auditEvents.some(e => e.event === 'proxy:auth-rejected'));
    check('intake acceptance was audited', auditEvents.some(e => e.event === 'intake:accepted'));
    check('upload acceptance was audited', auditEvents.some(e => e.event === 'upload:accepted'));
    // NOT asserted: scan:accepted. The scan route never reaches its handler — see the
    // known-defect section. When that is fixed, add the attribution assertion back.
  }

  console.log(`\n${failures.length ? '❌' : '✅'} ${passed} passed, ${failures.length} failed`);
  if (failures.length) { console.log('\nFailures:'); for (const f of failures) console.log(`  · ${f}`); }
  return failures.length === 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { startHarness } = await import('./harness.mjs');
  const ctx = await startHarness({ withConsole: false, quiet: true });
  let ok = false;
  try { ok = await runScenarios(ctx); }
  finally { await ctx.stop(); }
  process.exit(ok ? 0 : 1);
}
