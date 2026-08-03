# Remediation sweep — disposition of every audit finding

**Audit:** `docs/forensic/18e9f4d/` (24 findings, F-001 … F-024)
**Swept:** 2026-08-03
**Branch:** `claude/platform-architecture-security-4iwgff`

The audit is pinned to commit `18e9f4d` and is **not** edited by this sweep — a report that
gets rewritten as its findings are fixed stops being evidence. This file records what was done
about each one, and is the document that changes.

Where the sweep found the audit's own figure to be wrong, the correction is recorded here and
flagged in the affected line, rather than silently applied to the pinned report.

---

## Corrections to the audit

| Finding | Audit said | Measured during remediation |
|---|---|---|
| F-012 | `modules/comments.js:12` interpolates `Scoped to ${ref}` into an HTML sink | **Not a live sink.** `core/ui.js:50` — `head(title, _subtitle, _eyebrow)` renders only the title and discards the subtitle, so the value was never emitted. Escaped anyway, so that giving `head()` a visible subtitle later cannot silently open one. |
| F-018 | 2 route/action divergences | **5 distinct** `role:route:contract` divergences (14 `role:route:action` pairs). The audit's two are among them. All five fail closed. |
| F-023 | README states 22, archive holds 31 | Confirmed and quantified: the 31 in `ECM_DOCS_DEV.zip` are a **strict superset** of the 22 ever committed as loose files — 9 appear nowhere else, 0 appear only in history. |

An error introduced **by the audit itself** was also found and fixed: `00-provenance.md`
reproduced four live SAS signatures verbatim as evidence, inside the deliverable reporting
them. `tests/check-secrets.mjs` flagged the file as a new leak. All four are redacted in both
the active and superseded copies, with the redaction noted in place.

---

## Disposition

### Remediated in this sweep

| ID | Sev | What was done |
|---|---|---|
| F-001 | High | `scripts/setup-local.mjs` rewritten. It no longer opens `ECM_DOCS_DEV.zip` or reads the operations manifest. Endpoints come from `DGO_ENDPOINT_*` environment variables, `--from-env-file`, or `--from-json`; absent any of those it writes placeholders. **Rotation of the already-distributed signatures is still outstanding — see Held.** |
| F-002 | High | `newack/config.js` no longer carries the signature; it reads `window.NITDA_LOCAL` from a git-ignored `config.local.js`. `newack/config.example.js` added. Asserted by two smoke tests. |
| F-006 | High | `ECM_ActivityHub_Portal/js/core/router.js` — `canOpen()` no longer returns `true` before consulting `ROUTE_ROLES` while auth is inert. It evaluates in both postures. Three smoke tests cover the predicate; the default `Officer` identity is now refused `/admin`, `/audit`, `/directory`, and `config.example.js` documents `devIdentity` so the restriction is usable. |
| F-012 | Medium | Escaped. See correction above — it was not a live sink. |
| F-013 | Medium | `endpointConfigStatus()` added to `config/endpoints.config.js`; `<dgo-shell>` renders a themed banner when zero endpoints resolve. Placeholders count as unset. Height is measured at runtime and reserved via `--dgo-shell-banner-h`, verified to contain exactly at 320/390/768/1024/1280/1440 px and at short viewports. |
| F-014 | Medium | `tests/check-imports.mjs` now covers all **11 pages across all four apps** (was 2) and checks classic `<script src>` targets as well as module graphs — the two added apps use classic scripts, so listing them alone would have added no coverage. `scripts/check-links.mjs` crawls all four apps, skips all off-origin URLs, and no longer routes through `npx`. The CI link job is now **gating**; a separate advisory job covers external hosts. |
| F-015 | Medium | ActivityHub smoke coverage: 1 test → 7. Route rendering, `canOpen()` in both directions, denial rendering, CSP/referrer, third-party pinning. |
| F-016 | Medium | `newack/` smoke coverage: 0 tests → 6. Page loads, CSP/referrer, no-SAS-served, output escaping, empty committed config. |
| F-017 | Medium | `tests/secrets-baseline.txt` entries now carry `<path>  YYYY-MM-DD`. The ratchet fails past the expiry and fails on an entry with no date. Verified in all three states. |
| F-018 | Low | `tests/governance.test.mjs` asserts route access against action permission via `ActionOwnership`. All five divergences are listed explicitly; the test fails on a **new** one and on a listed one that gets **fixed but not delisted**. Mutation-tested in both directions. |
| F-019 | Medium | `/healthz` returns `{ok:true}` only. Configured-endpoint counts, unconfigured names and idempotency-store size moved to `/healthz/detail`, behind the same bearer verification as every other route. |
| F-020 | Medium | `stripAssertedIdentity()` walks the whole body — every nested object and array — instead of the top level and `payload`. Cycle-safe, depth-bounded, and a body too deep to sanitise is **refused** (400) rather than forwarded half-cleaned. 7 new proxy assertions; all 7 fail against the old implementation. |
| F-021 | Low | `esc()` applied at `modules/operator-hud.js` (server-supplied collection counts) and `modules/reports.js` (four date filter `value=` attributes). |
| F-022 | Low | `config/product-definition.config.json` had zero importers among ES modules. Moved to `docs/product/` with a README explaining why — the content is input to the architecture work, so it was relocated, not deleted. Committed binaries under `universal_filename_policy_deliverables/` are **not** addressed; see Held. |
| F-023 | Medium | `README.md` corrected: 22 → **31**, with the superset relationship stated and the reproduction command given. |
| F-024 | Medium | `STATUS_REPORT.md` re-rated **Low → High**, with all three faults in the original premise named: the count, the unevidenced "pilot-only" separation, and "repository private" as a one-click-reversible control. |

