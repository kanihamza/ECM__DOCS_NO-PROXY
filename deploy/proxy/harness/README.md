# Local harness

The whole system, running on your machine, in one command.

```bash
node deploy/proxy/harness/harness.mjs
```

**No Azure. No Entra. No Docker. No Power Automate. No SharePoint. No signatures. No npm
install.** Node 20 and this repository are the entire prerequisite list.

```
  control console      http://127.0.0.1:PORT
  proxy                http://127.0.0.1:PORT     (the built bundle, 10 modules)
  identity provider    http://127.0.0.1:PORT
  systems of record    http://127.0.0.1:PORT
  contracts configured 19 + 5 intake destinations
```

---

## What is actually running

| Component | What it is |
|---|---|
| **Proxy** | The **real** proxy — the built bundle from `deploy/proxy/dist`, spawned as a child process with the same command the Dockerfile runs. Not imported, not stubbed, not modified |
| **Identity provider** | A real OIDC-shaped issuer: generates an RSA key at start, publishes a JWKS the proxy fetches for itself, signs real RS256 tokens. Also mints **15 deliberately broken variants** |
| **Systems of record** | Stands in for the flows and the document library. It **really stores** what it is sent — a submission made through the proxy is readable back through the proxy, and uploaded bytes are held and their digests checked |
| **Control console** | A browser UI for driving all of it and watching the audit stream, registry records and document library update live |

The proxy is spawned rather than imported deliberately. Importing it would exercise the
source and quietly skip the packaging — which is exactly where the defect documented below
was hiding.

## Why this proves the proxy needs neither Azure nor Entra

The proxy's only Microsoft coupling is two lines in `config.js` that *derive* an issuer and
JWKS URI from a tenant id. Supply `DGO_ISSUER` and `DGO_JWKS_URI` explicitly and those lines
never execute. The harness does exactly that, against a local issuer:

```js
DGO_TENANT_ID: 'harness-no-tenant',       // required, but never read for anything
DGO_ISSUER:    idp.issuer,                // http://127.0.0.1:PORT
DGO_JWKS_URI:  idp.jwksUri,
```

Every endpoint is issued by the local backend and carries its own `?sig=` value, so the
credential-handling path runs in the same shape it will have in production — without a
production credential existing.

**The one provider gap:** `roleFromClaims` reads a *flat* claim. Keycloak's default
`realm_access.roles` is nested and does not map (asserted in the suite). Flatten it with a
client-scope mapper, or use a provider that emits flat roles.

## Running it

```bash
# Interactive — services up, console in a browser, Ctrl-C to stop
node deploy/proxy/harness/harness.mjs

# Full coverage suite: start, run 81 assertions, tear down, exit 0/1
node deploy/proxy/harness/scenarios.mjs

# Both — run the suite, then stay up for interactive poking
node deploy/proxy/harness/harness.mjs --scenarios --keep

# Fixed console port; services only
node deploy/proxy/harness/harness.mjs --port 9200
node deploy/proxy/harness/harness.mjs --no-console
```

Ports are ephemeral by default, so several harnesses can run at once without colliding.

## The console

Three panels on the left, six live views on the right.

**1 · Mint a token** — any of the six platform roles, and any of fifteen broken variants
(`expired`, `alg_none`, `hs256_confusion`, `tampered`, `wrong_key`, `unknown_kid`,
`nested_roles`, `no_subject`, …), each labelled with what it is meant to prove. Plus
**rotate signing key**, which invalidates every token minted before it.

**2 · Send a request** — presets for every route including all 19 contracts, or hand-write
method, path and body. Requests are made **server-side**: the proxy sends no CORS headers
(correctly — it is not a public API), and routing through the console means it sees the true
response including headers a page could not read.

**3 · Break something** — inject a fault into any contract: `500`, `404`, slow, or hang.
Watch a 500 surface as **502** and a hang as **504** once the 2.5 s upstream timeout elapses.

