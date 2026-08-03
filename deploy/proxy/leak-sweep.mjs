#!/usr/bin/env node
/**
 * Signature containment sweep — run BEFORE any real signature exists.
 *
 * THE QUESTION THIS ANSWERS
 * Creating replacement Power Automate URLs is a one-way step: once a signature exists, every
 * place it is handled is a place it can leak, and a leak means regenerating all of them
 * again. So the containment property has to be proved with a FAKE signature first, on the
 * exact code that will hold the real ones.
 *
 * A unique canary is planted as the `sig=` value of EVERY configured endpoint — all 19
 * authenticated contracts plus the five intake destinations. The proxy is then driven
 * through every route it exposes, and every surface an operator or an attacker can observe
 * is searched for that canary:
 *
 *   · every HTTP response body, on success, denial, rejection and upstream failure
 *   · every HTTP response header
 *   · everything the process wrote to stdout and stderr, which is the audit log
 *   · GET /healthz, which is deliberately unauthenticated
 *   · the built bundle on disk, which becomes the container image
 *
 * THE CONTROL THAT MAKES IT MEAN ANYTHING
 * A sweep finds no canary if nothing ever happened. So the stub upstream counts what it
 * receives, and the sweep FAILS if the endpoints were not actually exercised. "No leak
 * detected" is only worth reading next to "and the URLs were genuinely used".
 *
 * Usage:  node deploy/proxy/leak-sweep.mjs
 * Exit:   0 = the canary reached no observable surface, 1 = otherwise
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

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

/* The canary. Shaped like a real SAS signature value so nothing along the path can treat it
   as obviously synthetic and handle it differently from the real thing. */
const CANARY = `CANARY${crypto.randomBytes(24).toString('base64url')}CANARY`;

const AUDIENCE = 'api://dgo-platform-sweep';
let ISSUER = '';
const KID = 'sweep-key-1';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function signToken(overrides = {}) {
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: KID });
  const body = b64({
    iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600,
    sub: 'sweep-sub-1', oid: 'sweep-oid-1', preferred_username: 'Sweep@nitda.gov.ng',
    name: 'Sweep Officer', roles: ['DGO.SystemAdmin'], ...overrides,
  });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

/* Every authenticated contract key, read from the platform config rather than restated —
   a hardcoded list here would silently stop covering a key the platform later adds. */
const { EndpointKeys } = await import(path.join(REPO, 'config/endpoints.config.js'));
const INTAKE_VARS = ['INTAKE_SUBMISSION', 'INTAKE_UPLOAD', 'INTAKE_SUPPORT', 'INTAKE_STATUS', 'SCAN_UPLOAD'];

/* ── stub upstream ─────────────────────────────────────────────────────────────────── */
let upstreamHits = 0;
const sawCanaryInbound = new Set();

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
      upstreamHits++;
      // Proof the proxy really used the configured URL: the canary arrives in the query.
      if (url.search.includes(CANARY)) sawCanaryInbound.add(url.pathname);

      // One endpoint fails deliberately, and echoes its own URL in the error body — the
      // worst-behaved upstream that is still plausible. What the proxy does with that is
      // recorded below rather than assumed.
      if (url.pathname === '/flows/AI_CHAT') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'flow failed', invokedUrl: `https://prod.example/workflows/x?sig=${CANARY}` }));
      }
      if (url.pathname === '/flows/INTAKE_STATUS') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ record: { referenceId: 'NITDA-2026-000001',
          senderEmail: 'amina@example.org', status: 'review', subject: 'x', timeline: [] } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise(r => srv.listen(port, '127.0.0.1', () => r(srv)));
}

/* ── the corpus: everything observable, accumulated ────────────────────────────────── */
const corpus = [];
let BASE = '';
async function call(method, p, { token, body, headers = {}, raw, excludeFromCorpus = false } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  let res, text = '';
  try {
    res = await fetch(`${BASE}${p}`, { method, headers: h,
      body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined) });
    text = await res.text();
  } catch (e) {
    if (!excludeFromCorpus) corpus.push(String(e?.message || e));
    return { status: 0, text: '', headers: new Headers() };
  }
  /* One call is held out of the corpus: the deliberate upstream-echo case. Folding it in
     would make the corpus assertion fail for a reason that has nothing to do with the proxy
     leaking its own configuration, and a single red line covering two unrelated properties
     tells you neither. It is asserted on its own terms further down instead. */
  if (!excludeFromCorpus) {
    corpus.push(text);
    for (const [k, v] of res.headers) corpus.push(`${k}: ${v}`);
  }
  return { status: res.status, text, headers: res.headers };
}

