#!/usr/bin/env node
/**
 * Authenticating proxy — build verification.
 *
 * `npm run test:proxy` in the repository exercises the SOURCE. This exercises the BUILD:
 * it starts the emitted bundle as a real child process, over a real socket, and drives it
 * with real HTTP. The two prove different things, and only this one can catch the failures
 * a packaging step introduces — a module left out of the bundle, an import that resolved in
 * the repository but not in the output layout, a missing `type: module`, an entry point
 * that names a file that is not there.
 *
 * Nothing is mocked inside the proxy. Tokens are signed with an RSA key generated at run
 * time and served over a local JWKS endpoint the proxy fetches for itself, so the whole
 * verification path — JWKS retrieval, kid selection, signature check, claim validation,
 * role mapping, authorization — runs exactly as it will in the tenant.
 *
 * Usage:  node deploy/proxy/verify.mjs
 * Exit:   0 = every assertion holds, 1 = otherwise
 */

import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let passed = 0; const failures = [];
const group = n => console.log(`\n── ${n}`);
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`); }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const freePort = () => new Promise(res => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

/* ── a real signing key, and the JWKS the proxy will fetch it from ─────────────────── */
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'verify-key-1';
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };

const AUDIENCE = 'api://dgo-platform-verify';

/* Stands in for a signature in the containment assertions below. Kept under 20 characters
   so it does not match the secret ratchet's signature shape — see the note at its use. */
const CANARY_SIG = 'not-a-real-sig';
let ISSUER = '';   // set once the stub's port is known

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function signToken(overrides = {}, { key = privateKey } = {}) {
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: KID });
  const body = b64({
    iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600,
    sub: 'verify-sub-1', oid: 'verify-oid-1',
    preferred_username: 'Officer@nitda.gov.ng', name: 'Verification Officer',
    roles: ['DGO.Operator'], ...overrides,
  });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${sig}`;
}

/* ── the stub upstream: JWKS + two "Power Automate" endpoints ──────────────────────── */
const received = { assignment: [], intake: [] };

function startStub(port) {
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/keys') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch { body = { raw }; }
      if (url.pathname === '/flows/single-assignment') {
        received.assignment.push({ body, headers: req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, assigned: true }));
      }
      if (url.pathname === '/flows/intake') {
        received.intake.push({ body, headers: req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      }
      res.writeHead(404); res.end('{}');
    });
  });
  return new Promise(r => srv.listen(port, '127.0.0.1', () => r(srv)));
}

/* ── HTTP helper ───────────────────────────────────────────────────────────────────── */
let BASE = '';
async function call(method, p, { token, body, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: h,
    body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, headers: res.headers, body: json, text };
}

const validSubmission = (extra = {}) => ({
  channel: 'Portal',
  correspondenceType: 'Incoming',
  subject: 'Request to participate as an observer',
  category: 'General Correspondence',
  sender: { name: 'Amina Bello', organisation: 'Example NGO', organisationType: 'NGO' },
  senderEmail: 'amina@example.org',
  senderPhone: '+234 800 000 0000',
  eventDate: '2026-09-14',
  description: 'Letter requesting observer status at the forthcoming stakeholder session.',
  attachments: [],
  ...extra,
});

/* ══════════════════════════════════════════════════════════════════════════════════════ */

let child = null, stub = null;