Also fixed, not from the ledger:

- **`ECM_ActivityHub_Portal/index.html`** — CSP and referrer policy added (all 11 entry points
  across all four apps now carry both); `lucide@latest` pinned to `0.454.0`.
- **`newack/{index,ack,email}.html`** — CSP and referrer policy added; all six
  `row.innerHTML` sinks escaped through a new `ackEsc()`.
- **Smoke suite determinism** — third-party requests are now refused during ActivityHub
  tests. The portal's CDN script hangs on a restricted network, so `networkidle` never
  settled: five tests failed on a 60-second timeout that said nothing about the code. Runtime
  for that suite went from ~5 minutes of timeouts to 3.8 seconds, and the block doubles as a
  real assertion — the app must render without its CDN, which is what a restricted government
  network will drop.

### Held — cannot be closed from this repository

| ID | Why |
|---|---|
| F-003 | **Rotation of all 31 signatures is a Power Automate operation.** No in-repo change revokes a signature. Baselined with an expiry of 2026-09-30 so it cannot age quietly. |
| F-004 | Untracking `ECM_DOCS_DEV.zip` destroys 17 MB of reference material that exists nowhere else in the tree. That is the owner's call, not a remediation to apply unilaterally — and it must follow rotation, not precede it, since deleting the archive revokes nothing. |
| F-022 (part) | Moving `universal_filename_policy_deliverables/` (3 PDF/DOCX) out of source control is the same kind of data-retention decision. |
| OQ-1, 6, 7, 13 | Open questions requiring facts about the deployed environment — whether the endpoints are production, what the flows do — that no file in this repository answers. |

### Not remediated by design

The five RBAC divergences (F-018) are **recorded, not granted**. Whether an `executive` should
hold `ROUTE_MANAGE`, or a `userAdmin` should be able to invoke `DYNAMIC_ACTIONS`, is an
authorization decision. All five fail closed, so the server is the stricter side in every case
and there is no exposure; the cost is a UX defect where a permitted screen refuses on submit.
Granting permissions to make a test green would be the wrong direction.

---

## Verification

Every assertion added in this sweep was mutation-tested: the original defect was reintroduced
and the new test confirmed to fail, then reverted and confirmed to pass.

| Mutation | Result |
|---|---|
| `canOpen()` restored to `return true` | `canOpen() enforces ROUTE_ROLES` fails |
| `lucide@0.454.0` → `@latest` | `third-party scripts are pinned` fails |
| Signature restored to `newack/config.js` | 2 newack tests fail |
| `stripAssertedIdentity()` restored to 2 levels | 5 proxy assertions fail |
| A new role granted `/dispatch` | `no NEW route/action divergence` fails |
| A phantom entry added to the divergence list | `known-divergence list has not gone stale` fails |
| `document-portal/js/track.js` removed | `check-imports` fails (it previously could not see this) |
| Baseline expiry set to the past | ratchet exits 1 |
| Baseline expiry removed | ratchet exits 1 |
