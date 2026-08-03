# Proxy — deployable build

Packages the authenticating proxy in [`proxy/`](../../proxy/) into a self-contained, runnable
container bundle, and verifies the result by running it.

**Status: build complete and verified locally; the container image itself has not been built
here — no Docker daemon in this environment.** See [What is not verified](#what-is-not-verified).

This directory is **additive**. Nothing in `proxy/`, `config/`, `package.json`, the CI
workflow or any other part of the repository is modified, and the build never writes outside
`deploy/proxy/dist/`.

---

## Why a build step exists at all

`proxy/` cannot be deployed by copying the directory. Three of its modules import
configuration that lives at the repository root:

| Module | Imports |
|---|---|
| `proxy/src/authorize.js` | `../../config/rbac.config.js` |
| `proxy/src/config.js` | `../../config/endpoints.config.js` |
| `proxy/src/intake.js` | `../../config/correspondence-categories.config.js` |

Those imports are deliberate. `proxy/README.md` states the reasoning: the permission matrix
is imported from the platform rather than restated, *"because two copies of an authorization
matrix drift, and the drift is silent and always in the unsafe direction."* The same applies
to the endpoint contract keys and the public category vocabulary — the latter had **already**
drifted once, carrying `Invitation` where the platform used `Event Invitation`, which is
finding F-032.

So the build must carry those files along rather than break the link or duplicate them. That
is the whole job: **resolve what the proxy actually needs, and emit it in a layout that
starts.**

Ship `proxy/` on its own and the container dies at start with `ERR_MODULE_NOT_FOUND` — which
is [asserted as a negative control](#the-negative-control), not assumed.

## Design

**The bundle mirrors the repository layout.** `proxy/src/…` and `config/…` keep their paths,
so `../../config/rbac.config.js` resolves inside the bundle exactly as it does in the
repository.

That choice is what makes the rest sound: **no import specifier is rewritten, so every
emitted file is a byte-identical copy of its source.** A hash in `BUILD_MANIFEST.json` is
therefore a hash of the repository file, and a deployed image can be tied back to reviewed
code by recomputing it against a checkout. A build that edits sources on the way through can
prove nothing of the sort. `verify.mjs` asserts the byte-identity on every run.

**The module graph is walked, not listed.** A hardcoded file list goes stale the first time
someone adds an import, and the failure surfaces as a container that crashes on boot in
whichever environment it reached first. The build starts at `proxy/src/server.js` and follows
every relative import.

**No dependencies, enforced rather than assumed.** The proxy verifies tokens with
`node:crypto` and has no third-party library in the trust path. If a bare import specifier
ever appears in the graph, **the build fails** rather than emitting a bundle that cannot
resolve it. There is no `npm install` in the image.

**The build fails, loudly, before the container can.** After emitting, it re-resolves every
relative import *inside the output directory*. The graph walk proves the files exist in the
repository; this proves they still resolve where they were put.

## Files

| File | Role |
|---|---|
| `build.mjs` | Walks the graph from `proxy/src/server.js`, emits the bundle, writes the manifest |
| `verify.mjs` | Starts the emitted bundle as a child process and drives it over real HTTP — 58 assertions |
| `Dockerfile` | `node:20-slim`, unprivileged, health-probed. Copied into the bundle by the build |
| `.env.example` | Every variable, annotated with what fails and how when it is absent |
| `leak-sweep.mjs` | Plants a canary signature in all 24 endpoints and hunts it on every observable surface — 15 assertions |
| `endpoint-inventory.mjs` | Every Power Automate URL that exists anywhere, and whether the proxy has a slot for it |
| `CUTOVER_READINESS.md` | What is concluded, what is open, and the signature-handling procedure |
| `harness/` | **The whole system running locally** — real IdP, real storage, control console, 81 assertions. No Azure, Entra, Docker or signatures. See [`harness/README.md`](harness/README.md) |

## Build

```bash
node deploy/proxy/build.mjs              # → deploy/proxy/dist/
node deploy/proxy/verify.mjs             # builds, starts it, asserts 58 properties
node deploy/proxy/leak-sweep.mjs         # canary containment — 15 properties
node deploy/proxy/endpoint-inventory.mjs # URL inventory and configuration checklist
node deploy/proxy/harness/harness.mjs    # the whole system, locally — console + services
node deploy/proxy/harness/scenarios.mjs  # full coverage suite — 81 properties
```

> **⚠️ The harness found a defect: `PUT /documents/scan` is unreachable through the bundled
> host.** Channel C (registry scan intake) cannot be invoked in the deployable artifact —
> `server.js` JSON-parses its body while the handler expects a Buffer. One-line fix, not
> applied because `proxy/` is untouched. Full detail in
> [`harness/README.md`](harness/README.md#-known-defect--channel-c-is-unreachable-in-the-deployable-bundle).

> **Before creating any replacement signature, read
> [`CUTOVER_READINESS.md`](CUTOVER_READINESS.md).** Two items are open that would otherwise
> force regenerating them a second time.

Output:

```
✅ built 10 modules → deploy/proxy/dist
   config/correspondence-categories.config.js
   config/endpoints.config.js
   config/rbac.config.js
   proxy/src/{authorize,config,handler,intake,jwt,server,upload}.js
   commit a45e582 · entry proxy/src/server.js · 0 runtime dependencies
```

`dist/` is git-ignored — it is reproducible from any commit, and committing it would put a
second copy of `proxy/src` in the tree, which is the drift the build exists to prevent.

> **No npm script was added.** `package.json` is existing repository content and is left
> untouched. If you want `npm run build:proxy`, the line is
> `"build:proxy": "node deploy/proxy/build.mjs"` — that is a one-line change to make
> deliberately, not a side effect of adding a build.

## Container

The build context is the **bundle**, not the repository:

```bash
node deploy/proxy/build.mjs
docker build -t dgo-proxy deploy/proxy/dist
docker run --rm -p 8081:8081 --env-file deploy/proxy/.env dgo-proxy
```

That keeps the context to the ten files actually deployed. The repository root holds a 16 MB
archive and two client applications, none of which belong in a proxy image — and a context of
exactly what ships is easier to audit than a context plus an ignore file.

The image runs as the unprivileged `node` user. The proxy holds the only copy of the signed
Power Automate URLs, so it is the last process in this system that should be running as root.

### Deploy

Any host that runs Node 20 and holds secrets. `proxy/README.md` names Azure Container Apps
and App Service as the straightforward routes, and this image suits both.

**Give the proxy the only copy of the signed URLs.** Use Container Apps secrets or App
Service Key Vault references — never image layers, never a committed `.env`. Terminate TLS in
front, and restrict egress to the Power Automate environment.

Set `DGO_TRUST_FORWARDED_FOR=true` **only** when the proxy genuinely sits behind a front door
that overwrites `X-Forwarded-For`. Trusting it otherwise lets any caller spoof a source
address and defeat the intake rate limit entirely.

## What verification proves

`verify.mjs` starts the **emitted bundle** as a real child process, over a real socket, and
drives it with real HTTP. `npm run test:proxy` in the repository exercises the *source*; this
exercises the *build*, and only this can catch what a packaging step introduces — a module
left out, an import that resolved in the repository but not in the output layout, a missing
`type: module`, an entry point naming a file that is not there.

Nothing inside the proxy is mocked. Tokens are signed with an RSA key generated at run time
and served from a local JWKS endpoint **the proxy fetches for itself**, so JWKS retrieval,
`kid` selection, signature verification, claim validation, role mapping and authorization all
run exactly as they will in the tenant.

```
Build                  10 modules · byte-identity vs repository · manifest · Dockerfile ↔ entry agreement
Start-up               the bundle boots · /healthz · discloses no signed URL
Authenticated path     401 anonymous · tampered signature · alg=none · expired · 403 viewer on a write
                       §2.4 role/user/userEmail/payload.role all stripped · §2.2–2.3 identity and role
                       are token-derived · the caller's bearer token is not passed upstream
§2.6 Idempotency       replay served from the store, upstream called once
Anonymous intake       202 not 200 · server-minted reference · client referenceId discarded
                       channel fixed server-side · service-catalogue category rejected · no read route
Rate limiting          enforced by the running build
Upload brokering       forged ticket refused · ticketless upload refused
Credential containment no audit line contains the signed URL · every log line is JSON
Dockerfile probe       the HEALTHCHECK command, as written in the file, passes live and fails dead
Negative control       a bundle missing a vendored config refuses to start, and names it

✅ 58 passed, 0 failed
```

### The negative control

Everything above passes on a correct bundle, which means nothing unless it can go red on a
broken one. So the suite builds a second bundle, **deletes `config/rbac.config.js` from it**,
and asserts that bundle refuses to start and names the missing module.

That is not a hypothetical break: it is exactly the bundle a naive packaging step produces by
copying `proxy/` alone. The assertion is what makes the other 57 worth reading.

## What is not verified

Stated plainly, so nobody assumes otherwise:

- **The container image was never built.** No Docker daemon was available in the environment
  where this was written. The `Dockerfile` is therefore unexercised as a whole — its
  `HEALTHCHECK` logic is run directly against the live proxy, and its `CMD` is asserted to
  match the bundle's entry point and `package.json` start script, but `docker build` itself
  has not been run. **Build it once before relying on it.**
- **No real Entra tenant.** The issuer, audience and JWKS in verification are local. The
  signature path is real; the tenant integration is not.
- **No real Power Automate endpoint.** Upstreams are local stubs that record what they
  receive. That is what makes the identity-stripping and credential-containment assertions
  possible, but it is not an integration test.
- **Nothing about deployment.** Standing the proxy up, registering the Entra application and
  moving the signed URLs into its environment remain steps 5–7 of `STATUS_REPORT.md` §6.

## Before scaling out

Unchanged from `proxy/README.md`, and load-bearing here because a container image is the
thing that makes running N replicas easy. Three stores are **in memory and therefore per
instance**:

1. **The rate limiters** — behind N replicas the effective limits are N × 5/min for
   submissions and N × 10/min for status reads. The status limit is the control standing
   between a guessable reference and an enumeration run.
2. **The reference minter** — two instances will mint the same registry reference.
3. **The consumed-ticket set** — single-use is enforced per instance, so a ticket could be
   redeemed up to N times.

Run **one replica** until all three are backed by a shared store, or put the limits in a
front-door WAF rule and the numbering in the registry.
