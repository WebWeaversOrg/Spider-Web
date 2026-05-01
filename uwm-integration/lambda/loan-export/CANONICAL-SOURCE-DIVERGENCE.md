# loan-export — Canonical Source Divergence Notes

Mirrored from deployed AWS Lambda `loan-export` (us-east-2, account 941277530917)
on **2026-05-01 ~01:30 UTC** during the SF-AWS-UWM MVP sprint. The deployed source
had multiple structural bugs that this mirror **patches in place** to make the
lambda functional. Patches diverge from any canonical source repo.

## Original packaging bug
The deployed `index.js` used `require('../../shared/utils')`, `../../shared/errors`,
`../../shared/response` — relative paths assuming a parent `src/shared/` directory
in the canonical source repo (e.g., `src/functions/loan-export/index.js` expecting
to find `src/shared/...`). The deployment zip contained ONLY `index.js` (no `shared/`),
so every invocation crashed with `Runtime.ImportModuleError: Cannot find module
'../../shared/utils'`. The lambda had been silently broken since at least Apr 21.

## What this mirror does (vs canonical source)

### 1. Bundles `shared/` files locally + rewrites import paths
- Copied `utils.js`, `errors.js`, `response.js` from `loan-import/shared/` (which
  had been mirrored properly during the same sprint and ships its `shared/` inline)
- Rewrote all `require('../../shared/X')` → `require('./shared/X')` via sed

### 2. Inlines missing helpers (`DEFAULT_ALLOWED_*`, `createError`, `normalizeAction`, `jsonResponse`)
The deployed `index.js` references these symbols but they're NEITHER defined locally
NOR exported from `shared/utils.js`/`shared/errors.js`. Likely lived in a different
shared module (`shared/cors.js`? `shared/handler-helpers.js`?) in the canonical
source. Defined here as locals after the `require` block:

- `DEFAULT_ALLOWED_ORIGIN`, `DEFAULT_ALLOWED_HEADERS`, `DEFAULT_ALLOWED_METHODS`
  - CORS defaults — referenced by `getConfig()` line ~177 of original index.js
- `normalizeAction(action)`
  - Maps action aliases: `loan-export`→`export`, `selftest`→`selftest`, etc.
- `jsonResponse(statusCode, body)`
  - Builds API Gateway response with the local CORS constants
- `createError(statusCode, message, code, details)`
  - Factory wrapping `UwmError` from `shared/errors.js`. (The original `require('./shared/errors')`
    line 49 was REMOVED and replaced with a local definition — `shared/errors.js` doesn't
    actually export `createError` as a function, only the error classes.)

### 3. Test result post-patch
- `aws lambda invoke --payload '{"action":"selftest"}'` → outer 200, all 6 selftests pass
- Locked at v? prod-stable (see `aws lambda list-aliases --function-name loan-export`)

## To restore canonical-source parity
1. Find the original repo (likely `~/Desktop/Agents Downloads/work/lambdas/` or a GitHub
   repo Bobby owns) — check for a `src/functions/loan-export/index.js` + `src/shared/utils.js`
2. Verify `shared/utils.js` exports `DEFAULT_ALLOWED_ORIGIN`, `DEFAULT_ALLOWED_HEADERS`,
   `DEFAULT_ALLOWED_METHODS`, `normalizeAction`, `jsonResponse` — if not, add them
3. Verify `shared/errors.js` exports `createError` factory (or fix loan-export to construct
   `new UwmError(...)` directly)
4. Either: (a) bundle the canonical `shared/` into the deployment zip with the right
   relative paths, OR (b) keep the inline pattern this mirror uses but mark it as
   intentional in canonical source

## Lambda is NOT called from SF
Per `grep -rln 'loan-export\|loanExport\|GetExportedLoan' sf-prod/force-app/main/default/classes/`
no Apex caller exists. The lambda exists but is dormant from the SF UI perspective.
The `loan-export-download` lambda (which IS used) reads pre-stored ULAD XMLs from S3
populated by `loan-export-webhook` — it does NOT call `loan-export`. So this divergence
is currently invisible to the MVP UI flow. Fix at canonical-source-rebuild time.
