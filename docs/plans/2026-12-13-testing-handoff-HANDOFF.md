# Handoff — testing rebuild + rider cancelled-trip history

Date: 2026-12-13 · Branch: `fix/e2e-determinism-migration-ledger` · HEAD: `999daeb` (+ uncommitted tree)
Full review/plan: `review-e2e-tests.md` (read §5–§9 before continuing).

## Mission

1. Prove a normal online order works end-to-end (customer → owner → rider → settlement).
2. Make the PR smoke gate cover that path.
3. Keep integration/E2E suites green.
4. Make rider History agree with Earnings/settlement.

**Settled decisions (do not reopen):**
- **A — keep the current cancelled-order pay rule.** Rider keeps the distance-based earning for stages 2/3 (assigned) plus the return leg in stage 3. No change to `computeSettlementBreakdown`.
- **History shows paid cancelled trips** in the rider app, next to delivered trips.

## Verified this session

| Check | Result |
|---|---|
| Integration suite (`npx vitest run --config vitest.integration.config.ts`) | 42 files passed / 1 skipped; 184 tests passed / 2 skipped; 127 s |
| Auth ACL repair (`20261213000000_revoke_anon_auth_tables.sql`) | applied to hosted DB; `relacl` only postgres + service_role; 21/21 auth tests |
| Smoke gate (`npx playwright test --config playwright.smoke.config.ts`) | 8 tests, 1.3 min warm, green |
| History red test → fix | `riderHistoryCancelled.test.ts` failed before, then `riderActions.test.ts` + new test = 2 files / 133 tests passed |
| CI secrets | `gh secret list`: Razorpay key id/secret, webhook secret, `NEXT_PUBLIC_RAZORPAY_KEY_ID`, `NEXT_PUBLIC_LICENSE_URL`, `CENTRAL_SUPABASE_SERVICE_ROLE_KEY` present (smoke job wiring not yet dispatched) |

Lint + typecheck were clean **before** the final edit to `riderActions.server.ts`; rerun them (tier 1).

## Status after second session (2026-12-13)

Steps 1–5 of the original ordered list are **done and verified**; only step 6 remains.

- **History UI (invariant #1) — done.** Both `HistoryOrder` interfaces carry `order_status`/`updated_at` (and nullable `customer_name`/`delivery_address` to match `RiderHistoryRow`). The card uses `delivered_at ?? updated_at` and renders a "Cancelled" pill. Header, count and empty-state copy say "trips". `HistoryView.test.tsx` gained a cancelled-row render test (badge, `20m ago` from `updated_at`, no "Unknown").
- **Invariant #3 (rule A) — done.** `settlementCancelled.test.ts` cases G/H assert numerically: stage 2 → ₹48, stage 3 → ₹48 leg + ₹48 return leg = ₹96.
- **Verification — green.** Tier 1 lint + typecheck + touched vitest (3 files / 17 tests); `npm run build`; smoke gate 8/8 in 2.0 min.
- **Docs — updated.** `review-e2e-tests.md` §5, §8, §9 now record the decisions and evidence.

### Remaining (needs explicit user go-ahead)

6. Commit, push, CI dispatch of smoke on the branch, full E2E nightly, prune audit (§10), standard-practice deviations (§14).

## Environment / repo gotchas

- **Never fake a paid online order with a signed webhook in PR smoke.** `handlePaymentCaptured` calls `verifyProviderCapture` (HUNT-012) and rejects synthetic captures. Smoke seeds the captured state; real Razorpay capture stays nightly. Documented in `review-e2e-tests.md` §6/§14.
- Branch is **12 commits behind `origin/main`**; re-check `git log --oneline HEAD..origin/main` before any rebase/merge. Two migrations (`20261209000000`, `20261209000002`) were restored from `origin/main` and are **staged** — they will ride along in the next commit.
- On shared DB: run only one E2E suite at a time (`e2e-serial-global`, workers=1). Smoke and full E2E share the same DB.
- DB clock is ~20.5 s behind this PC; use DB time for release-window/cutoff math.
- Supabase CLI 3.6.0: `db push` in agent mode needs `--yes`; `db query` needs `--read-only` unless mutating. No Docker, no local DB.
- Smoke config `playwright.smoke.config.ts` starts only :3000; base config still starts :3000/:3001/:3002.
- CI `smoke`/`full-e2e` have a preflight that fails on missing secrets — don't remove it.

## Do not

- Delete or `test.skip` tests to get green.
- Destructively repair the migration ledger (`migration repair`); the drift was solved by restoring files from `origin/main`.
- Change `computeCancellationRefund` / cancellation stages (decision A).
- Touch `.planning/` (read-only), `src/lib/razorpay.ts`, or auth without explicit approval.
- Commit or push unless the user asks. No secrets in commits.

## Session discipline

This work was stopped deliberately after one session. Resume in a fresh session from step 1 above; do not redo the integration/smoke runs just to confirm the table — they were verified this session on this tree.
