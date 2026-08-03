# Cutover readiness — conclude before any signature is created

**Position: not ready to mint. Seven items are open, and two of them would force a second
regeneration if signatures were issued today.**

A Power Automate signature is a bearer credential from the instant it exists. Every place it
is handled afterwards is a place it can leak, and a leak means regenerating all of them again
— so everything that can be settled *without* a real signature must be settled first. This
document is the record of what is settled, what is not, and the handling procedure for the
moment signatures are finally issued.

Regenerate this evidence at any time:

```bash
node deploy/proxy/verify.mjs             # 58 assertions — the build runs and enforces
node deploy/proxy/leak-sweep.mjs         # 15 assertions — a canary signature stays contained
node deploy/proxy/endpoint-inventory.mjs # every URL that exists, and whether it has a slot
npm run test:secrets                     # the ratchet — no new signature in a tracked file
```

---

## 1. Concluded — verified, no signature required

| | Evidence |
|---|---|
| **The proxy builds into a deployable bundle** | 10 modules, 0 runtime dependencies, every file byte-identical to its repository source and hashed in `BUILD_MANIFEST.json` |
| **The built bundle starts and enforces** | 58 assertions against the running process: 401 anonymous, tampered signature, `alg=none`, expired token, 403 viewer-on-write, identity stripping, idempotent replay, anonymous intake, rate limiting, forged upload tickets |
| **A signature placed in configuration stays contained** | 15 assertions. A canary is planted as the `sig=` value of **all 24 endpoints**, every route is driven, and the canary reaches **no** response body, **no** response header, **no** audit line, **not** `/healthz`, and **not** the bundle that becomes the image |
| **The containment test is not vacuous** | The stub upstream confirms the canary genuinely travelled to **19 distinct endpoints** — "no leak" is only meaningful beside "and the URLs were actually used" |
| **The bundle carries no signature-shaped string at all** | Asserted by regex over every emitted file, the Dockerfile, `package.json` and `.env.example` |
| **No signature is in any tracked file** | `npm run test:secrets` is green. The two files the rotation register listed (`newack/config.js`, `document-portal/js/data.js`) no longer exist — both were retired |
| **The full URL inventory is known** | **25 workflows, 31 signatures**, reconciling exactly with `docs/architecture/ROTATION_REGISTER.md`. All 25 are archive-only |
| **A missing config fails loudly, not silently** | Negative control: a bundle with `config/rbac.config.js` removed refuses to start and names the module |

## 2. Open — resolve before minting

### Blocking. Issuing signatures now means issuing some of them twice.

**B1 · Six workflows have no proxy slot.** The architecture's load-bearing rule is that the
proxy is the *only* component holding a credential for the systems of record. That is only
true if it can hold all of them. Each of these needs a decision — **decommission** (delete
the trigger, nothing to configure) or **add a slot** (a contract key in
`config/endpoints.config.js` and a permission in `ACTION_PERMISSION`):

| Workflow GUID | Identified as | Note |
|---|---|---|
| `02a3a70f3dec4dcd9a85a244a60c65b9` | `API_GET` | newack — the component was retired at D6(b). Likely decommission |
| `37642ba3597f4cf58288cc71b5e6b519` | *unidentified* | The register names it `FETCH_ACTIVITIES`; a second flow already claims that slot |
| `5b29edc84b5d4a8db3c885d8441aa977` | `EVENT_INFO_URL` | Appears in one archive member only |
| `7995c1eb50d94d5daa2780e71391d874` | `DOCS_API_URL` | Possibly superseded by `GET_DOCS` |
| `c43388639d14452faef4ca3042a95b23` | *unidentified* | No assignment name recoverable |
| `ca0bafc172114e0bb4853c135246654c` | `tracking` | Portal read-back, predates `POST /intake/status` |

Leave one unresolved and it keeps being invoked from outside the proxy — which is exactly
the credential-in-client-code problem the proxy was built to retire.

**B2 · One slot collision.** `DGO_ENDPOINT_REFERENCE_DATA` is claimed by **two** workflows —
`d67f2acb…` (`REFERENCE_DATA`) and `ff455c68…` (`LOOKUPS_URL`, 2 signatures). A variable
holds one URL. Whichever loses stays reachable from wherever it is invoked today. Decide
which is current, decommission the other, or add a distinct contract key.

