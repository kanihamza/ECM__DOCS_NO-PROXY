#!/usr/bin/env node
/**
 * Harness — orchestrator.
 *
 * One command stands up the whole system locally:
 *
 *     node deploy/proxy/harness/harness.mjs
 *
 *   identity provider  →  issues real RS256 tokens, publishes a JWKS the proxy fetches
 *   systems of record  →  stores submissions and document bytes, answers status reads
 *   THE REAL PROXY     →  the built bundle, unmodified, as a child process
 *   control console    →  a browser UI for driving all of it
 *
 * NO CLOUD ACCOUNT, NO DOCKER, NO ENTRA, NO AZURE, NO SIGNATURES. Every endpoint the proxy
 * is configured with is issued by the local backend and carries its own signature, so the
 * credential-handling path is exercised in the same shape it will have in production
 * without a production credential existing.
 *
 * The proxy is NOT imported — it is spawned from `deploy/proxy/dist`, the same bundle the
 * container image would run, started with the same command the Dockerfile uses. Importing
 * it would test the source and quietly skip the packaging, which is where the failures
 * this harness is meant to catch actually live.
 *
 * Flags:
 *   --scenarios     run the full coverage suite against the harness, print results, exit
 *   --no-console    services only, no UI
 *   --port N        console port (defaults to an ephemeral one)
 *   --keep          with --scenarios, stay up afterwards for interactive use
 */

import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from '../build.mjs';
import { startIdp, ROLE_MAP } from './idp.mjs';
import { startBackend } from './backend.mjs';
import { startConsole } from './console.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, '..', 'dist');
const REPO = path.resolve(HERE, '..', '..', '..');

const freePort = () => new Promise(res => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

export async function startHarness({ consolePort = 0, withConsole = true, quiet = false } = {}) {
  const log = (...a) => { if (!quiet) console.log(...a); };

  // Always build. A harness that runs a stale bundle is worse than no harness — it reports
  // on code that is not the code in the tree.
  const { files } = build({ outDir: DIST, quiet: true });

  const { EndpointKeys } = await import(path.join(REPO, 'config/endpoints.config.js'));
  const INTAKE_KEYS = ['INTAKE_SUBMISSION', 'INTAKE_UPLOAD', 'INTAKE_SUPPORT', 'INTAKE_STATUS', 'SCAN_UPLOAD'];

  const audience = 'dgo-proxy-harness';
  const idp = await startIdp({ audience });
  const backend = await startBackend({});
  const proxyPort = await freePort();

  const env = {
    PATH: process.env.PATH,
    PORT: String(proxyPort),
    // The proxy still requires a tenant id. Supplying the issuer and JWKS explicitly means
    // it is never read for anything — which is exactly how a non-Microsoft deployment is
    // configured today, without a code change.
    DGO_TENANT_ID: 'harness-no-tenant',
    DGO_ISSUER: idp.issuer,
    DGO_JWKS_URI: idp.jwksUri,
    DGO_AUDIENCE: audience,
    DGO_ROLE_MAP: JSON.stringify(ROLE_MAP),
    DGO_UPLOAD_SECRET: crypto.randomBytes(48).toString('base64'),
    // Left false deliberately, so the rate limiter keys on the real source address and the
    // limit can actually be demonstrated.
    DGO_TRUST_FORWARDED_FOR: 'false',
    DGO_UPSTREAM_TIMEOUT_MS: '2500',   // short, so the hang fault reaches 504 while you watch
    DGO_INTAKE_REF_PREFIX: 'NITDA',
  };
  for (const k of [...EndpointKeys, ...INTAKE_KEYS]) env[`DGO_ENDPOINT_${k}`] = backend.endpointFor(k);

  const auditEvents = [];
  const child = spawn(process.execPath, ['proxy/src/server.js'], {
    cwd: DIST, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let alive = true;
  child.on('exit', code => { alive = false; auditEvents.push({ event: 'harness:proxy-exited', code }); });

  const ingest = buf => {
    for (const line of String(buf).split('\n')) {
      if (!line.trim()) continue;
      try { auditEvents.push(JSON.parse(line)); }
      catch { auditEvents.push({ event: 'proxy:stderr', line }); }
      if (auditEvents.length > 2000) auditEvents.shift();
    }
  };
  child.stdout.on('data', ingest);
  child.stderr.on('data', ingest);

  const proxy = { url: `http://127.0.0.1:${proxyPort}`, port: proxyPort, child, alive: () => alive };

  // Wait for the socket rather than guessing an interval.
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    try { const r = await fetch(`${proxy.url}/healthz`); up = r.ok; }
    catch { /* not yet */ }
    if (!up) await new Promise(r => setTimeout(r, 100));
  }
  if (!up) {
    child.kill('SIGTERM'); await idp.close(); await backend.close();
    throw new Error(`the proxy did not start:\n${auditEvents.map(e => JSON.stringify(e)).join('\n')}`);
  }

  const ctx = {
    idp, backend, proxy, auditEvents, transcript: [],
    contractKeys: EndpointKeys, intakeKeys: INTAKE_KEYS, audience, modules: files.length,
  };

  let ui = null;
  if (withConsole) {
    ui = await startConsole({ port: consolePort, ctx });
    ctx.console = ui;
  }

  ctx.stop = async () => {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    await Promise.allSettled([idp.close(), backend.close(), ui ? ui.close() : Promise.resolve()]);
  };

  log('');
  log('  DGO proxy — local harness');
  log('  ─────────────────────────────────────────────────────────────────');
  if (ui) log(`  control console      ${ui.url}`);
  log(`  proxy                ${proxy.url}          (built bundle, ${files.length} modules)`);
  log(`  identity provider    ${idp.issuer}`);
  log(`  systems of record    ${backend.url}`);
  log(`  contracts configured ${EndpointKeys.length} + ${INTAKE_KEYS.length} intake destinations`);
  log('');
  log('  No Azure, no Entra, no Docker, no Power Automate, no signatures.');
  log(`  Mint a token:  curl -s ${idp.issuer}/token?role=operator`);
  log('');

  return ctx;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf('--port');
  const ctx = await startHarness({
    consolePort: portIdx >= 0 ? Number(args[portIdx + 1]) : 0,
    withConsole: !args.includes('--no-console'),
  });

  const shutdown = async () => { console.log('\n  stopping…'); await ctx.stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (args.includes('--scenarios')) {
    const { runScenarios } = await import('./scenarios.mjs');
    const ok = await runScenarios(ctx);
    if (!args.includes('--keep')) { await ctx.stop(); process.exit(ok ? 0 : 1); }
    console.log('\n  --keep given: services still up. Ctrl-C to stop.\n');
  } else {
    console.log('  Ctrl-C to stop.\n');
  }
}