const validSubmission = () => ({
  correspondenceType: 'Incoming', subject: 'Sweep submission', category: 'General Correspondence',
  sender: { name: 'Amina Bello', organisation: 'Example NGO', organisationType: 'NGO' },
  senderEmail: 'amina@example.org', description: 'Sweep.', attachments: [],
});

let child = null, stub = null;

async function main() {
  group('Setup');
  const dist = path.join(HERE, 'dist');
  const { files } = build({ outDir: dist, quiet: true });
  check('the bundle under test is freshly built', files.length > 0, `${files.length} modules`);

  const stubPort = await freePort();
  ISSUER = `http://127.0.0.1:${stubPort}/v2.0`;
  stub = await startStub(stubPort);

  const proxyPort = await freePort();
  BASE = `http://127.0.0.1:${proxyPort}`;

  // Every endpoint carries the canary as its signature — this is the configuration state
  // that will exist the moment real URLs are issued.
  const env = {
    PATH: process.env.PATH,
    PORT: String(proxyPort),
    DGO_TENANT_ID: '00000000-0000-0000-0000-000000000000',
    DGO_AUDIENCE: AUDIENCE,
    DGO_ISSUER: ISSUER,
    DGO_JWKS_URI: `http://127.0.0.1:${stubPort}/keys`,
    DGO_ROLE_MAP: JSON.stringify({ 'DGO.SystemAdmin': 'systemAdmin', 'DGO.Viewer': 'viewer' }),
    DGO_UPLOAD_SECRET: crypto.randomBytes(48).toString('base64'),
  };
  for (const k of EndpointKeys) env[`DGO_ENDPOINT_${k}`] = `http://127.0.0.1:${stubPort}/flows/${k}?sig=${CANARY}`;
  for (const k of INTAKE_VARS) env[`DGO_ENDPOINT_${k}`] = `http://127.0.0.1:${stubPort}/flows/${k}?sig=${CANARY}`;

  check('a canary signature is planted in every endpoint',
    Object.keys(env).filter(k => k.startsWith('DGO_ENDPOINT_')).length === EndpointKeys.length + INTAKE_VARS.length,
    `${EndpointKeys.length} contracts + ${INTAKE_VARS.length} intake destinations`);

  child = spawn(process.execPath, ['proxy/src/server.js'], { cwd: dist, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const procLog = [];
  child.stdout.on('data', d => procLog.push(String(d)));
  child.stderr.on('data', d => procLog.push(String(d)));

  // `call` reports a refused connection as status 0 rather than throwing, so the wait is
  // unconditional — a catch-only delay here never fires and the loop spins to exhaustion
  // before the child has finished binding its socket.
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    const r = await call('GET', '/healthz');
    if (r.status === 200) { up = true; break; }
    await new Promise(res => setTimeout(res, 100));
  }
  check('the fully configured proxy starts', up, procLog.join(''));
  if (!up) return;

  /* ── exercise everything ─────────────────────────────────────────────────────────── */
  group('Exercising every route');
  const token = signToken();
  const viewerToken = signToken({ roles: ['DGO.Viewer'] });

  const health = await call('GET', '/healthz');
  check('/healthz answers with every contract configured',
    health.status === 200 && JSON.parse(health.text).configuredEndpoints >= EndpointKeys.length,
    health.text.slice(0, 120));

  let forwarded = 0;
  for (const key of EndpointKeys) {
    // AI_CHAT is wired to the echoing upstream; held out of the corpus for the reason above.
    const r = await call('POST', `/dgo/${key}`, { token, body: { payload: { key } },
      excludeFromCorpus: key === 'AI_CHAT' });
    if (r.status === 200) forwarded++;
  }
  check('every authenticated contract key forwards', forwarded === EndpointKeys.length - 1,
    `${forwarded}/${EndpointKeys.length} — AI_CHAT is the deliberate upstream failure`);

  // Denials, rejections and the unknown-contract path all produce responses too.
  await call('POST', '/dgo/SINGLE_ASSIGNMENT', { body: {} });                       // 401
  await call('POST', '/dgo/SINGLE_ASSIGNMENT', { token: viewerToken, body: {} });   // 403
  await call('POST', '/dgo/NOT_A_REAL_CONTRACT', { token: viewerToken, body: {} }); // 403 fail-closed
  await call('POST', '/dgo/NOT_A_REAL_CONTRACT', { token, body: {} });              // systemAdmin → 502
  await call('GET', '/dgo/FETCH_ALL');                                              // 405
  await call('POST', '/intake/submission', { body: validSubmission() });
  await call('POST', '/intake/submission', { body: { subject: '' } });              // 400
  await call('POST', '/intake/support', { body: { name: 'A', email: 'a@b.co', message: 'help' } });
  await call('POST', '/intake/status', { body: { referenceId: 'NITDA-2026-000001', email: 'amina@example.org' } });
  await call('POST', '/intake/status', { body: { referenceId: 'NITDA-2026-999999', email: 'wrong@example.org' } });
  await call('PUT', '/intake/upload', { headers: { 'X-Upload-Ticket': 'forged.ticket' }, raw: Buffer.from('x') });
  await call('PUT', '/documents/scan', { token, headers: { 'X-Scan-Filename': 'a.pdf' }, raw: Buffer.from('x') });

  const aiChat = await call('POST', '/dgo/AI_CHAT', { token, body: {}, excludeFromCorpus: true });
  check('the deliberately failing upstream produced an error response',
    aiChat.status >= 400, `got ${aiChat.status}`);

  await new Promise(r => setTimeout(r, 300));   // let the last audit lines flush

  /* ── the control ─────────────────────────────────────────────────────────────────── */
  group('Control — were the endpoints actually used?');
  check('the upstream was reached', upstreamHits > 0, `${upstreamHits} requests`);
  check('the canary genuinely travelled to the upstream, so containment is being tested',
    sawCanaryInbound.size >= EndpointKeys.length,
    `${sawCanaryInbound.size} distinct endpoints received it`);

  /* ── the sweep ───────────────────────────────────────────────────────────────────── */
  group('Containment');
  const logged = procLog.join('');
  const responses = corpus.join('\n');

  check('the proxy leaks its own configuration in NO response body or header',
    !responses.includes(CANARY), 'a signature the proxy holds reached an HTTP client');
  check('the canary appears in NO audit line', !logged.includes(CANARY),
    'a signature reached the log pipeline');
  check('the canary is absent from /healthz', !health.text.includes(CANARY));
  check('every audit line is structured JSON, so nothing is written outside the pipeline',
    logged.split('\n').filter(Boolean).every(l => { try { JSON.parse(l); return true; } catch { return false; } }));

  // The bundle is what becomes the image. Configuration must not be in it.
  const bundleText = files.map(f => fs.readFileSync(path.join(dist, f), 'utf8')).join('\n')
    + fs.readFileSync(path.join(dist, 'Dockerfile'), 'utf8')
    + fs.readFileSync(path.join(dist, 'package.json'), 'utf8')
    + fs.readFileSync(path.join(dist, '.env.example'), 'utf8');
  check('the canary is absent from the built bundle, which becomes the image',
    !bundleText.includes(CANARY));
  check('the bundle contains no `sig=` value at all',
    !/[?&]sig=[A-Za-z0-9_\-%]{8,}/.test(bundleText));

  /* ── the honest exception ────────────────────────────────────────────────────────── */
  group('Upstream-echoed credentials');
  {
    // The proxy relays an upstream error body verbatim under `data`. If a flow ever echoed
    // its own trigger URL in a failure, that would pass through. This is a property of the
    // upstream, not a defect in the proxy — but it is a real path from a signature to a
    // browser, so it is measured rather than assumed away.
    const echoed = aiChat.text.includes(CANARY);
    check('RECORDED: an upstream that echoes its own URL in an error body is relayed to the caller',
      echoed, 'the stub echoed a URL and the proxy did not relay it — behaviour has changed');
    console.log('     ⚠️  This is the one path by which a signature can still reach a browser.');
    console.log('        It requires the FLOW to echo its own trigger URL in a failure response.');
    console.log('        Mitigation is at the flow: never return the trigger URL in an error.');
  }
}

main()
  .catch(e => { failures.push(`harness error: ${e?.stack || e}`); })
  .finally(() => {
    try { child?.kill('SIGTERM'); } catch { /* already gone */ }
    try { stub?.close(); } catch { /* already closed */ }
    console.log(`\n${failures.length ? '❌' : '✅'} ${passed} passed, ${failures.length} failed`);
    if (failures.length) { console.log('\nFailures:'); for (const f of failures) console.log(`  · ${f}`); }
    console.log(`\nCanary used: ${CANARY.slice(0, 12)}… (regenerated each run)`);
    process.exit(failures.length ? 1 : 0);
  });