Live views: **last response**, **audit stream** (the proxy's own JSON lines), **registry
records**, **document library** (with digests), **backend calls** (showing the identity the
backend actually received), and a **transcript**.

## Coverage — 81 assertions, all passing

| Group | What it covers |
|---|---|
| Health and configuration | 24 endpoints configured, nothing unconfigured, no signature in `/healthz` |
| All 19 contracts | every contract forwards, the backend receives every one, and none was called without its signature |
| **Role × contract matrix** | **all 114 pairs** — 6 roles × 19 contracts — checked against expectations *derived from* `ACTION_PERMISSION` and `Roles`, not restated |
| Token refusals | **14 variants**: expired, not-yet-valid, missing exp, wrong audience, wrong issuer, wrong key, unknown kid, `alg=none`, HS256 confusion, tampered, no subject, no roles, unmapped role, nested roles |
| Identity handling | `role`/`user`/`userEmail`/`actor`/`persona`/`payload.role` stripped; the backend sees only token-derived identity; the strip is audited |
| Idempotency | replay served from the store, backend called once, another principal never served the cached response |
| Anonymous intake | 202 not 200, server-minted reference, client reference discarded, channel forced to `Portal`, path separator stripped to a basename |
| Upload brokering | ticket issued per attachment, bytes stored, digest verified end to end, **single-use enforced**, mismatched bytes refused, forged ticket refused |
| Status read-back | correct pair returns the record; wrong email and unknown reference are indistinguishable; **internal timeline notes withheld**; allow-list drops unlisted fields |
| Helpdesk | case accepted, `CASE-` reference distinct from a registry reference |
| Upstream failures | 500 → **502**, hang → **504**, recovery after the fault clears |
| Route discipline | GET on a contract → 405, no contract key → 404, `/intake-not-really/` does not reach the anonymous route |
| Validation and rate limiting | service-catalogue category rejected, internal correspondence type refused, rate limit closes |
| Key rotation | old key keeps working from cache, new key refused inside the refresh window — the **designed** behaviour, asserted so a policy change surfaces here |
| Credential containment | no signature in any audit line, forwards/denials/rejections/intake/upload all audited |

### Two operational findings the suite records

**Key rotation is not instantaneous.** `jwt.js` caches JWKS for 1 hour and rate-limits the
forced refresh an unknown `kid` triggers to 60 seconds — deliberately, so forged kids cannot
be used to hammer the provider. The consequence: a newly rotated key is refused for up to a
minute, and a retired key stays accepted until the TTL expires. **Overlap keys when
rotating; do not cut over hard.**

**The status route's two denials are identical apart from `correlationId`**, which is random
on every request and therefore carries no signal about whether a record exists. The
property holds; `proxy/README.md`'s "byte-identical" is just loose phrasing.

---

## ⚠️ Known defect — channel C is unreachable in the deployable bundle

**`PUT /documents/scan` cannot be invoked through the bundled `node:http` host, for any
input.** Found by this harness, which is precisely what it is for.

`proxy/src/server.js:81` decides whether to read the body as raw bytes with a test that names
exactly one route:

```js
const isUpload = req.method === 'PUT' && /^\/+intake\/+upload\/*$/.test(path);
```

`/documents/scan` does not match, so its body is JSON-parsed — but `handleScanIntake` expects
a Buffer: it calls `verifyBytes(req.body)` and reads `req.body.length`. Confirmed directly
against the handler:

```
handleScanIntake(… body: <Buffer> …)  →  202  works
handleScanIntake(… body: {}       …)  →  400  missing_body
```

and through the running server, binary bytes never reach it at all — `JSON.parse` throws
first and `server.js` answers `400 invalid_json`.

**Why the repository's own tests pass.** `proxy/test/scan.test.mjs` calls `handleRequest()`
directly with `body: <Buffer>`, bypassing `server.js`. Twenty-five assertions hold on a route
that cannot be invoked in the artifact that ships.

**Severity: functional outage, not a security hole.** The failure happens during body
reading, *before* the auth gate, so the route is closed to everyone — an anonymous caller
gets the same 400 as an authorised clerk. Nothing is admitted that should not be.

**The fix is one line in `proxy/src/server.js`:**

```js
const isUpload = req.method === 'PUT' &&
  (/^\/+intake\/+upload\/*$/.test(path) || /^\/+documents\/+scan\/*$/.test(path));
```

**Not applied.** `proxy/` is untouched by request. The scenario suite asserts the defect
**still exists**, so applying the fix turns those assertions red — deliberately: a defect
recorded as a passing test is a defect nobody notices has been repaired. When it is fixed,
restore the real assertions (viewer denied 403, anonymous denied 401, operator deposits 201
with `depositedBy` from the token, library holds it on the `Registry` channel) — they are in
the git history of `scenarios.mjs`.

## Files

| File | Role |
|---|---|
| `harness.mjs` | Orchestrator — builds, starts everything, wires the environment, prints the banner |
| `idp.mjs` | Identity provider: JWKS, token minting, 15 broken variants, key rotation |
| `backend.mjs` | Systems of record: 19 contracts + 5 intake destinations, real storage, fault injection |
| `console.mjs` | Control console — UI and server-side request driver |
| `scenarios.mjs` | The 81-assertion coverage suite |

Zero dependencies, `node:http` and `node:crypto` only — the same commitment the proxy itself
holds. Nothing outside `deploy/proxy/` is written to, and nothing in the repository is
modified.
