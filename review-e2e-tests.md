# Testing Foundation — Core Principles & After `/implement` Checklist

Date: 2026-12-16
Scope: How we decide, write, and run tests for this repo.

## Core principles (plain words)

1. **Three test layers: unit, integration, E2E.** Put each test at the lowest layer that can prove the behavior.
2. **Unit** = pure logic. **Integration** = real actions + real test DB (money, order state, auth, RLS, webhooks). **E2E** = only the few critical user journeys. Few E2E tests.
3. **Never mock our own Server Actions or DB** in integration/E2E. Mock only outside services we don't control (e.g. Razorpay checkout widget, time).
4. **Every bug fix gets one regression test** that was red before the fix and green after.
5. Tests are independent: own unique data, cleanup, pass in any order. Tests must be able to fail.
6. Retries cover infrastructure wobble only. A test that flakes twice gets a ticket/quarantine — never ignored.
7. **Rules, helpers, and gates are stored once** (this doc, skills, test helpers, CI). Each issue only adds the test(s) for its own behavior.

## Three layers — what goes where

| Layer | Tool | What we test | When it runs |
|---|---|---|---|
| **Unit** | Vitest (fast, no DB/network) | Pure rules: pricing/fees, cancellation/refund math, settlement/penalty math, order-status rules, validation, hooks/components. Fake timers for time windows. Mock only framework boundaries (`next/navigation`, `next/cache`, `next/headers`) and external services | Every PR |
| **Integration** | Vitest against the hosted Supabase project configured in `.env` | Real Server Actions + real DB: create/accept/cancel/refund order, legal/illegal status transitions, idempotency (double tap, duplicate webhook), settlement parity, RLS allow/deny by role/user, migrations and constraints | Targeted run before merge when DB/order/money/auth changed; full suite nightly + on demand |
| **E2E** | Playwright | Only critical journeys: customer online order, cancel/refund, owner accept/dispatch, rider deliver/settlement/return | Smoke E2E when the PR touches a critical flow; full suite nightly / on demand |

Static checks (types, lint, static verification scripts) run on every PR before tests.

Security is checked in integration tests when touching money/auth/webhooks: webhook HMAC on raw body, forged payload rejected, replay rejected, tampered client price re-priced, wrong actor cannot cancel/deliver. Use OWASP ASVS/WSTG as the checklist standard.

## How to write each kind of test

### Unit (Vitest)
- One behavior per test; descriptive name ("refund at stage 2 retains delivery fee").
- Arrange → Act → Assert. No network, no real DB, no arbitrary sleeps.
- Expected values come from an independent source (known literal, worked example, spec) — not recomputed the way the code computes them.
- Use fake timers/injected clock for cancel windows, release windows, and expiry rules.
- Mock external modules only; assert returned values and any DB payload arguments that matter.

### Integration (Vitest + hosted test DB)
- Call the real Server Action or route handler; verify behavior through the public read path first, and assert the **persisted DB state** for money/state/constraints (not just `{ success: true }`).
- RLS: exercise the same read/write as `anon`, user A, user B; assert both allowed and denied operations (denied read → 0 rows; denied write → error per policy).
- Webhooks: store a real-shaped signed fixture (raw body + headers). Test:
  - valid signature → state changes;
  - invalid signature → rejected (400), no state change;
  - same event ID replayed → one effect (idempotent);
  - provider failure → stays pending/retriable, no false "refunded".
- No live Razorpay calls in the PR gate; use test-mode/fixtures.

### E2E (Playwright)
- Drive the real UI, real server, real test DB.
- Do not mock Server Actions or DB. Stub third-party UI/services only where the real provider cannot run in CI (e.g. Razorpay checkout widget).
- Prefer user-facing locators (`getByRole`, `getByLabel`, visible text); `data-testid` allowed when role/text is ambiguous or unstable.
- Use web-first auto-retrying assertions (`toBeVisible`, `toHaveText`, etc.) and Playwright auto-waiting. **No `waitForTimeout`.**
- Authenticate once with a setup project + `storageState`; but when tests mutate server-side state, use separate accounts/fixtures instead of one shared login.
- Verify the pattern: **action → immediate user feedback → resulting state change**.
- Keep specs independent; each test creates its own uniquely prefixed data and cleans up in `finally` (or uses a disposable fixture).

### Bug fix / regression
- Reproduce the bug in a failing test first (red), at the lowest viable layer.
- Fix the code; the same test goes green and stays in the suite.
- One bug = one focused regression test. No per-combination explosions.

## What we do not do

- No business logic tested only through the browser.
- No source-text/regex tests or "test of a test".
- No bare `test.skip`; DB-gated skips must fail CI when the DB is expected.
- No relying on mocks for money/auth/DB truth.
- No heavy Page Object layer; use small shared helpers for repeated flows.
- No live third-party payment UI in the PR smoke gate.
- No coverage-percentage chasing; protect invariants and money/trust rules.

## Test data and isolation

- Each test owns its data: unique run/test prefix, created via helper/factory, cleaned up after.
- Mutating global rows must be avoided; if unavoidable, run that spec isolated/serial and restore in `finally`.
- Tests must pass in any order.
- Fixtures must use env-driven restaurant/brand values (`NEXT_PUBLIC_RESTO_*`), never hardcoded restaurant-specific data (clone/template rule).

## Running tests — gates