### Non-blocking for signatures, but required before the proxy is trusted in production

**O1 · The container image has never been built.** No Docker daemon was available. The
`HEALTHCHECK` logic is executed directly and the `CMD` is asserted against the bundle entry
point, but `docker build` itself has not run. Build it once — before, not after, the signed
URLs go into its environment.

**O2 · The Entra application is not registered.** Signature verification is exercised against
a real RSA key and a real JWKS fetch, but against a local issuer. Tenant integration —
issuer, audience, the six app roles and `DGO_ROLE_MAP` — is unproven. This is step 5 of
`STATUS_REPORT.md` §6 and does not depend on any signature, so it can and should be done now.

**O3 · `ECM_DOCS_DEV.zip` is still tracked and carries all 31 signatures.** Deleting it
revokes nothing, which is why it is still there. But the sequence matters: replace the flows,
confirm the old triggers are **deleted**, and only then purge the archive and shrink
`tests/secrets-baseline.txt`. Purging first destroys the only inventory of what must be
decommissioned — nine of the signatures appear nowhere else.

**O4 · `TARGET_ARCHITECTURE.md` §3.7 is stale.** It requires reconciling the role vocabulary
against `ECM_ActivityHub_Portal/js/core/router.js` **before activation**. That file no longer
exists — the ActivityHub was retired at D6(b). The requirement reads as outstanding when it
is moot, and at activation someone will either chase a deleted file or skip a section that
looks blocking. It needs a correction note, not silent deletion.

**O5 · Multi-replica state.** The rate limiters, the reference minter and the consumed-ticket
set are in memory and per instance. Run **one replica** until they are backed by a shared
store. The status-read limiter is the control standing between a guessable reference and an
enumeration run.

## 3. The one leak path that survives

The proxy never discloses its own configuration. There is exactly one route by which a
signature could still reach a browser, and it is measured rather than assumed away:

**An upstream that echoes its own trigger URL in an error body is relayed to the caller.**
On upstream failure the proxy returns `{ ok:false, error:'upstream_error', data }` where
`data` is the upstream's response verbatim. If a flow ever returns its own trigger URL in a
failure message, that URL travels to whoever made the request.

This is a property of the flow, not a defect in the proxy — but it is real, it is asserted in
`leak-sweep.mjs`, and the mitigation is at the flow: **never return the trigger URL in an
error response.** Confirm this for each flow as it is created.

## 4. Handling procedure — for the moment signatures are issued

Ordered so that no step creates an exposure the next step has to clean up.

1. **Resolve B1 and B2 first.** Know exactly how many URLs are needed and which variable each
   one lands in. `node deploy/proxy/endpoint-inventory.mjs` prints the checklist.
2. **Build the image and register the Entra application** (O1, O2). Both are independent of
   signatures. Doing them after means discovering an integration problem while live
   credentials sit in a config store.
3. **Create each flow and put its URL straight into the secret store.** Container Apps
   secrets or App Service Key Vault references — never a file, never a terminal that keeps
   scrollback, never a chat message, never a ticket.
4. **Do not echo, log or `cat` a URL.** If a shell is unavoidable, disable history first
   (`set +o history`) and read into a variable rather than passing it as an argument —
   arguments are visible in the process table.
5. **Never commit one.** `deploy/proxy/.gitignore` excludes `.env`, and
   `npm run test:secrets` fails any tracked file carrying a signature. Both are ratchets, not
   substitutes for not doing it.
6. **Verify by count, not by value.** `GET /healthz` reports `configuredEndpoints` and lists
   what is still unconfigured, and never discloses a URL. That is the check.
7. **Delete the old triggers.** Replacement revokes nothing on its own. A new production flow
   standing beside a still-enabled pilot flow leaves every leaked signature live. The
   deliverable per row is *deleted or regenerated*, not *superseded*.
8. **Then, and only then, purge the archive** and shrink the ratchet baseline (O3).

## 5. What this does not cover

- **Reference entropy (F-030).** Registry references are sequential and guessable; the
  submitter's email is the only secret in the status-lookup pair, and submitters publish it.
  Rate limiting makes online guessing impractical — it is not a substitute for an
  unguessable token. Unaffected by signature handling, and still open.
- **Network reachability.** Whether the deployment host can reach the Power Automate
  environment is a property of that host. It was not tested, and testing it from a sandbox
  would prove nothing about production.
