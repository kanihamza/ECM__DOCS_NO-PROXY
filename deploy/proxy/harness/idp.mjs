#!/usr/bin/env node
/**
 * Harness — identity provider.
 *
 * A real OIDC-shaped issuer: it generates an RSA key at start, publishes a JWKS the proxy
 * fetches for itself, and signs real RS256 tokens. Nothing about the verification path is
 * mocked — `proxy/src/jwt.js` runs exactly as it would against any production provider.
 *
 * IT IS DELIBERATELY NOT ENTRA, AND NOT AZURE. The proxy's only Microsoft coupling is two
 * lines in config.js that DERIVE an issuer and JWKS URI from a tenant id. Supply
 * DGO_ISSUER and DGO_JWKS_URI explicitly and they are never used — which is what this
 * harness does, and what proves the proxy is provider-neutral.
 *
 * It also mints DELIBERATELY BAD tokens. A harness that can only produce valid tokens
 * proves the happy path and nothing else; the whole point of an enforcement layer is what
 * it does with the other kind.
 *
 * Endpoints:
 *   GET  /.well-known/openid-configuration   discovery
 *   GET  /jwks                               the signing keys
 *   GET  /roles                              the six platform roles and their claim values
 *   GET  /token?role=operator[&variant=…]    mint (browser-friendly)
 *   POST /token  {role, variant, email, name}
 *   POST /rotate                             new signing key — exercises JWKS refresh
 *   GET  /_state                             what has been issued
 */

import http from 'node:http';
import crypto from 'node:crypto';

/** Entra app-role style claim values, mapped to the platform's six roles. */
export const ROLE_CLAIMS = Object.freeze({
  systemAdmin: 'DGO.SystemAdmin',
  userAdmin: 'DGO.UserAdmin',
  executive: 'DGO.Executive',
  director: 'DGO.Director',
  operator: 'DGO.Operator',
  viewer: 'DGO.Viewer',
});

export const ROLE_MAP = Object.freeze(
  Object.fromEntries(Object.entries(ROLE_CLAIMS).map(([role, claim]) => [claim, role]))
);

/**
 * Every way a token can be wrong. Each maps to a specific refusal in
 * AUTHENTICATION_CONTRACT.md §2.1–§2.3, and each is reachable from the console with one
 * click — so "does it actually refuse this?" is a thing you can see rather than trust.
 */
export const VARIANTS = Object.freeze({
  valid: 'a correctly signed, current token',
  expired: 'exp in the past',
  not_yet_valid: 'nbf in the future',
  missing_exp: 'no exp claim at all — absent is not the same as valid',
  wrong_audience: 'aud belongs to a different application',
  wrong_issuer: 'iss is a different provider',
  wrong_key: 'correctly formed, signed by a key that is not in the JWKS',
  unknown_kid: 'kid names a key the JWKS does not contain',
  alg_none: 'alg=none — the classic bypass',
  hs256_confusion: 'RS256 key material used as an HMAC secret',
  tampered: 'valid token with one byte of the payload altered',
  no_roles: 'authenticates, but carries no roles claim',
  unmapped_role: 'carries a role claim that DGO_ROLE_MAP does not map',
  nested_roles: "roles under realm_access.roles — Keycloak's default shape",
  no_subject: 'no sub and no oid — nothing to attribute an action to',
});

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');