- **Per PR / pre-merge:** lint, typecheck, static gates, unit, build; targeted integration if DB/order/money/auth changed; smoke E2E if a critical flow changed.
- **Nightly / pre-deploy:** full integration suite against hosted test DB, full E2E, real Razorpay test-mode capture path.
- **Local development:** targeted unit/integration tests while coding; single E2E spec with `--workers=1` when debugging.

## Diagnostics and flake policy

- On failure: trace, screenshot, and error context; read the trace/diff before guessing.
- Retries only for infrastructure/network variance. A test that flakes twice becomes a ticket with an owner and is fixed or quarantined — never ignored.

## Project-specific decisions and trade-offs

- **Supabase RLS:** official Supabase DB testing uses pgTAP via `supabase test db`, which expects a local Supabase stack (Docker). Our no-Docker rule makes that awkward today. **Decision:** cover RLS and DB rules with role-based Node integration tests against the hosted Supabase project configured in `.env` now; revisit pgTAP if Supabase branching/CI database is adopted later.
- **Razorpay:** PR gate never drives the live provider UI. Webhooks are tested with signed raw-body fixtures and replay cases; provider-confirmed refunds assert the `processed`-only rule.
- **Capacitor rider app:** Playwright covers the web rider surface. Native shell behavior (GPS/background/permissions) stays on a short manual/device checklist; browser tests do not prove native behavior.
- **Next.js async Server Components:** Vitest does not support async Server Components directly; test their data functions at unit/integration level and their rendered behavior via E2E.

## After `/implement` finishes

`/implement` writes the tests through its `tdd` step, runs typecheck and touched tests often, runs the full test suite once at the end, runs `/code-review`, and commits. There is no separate test-writing phase after it — verify that those steps happened and the gates are green:

1. Read the code-review result and check the diff — did every feature/bug issue actually get a test? A bug fix with no regression test = not done.
2. Confirm CI on the PR is green: lint + typecheck + unit + build (+ smoke E2E if it touches a critical flow). If CI isn't wired for this branch, run the local gate:
   `npm run lint && npm run typecheck && npm run verify:static && npm run test && npm run build`
3. If the issue touched DB/order state/money/auth: make sure the integration test exists and passed (run it before merge; nightly runs the full suite).
4. If it touched a critical user journey (checkout, cancel/refund, owner accept, rider deliver): smoke E2E must pass.
5. Merge only when required checks are green. Red = fix, don't merge.

## Rebuild status

- **E2E — DONE (2026-12-16):** `playwright.config.ts` + 8 specs / 16 `@smoke` tests under `src/tests/e2e/` cover the critical journeys: owner/rider real login (`owner-rider-smoke.spec.ts`), cancellation/refund stages 0, 2 and late COD stage 1 through the tracker (`cancel-refund.spec.ts`), full COD checkout → owner accept/food ready → pickup code → rider delivery code → earnings (`cod-delivery-journey.spec.ts`), owner release window, unassigned manual dispatch closure and rider-held delivery override (`owner-release-dispatch.spec.ts`), online Razorpay checkout creation + forged-callback rejection + captured online owner→rider delivery (`online-payment.spec.ts`; only the provider widget is stubbed), stage-3 cancel → owner return code → rider handback OTP + weekly settlement (`rider-return-settlement.spec.ts`), batch combine → two-stop dispatch → grouped rider delivery + cancel-stop dissolution (`batch-dispatch.spec.ts`), and lost-response checkout retry with rapid double-click idempotency (`checkout-idempotency.spec.ts`). Integration-only depth (webhook HMAC/replay, RLS, concurrency, provider capture/refunds) is intentionally not duplicated in E2E. One config: CI (and local `E2E_WEB_SERVER=prod`) runs a production build (`npm run build && npm run start`); local defaults to `next dev`. Tests use real logins or role-scoped tokens minted with the `src/lib/auth.ts` contract, create unique rows, and tear them down in fixture teardown (orders, batches, settlements, riders). `E2E_MODE`/`E2E_ALLOWED` stay off, so no admin auth bypass is used. Verified on dev (16/16) and prod build (16/16); lint/typecheck/verify:static clean.
- Rebuild the **integration** suite against the hosted Supabase project configured in `.env`: DB/order/money/auth/RLS/webhook fixtures; targeted runs before merge, full suite nightly.
- Revisit **unit** tests: keep pure logic; fix/remove tests that mock DB/money truth or restate the implementation.
- Add the remaining **shared test helpers** once: webhook signer fixture, fake clock (E2E helpers exist in `src/tests/e2e/support/`).
- Remove or rewrite tests that conflict with this doc (business logic tested only via browser, per-combination explosions, source-text tests).

## Sources checked

- Playwright best practices — https://playwright.dev/docs/best-practices
- Playwright authentication — https://playwright.dev/docs/auth
- Next.js Vitest guide — https://nextjs.org/docs/app/guides/testing/vitest
- Supabase testing overview — https://supabase.com/docs/guides/local-development/testing/overview
- Supabase RLS testing with pgTAP — https://supabase.com/docs/guides/database/postgres/testing-row-level-security
- Testing Trophy — https://kentcdodds.com/blog/the-testing-trophy-and-testing-classifications
- Matt Pocock TDD skill — https://www.aihero.dev/skills-tdd and https://www.aihero.dev/skill-test-driven-development-claude-code
- Google Testing Blog (test pyramid / E2E) — https://testing.googleblog.com/2015/04/just-say-no-to-more-end-to-end-tests.html
- OWASP ASVS — https://owasp.org/www-project-application-security-verification-standard/