async function main() {
  group('Build');
  const { manifest, files } = build({ outDir: path.join(HERE, 'dist'), quiet: true });
  check('the bundle builds', files.length > 0, `${files.length} modules`);
  check('the entry point is in the bundle', files.includes('proxy/src/server.js'));
  check('the RBAC matrix is carried, not restated',
    files.includes('config/rbac.config.js'),
    'authorize.js imports it — a bundle without it cannot start');
  check('the endpoint contract keys are carried', files.includes('config/endpoints.config.js'));
  check('the public category vocabulary is carried', files.includes('config/correspondence-categories.config.js'));
  check('every emitted file is hashed in the manifest', Object.keys(manifest.files).length === files.length);

  /* The build does not rewrite imports, so every emitted file must be a byte-identical copy
     of its repository source. That is what makes BUILD_MANIFEST.json meaningful: recomputing
     a hash against a checkout ties a deployed image to reviewed code. If the build ever
     starts editing sources on the way through, this is the assertion that says so. */
  const REPO = path.resolve(HERE, '..', '..');
  const dist = path.join(HERE, 'dist');
  const drift = files.filter(f => {
    const a = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO, f))).digest('hex');
    const b = crypto.createHash('sha256').update(fs.readFileSync(path.join(dist, f))).digest('hex');
    return !(a === b && a === manifest.files[f]);
  });
  check('every emitted file is byte-identical to its repository source', drift.length === 0,
    drift.join(', '));

  /* The Dockerfile is not built here — it is verified against the bundle instead, so the
     two cannot drift into an image that starts the wrong file. */
  const dockerfile = fs.readFileSync(path.join(dist, 'Dockerfile'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(dist, 'package.json'), 'utf8'));
  check('the Dockerfile ships inside the bundle', dockerfile.length > 0);
  check('the Dockerfile starts the bundle entry point',
    dockerfile.includes(`"${manifest.entry}"`), manifest.entry);
  check('package.json start matches the Dockerfile CMD',
    pkg.scripts.start === `node ${manifest.entry}`, pkg.scripts.start);
  check('the bundle declares ESM, which its sources are', pkg.type === 'module');
  check('the bundle declares no runtime dependencies',
    !pkg.dependencies && !pkg.devDependencies);
  check('the container runs unprivileged', /^USER\s+node$/m.test(dockerfile));

  const stubPort = await freePort();
  ISSUER = `http://127.0.0.1:${stubPort}/v2.0`;
  stub = await startStub(stubPort);

  const proxyPort = await freePort();
  BASE = `http://127.0.0.1:${proxyPort}`;

  /* Start the BUNDLE, not the repository sources. cwd is the output directory and the
     command is the one the Dockerfile runs, so a layout mistake fails here. */
  child = spawn(process.execPath, ['proxy/src/server.js'], {
    cwd: path.join(HERE, 'dist'),
    env: {
      PATH: process.env.PATH,
      PORT: String(proxyPort),
      DGO_TENANT_ID: '00000000-0000-0000-0000-000000000000',
      DGO_AUDIENCE: AUDIENCE,
      DGO_ISSUER: ISSUER,
      DGO_JWKS_URI: `http://127.0.0.1:${stubPort}/keys`,
      DGO_ROLE_MAP: JSON.stringify({ 'DGO.Operator': 'operator', 'DGO.Viewer': 'viewer' }),
      // The placeholder is deliberately SHORT. tests/check-secrets.mjs treats
      // `sig=` + 20 or more URL-safe characters as a Power Automate signature and fails
      // the build for any tracked file carrying one — correctly, since it cannot tell a
      // convincing fake from the real thing. A test fixture must not trip the control that
      // exists to catch real leaks.
      DGO_ENDPOINT_SINGLE_ASSIGNMENT: `http://127.0.0.1:${stubPort}/flows/single-assignment?sig=${CANARY_SIG}`,
      DGO_ENDPOINT_INTAKE_SUBMISSION: `http://127.0.0.1:${stubPort}/flows/intake`,
      DGO_UPLOAD_SECRET: crypto.randomBytes(48).toString('base64'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const proxyLog = [];
  child.stdout.on('data', d => proxyLog.push(String(d)));
  child.stderr.on('data', d => proxyLog.push(String(d)));
  child.on('exit', code => { if (code) proxyLog.push(`\n[proxy exited with ${code}]`); });

  // Wait for the socket rather than sleeping a guessed interval.
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try { const r = await call('GET', '/healthz'); up = r.status === 200; }
    catch { await new Promise(r => setTimeout(r, 100)); }
  }

  group('Start-up');
  check('the built bundle starts and serves /healthz', up,
    up ? '' : `proxy did not come up:\n${proxyLog.join('')}`);
  if (!up) return;

  const health = await call('GET', '/healthz');
  check('/healthz reports configured contracts', health.body.configuredEndpoints >= 1,
    `${health.body.configuredEndpoints}`);
  check('/healthz reports what is still unconfigured', Array.isArray(health.body.unconfigured));
  check('/healthz never discloses a signed URL',
    !health.text.includes('sig=') && !health.text.includes(CANARY_SIG));

  /* ── §2.1–2.5 on the authenticated path ── */
  group('Authenticated path');
  {
    const anon = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { body: { payload: { id: 1 } } });
    check('an unauthenticated request is refused', anon.status === 401, `got ${anon.status}`);
    check('the refusal names no signed URL', !anon.text.includes('sig='));

    const good = signToken();
    const tampered = good.slice(0, -4) + 'AAAA';
    const bad = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token: tampered, body: {} });
    check('a tampered signature is refused', bad.status === 401, `got ${bad.status}`);

    const noneAlg = (() => {
      const head = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: KID })).toString('base64url');
      const body = Buffer.from(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: 'x',
        exp: Math.floor(Date.now() / 1000) + 3600, roles: ['DGO.Operator'] })).toString('base64url');
      return `${head}.${body}.`;
    })();
    const none = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token: noneAlg, body: {} });
    check('alg=none is refused by the running build', none.status === 401, `got ${none.status}`);

    const expired = await call('POST', '/dgo/SINGLE_ASSIGNMENT', {
      token: signToken({ exp: Math.floor(Date.now() / 1000) - 3600 }), body: {},
    });
    check('an expired token is refused', expired.status === 401, `got ${expired.status}`);

    const viewer = await call('POST', '/dgo/SINGLE_ASSIGNMENT', {
      token: signToken({ roles: ['DGO.Viewer'] }), body: {},
    });
    check('a viewer is denied a write contract', viewer.status === 403, `got ${viewer.status}`);

    const before = received.assignment.length;
    const ok = await call('POST', '/dgo/SINGLE_ASSIGNMENT', {
      token: good,
      // Everything an attacker controls, asserted at once. None of it may survive.
      body: { role: 'systemAdmin', user: 'someone-else', userEmail: 'attacker@example.com',
              payload: { activityId: 'ACT-1', role: 'systemAdmin' } },
    });
    check('an authorised operator is forwarded', ok.status === 200, `got ${ok.status} ${ok.text}`);
    check('the upstream was actually called', received.assignment.length === before + 1);

    const fwd = received.assignment[received.assignment.length - 1] || { body: {}, headers: {} };
    check('§2.4 client-asserted role is stripped', !('role' in fwd.body));
    check('§2.4 client-asserted user is stripped', !('user' in fwd.body));
    check('§2.4 client-asserted userEmail is stripped', !('userEmail' in fwd.body));
    check('§2.4 nested payload.role is stripped', !('role' in (fwd.body.payload || {})));
    check('legitimate payload fields survive', fwd.body.payload?.activityId === 'ACT-1');
    check('§2.2 the identity forwarded is the token-derived one',
      fwd.body._identity?.email === 'officer@nitda.gov.ng', JSON.stringify(fwd.body._identity));
    check('§2.3 the role forwarded is derived from claims, not the body',
      fwd.body._identity?.role === 'operator', String(fwd.body._identity?.role));
    check('the caller bearer token is not passed upstream', !('authorization' in fwd.headers));
  }

  /* ── §2.6 idempotency, through the running process ── */
  group('§2.6 Idempotency');
  {
    const token = signToken();
    const key = `verify-${crypto.randomUUID()}`;
    const before = received.assignment.length;
    const first = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token, body: { idempotencyKey: key, payload: { n: 1 } } });
    const second = await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token, body: { idempotencyKey: key, payload: { n: 1 } } });
    check('the first call forwards', first.status === 200);
    check('the replay is served from the store', second.headers.get('x-idempotent-replay') === 'true');
    check('the replay does NOT reach the upstream again', received.assignment.length === before + 1,
      `upstream saw ${received.assignment.length - before}`);
  }

  /* ── the one unauthenticated route ── */
  group('Anonymous intake');
  {
    const before = received.intake.length;
    const r = await call('POST', '/intake/submission', {
      body: validSubmission({ referenceId: 'ATTACKER-CHOSEN-0001' }),
    });
    check('a valid submission is accepted with 202, not 200', r.status === 202, `got ${r.status} ${r.text}`);
    check('a registry reference is minted server-side',
      /^NITDA-\d{4}-\d{6}$/.test(r.body.referenceId || ''), String(r.body.referenceId));
    check('a client-supplied referenceId never survives',
      r.body.referenceId !== 'ATTACKER-CHOSEN-0001');
    check('the submission reached the registry endpoint', received.intake.length === before + 1);

    const sent = received.intake[received.intake.length - 1]?.body || {};
    check('the channel is fixed server-side', sent.channel === 'Portal', String(sent.channel));
    check('the record forwarded carries the minted reference', sent.referenceId === r.body.referenceId);

    const badCategory = await call('POST', '/intake/submission', {
      body: validSubmission({ category: 'IT Project Clearance' }),
    });
    check('a service-catalogue category is rejected', badCategory.status === 400, `got ${badCategory.status}`);
    check('the rejection names the reason', badCategory.body.reason === 'unknown_category',
      String(badCategory.body.reason));

    const noEmail = await call('POST', '/intake/submission', {
      body: validSubmission({ senderEmail: '' }),
    });
    check('a submission without a sender email is rejected', noEmail.status === 400);

    // Intake may only ever CREATE. A GET is not a route it declines politely — it is not a
    // route at all, and the build must still be refusing it.
    const read = await call('GET', '/intake/submission');
    check('intake exposes no read route', read.status === 405 || read.status === 404, `got ${read.status}`);
  }

  group('Rate limiting');
  {
    // The limiter keys on the source address, and every request here comes from 127.0.0.1,
    // so the budget is already partly spent. Assert that it closes — not where, which
    // depends on how many submissions the assertions above happened to make.
    let limited = 0, attempts = 0;
    for (let i = 0; i < 12 && !limited; i++) {
      attempts++;
      const r = await call('POST', '/intake/submission', { body: validSubmission() });
      if (r.status === 429) limited = r.status;
    }
    check('the intake rate limit is enforced by the running build', limited === 429,
      `no 429 in ${attempts} attempts`);
  }

  group('Upload brokering');
  {
    const forged = Buffer.from(JSON.stringify({
      id: 'forged', referenceId: 'NITDA-2026-000001', index: 0,
      name: 'evil.pdf', size: 4, sha256: '', exp: Date.now() + 60_000,
    })).toString('base64url') + '.not-a-real-signature';
    const r = await call('PUT', '/intake/upload', {
      headers: { 'X-Upload-Ticket': forged, 'Content-Type': 'application/octet-stream' },
      raw: Buffer.from('evil'),
    });
    check('a forged upload ticket is refused', r.status === 403 || r.status === 400,
      `got ${r.status} ${r.text}`);
    check('the refusal is not a redirect to the library', !r.text.includes('http'));

    const noTicket = await call('PUT', '/intake/upload', {
      headers: { 'Content-Type': 'application/octet-stream' }, raw: Buffer.from('x'),
    });
    check('an upload without a ticket is refused', noTicket.status >= 400, `got ${noTicket.status}`);
  }

  group('Credential containment');
  {
    // The whole reason this component exists: the signed URL is server-side only. Nothing
    // the proxy emits — response body or audit log — may contain it.
    const logged = proxyLog.join('');
    check('no audit line contains the signed URL',
      !logged.includes(CANARY_SIG),
      'a signature reached the log');
    check('the audit log is structured JSON per line',
      logged.split('\n').filter(Boolean).every(l => { try { JSON.parse(l); return true; } catch { return false; } }),
      'a non-JSON line was written to stdout');
    check('start-up was audited', logged.includes('proxy:started'));
  }

  /* The image cannot be built without a Docker daemon, but the only part of the Dockerfile
     that contains logic is the health probe — so that logic is run directly, exactly as
     written in the file, against the live proxy and against a dead port. A HEALTHCHECK that
     cannot fail is worse than none: the orchestrator reports every replica healthy and
     routes traffic to a proxy that is not enforcing anything. */
  group('Dockerfile health probe');
  {
    const dockerfile = fs.readFileSync(path.join(HERE, 'dist', 'Dockerfile'), 'utf8');
    const m = /CMD node -e "([\s\S]*?)"\s*$/m.exec(dockerfile);
    check('the HEALTHCHECK command is extractable from the Dockerfile', !!m);
    if (m) {
      const script = m[1];
      const live = spawnSync(process.execPath, ['-e', script],
        { env: { PATH: process.env.PATH, PORT: String(new URL(BASE).port) }, timeout: 15_000 });
      check('the probe reports healthy against the running proxy', live.status === 0,
        `exit ${live.status}: ${String(live.stderr || '').slice(0, 200)}`);

      const deadPort = await freePort();
      const dead = spawnSync(process.execPath, ['-e', script],
        { env: { PATH: process.env.PATH, PORT: String(deadPort) }, timeout: 15_000 });
      check('the probe reports unhealthy when nothing is listening', dead.status === 1,
        `exit ${dead.status}`);
    }
  }

  /* Negative control for the whole exercise.
   *
   * Everything above passes on a correct bundle. That only means something if it can go red
   * on a broken one — so break one deliberately. Removing the RBAC matrix is the exact
   * failure this build exists to prevent: authorize.js imports it, and a packaging step that
   * shipped `proxy/` alone would produce precisely this bundle. It must not start. */
  group('Negative control');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dgo-proxy-broken-'));
    try {
      build({ outDir: tmp, quiet: true });
      fs.rmSync(path.join(tmp, 'config', 'rbac.config.js'));

      const port = await freePort();
      const broken = spawnSync(process.execPath, ['proxy/src/server.js'], {
        cwd: tmp,
        env: { PATH: process.env.PATH, PORT: String(port),
               DGO_TENANT_ID: '00000000-0000-0000-0000-000000000000',
               DGO_AUDIENCE: AUDIENCE, DGO_ROLE_MAP: '{"DGO.Operator":"operator"}' },
        timeout: 15_000, encoding: 'utf8',
      });
      check('a bundle missing a vendored config REFUSES to start', broken.status !== 0,
        `exit ${broken.status} — it started, so the completeness check proves nothing`);
      check('and it says which module is missing',
        /rbac\.config\.js/.test(String(broken.stderr)), String(broken.stderr).slice(0, 200));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

main()
  .catch(e => { failures.push(`harness error: ${e?.stack || e}`); })
  .finally(() => {
    try { child?.kill('SIGTERM'); } catch { /* already gone */ }
    try { stub?.close(); } catch { /* already closed */ }
    console.log(`\n${failures.length ? '❌' : '✅'} ${passed} passed, ${failures.length} failed`);
    if (failures.length) {
      console.log('\nFailures:');
      for (const f of failures) console.log(`  · ${f}`);
    }
    process.exit(failures.length ? 1 : 0);
  });