export function startIdp({ port = 0, host = '127.0.0.1', audience = 'dgo-proxy' } = {}) {
  let keypair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  let kid = `dgo-harness-${crypto.randomBytes(4).toString('hex')}`;
  const foreign = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issued = [];

  const state = { issuer: '', jwksUri: '', audience };

  const jwkOf = (key, id) => ({ ...key.export({ format: 'jwk' }), kid: id, alg: 'RS256', use: 'sig' });

  function mint({ role = 'operator', variant = 'valid', email, name } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const claim = ROLE_CLAIMS[role];
    if (!claim && !['no_roles', 'unmapped_role', 'nested_roles'].includes(variant)) {
      throw new Error(`unknown role: ${role}`);
    }

    let header = { alg: 'RS256', typ: 'JWT', kid };
    let payload = {
      iss: state.issuer,
      aud: audience,
      iat: now,
      nbf: now - 5,
      exp: now + 3600,
      sub: `harness-${role}`,
      oid: `oid-${role}`,
      preferred_username: email || `${role}@nitda.gov.ng`,
      name: name || `Harness ${role}`,
      roles: [claim],
    };
    let signingKey = keypair.privateKey;
    let hmac = null;

    switch (variant) {
      case 'expired': payload.exp = now - 60; break;
      case 'not_yet_valid': payload.nbf = now + 3600; break;
      case 'missing_exp': delete payload.exp; break;
      case 'wrong_audience': payload.aud = 'api://some-other-application'; break;
      case 'wrong_issuer': payload.iss = 'https://evil.example/issuer'; break;
      case 'wrong_key': signingKey = foreign.privateKey; break;
      case 'unknown_kid': header = { ...header, kid: 'no-such-key' }; break;
      case 'alg_none': header = { alg: 'none', typ: 'JWT', kid }; break;
      case 'hs256_confusion': header = { alg: 'HS256', typ: 'JWT', kid }; hmac = 'shared-secret'; break;
      case 'no_roles': delete payload.roles; break;
      case 'unmapped_role': payload.roles = ['SomeOther.Role']; break;
      case 'nested_roles': delete payload.roles; payload.realm_access = { roles: [claim || 'DGO.Operator'] }; break;
      case 'no_subject': delete payload.sub; delete payload.oid; break;
      default: break;
    }

    const head = b64(header), body = b64(payload);
    let sig = '';
    if (variant === 'alg_none') sig = '';
    else if (hmac) sig = crypto.createHmac('sha256', hmac).update(`${head}.${body}`).digest('base64url');
    else sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), signingKey).toString('base64url');

    let token = `${head}.${body}.${sig}`;
    if (variant === 'tampered') {
      // Flip one character of the payload, leaving the signature intact.
      const chars = body.split('');
      chars[8] = chars[8] === 'A' ? 'B' : 'A';
      token = `${head}.${chars.join('')}.${sig}`;
    }

    const record = { at: new Date().toISOString(), role, variant, subject: payload.sub || '(none)' };
    issued.push(record);
    if (issued.length > 500) issued.shift();
    return { token, claims: payload, variant, role, expected: VARIANTS[variant] || 'unknown variant' };
  }

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body, null, 2));
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${host}:${state.port}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
      return res.end();
    }

    if (url.pathname === '/.well-known/openid-configuration') {
      return send(res, 200, {
        issuer: state.issuer, jwks_uri: state.jwksUri,
        token_endpoint: `${state.issuer}/token`,
        id_token_signing_alg_values_supported: ['RS256'],
        // Stated so nobody mistakes this for a real authorisation server.
        _harness: 'development identity provider — no user store, no consent, no login flow',
      });
    }
    if (url.pathname === '/jwks') return send(res, 200, { keys: [jwkOf(keypair.publicKey, kid)] });
    if (url.pathname === '/roles') {
      return send(res, 200, { roles: ROLE_CLAIMS, roleMap: ROLE_MAP, variants: VARIANTS });
    }
    if (url.pathname === '/rotate' && req.method === 'POST') {
      keypair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      kid = `dgo-harness-${crypto.randomBytes(4).toString('hex')}`;
      return send(res, 200, { ok: true, kid, note: 'tokens signed before this point no longer verify' });
    }
    if (url.pathname === '/_state') return send(res, 200, { issued: issued.slice(-100), kid });

    if (url.pathname === '/token') {
      if (req.method === 'GET') {
        try {
          return send(res, 200, mint({
            role: url.searchParams.get('role') || 'operator',
            variant: url.searchParams.get('variant') || 'valid',
            email: url.searchParams.get('email') || undefined,
          }));
        } catch (e) { return send(res, 400, { error: String(e.message) }); }
      }
      let raw = '';
      req.on('data', c => { raw += c; });
      return req.on('end', () => {
        let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* defaults */ }
        try { send(res, 200, mint(body)); }
        catch (e) { send(res, 400, { error: String(e.message) }); }
      });
    }
    send(res, 404, { error: 'not_found' });
  });

  return new Promise(resolve => {
    server.listen(port, host, () => {
      state.port = server.address().port;
      state.issuer = `http://${host}:${state.port}`;
      state.jwksUri = `${state.issuer}/jwks`;
      resolve({
        ...state, server, mint,
        url: state.issuer,
        issuedCount: () => issued.length,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const idp = await startIdp({ port: Number(process.env.PORT || 9101) });
  console.log(`identity provider  ${idp.issuer}`);
  console.log(`  jwks             ${idp.jwksUri}`);
  console.log(`  mint a token     ${idp.issuer}/token?role=operator`);
}
