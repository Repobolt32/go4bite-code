# Testing Foundation — Final Decisions & Conclusion

Date: 2026-12-15
Scope: How we decide, write, and run tests for this repo.

Sources checked:
- Playwright best practices — https://playwright.dev/docs/best-practices
- Playwright authentication — https://playwright.dev/docs/auth
- Next.js Vitest guide — https://nextjs.org/docs/app/guides/testing/vitest
- Supabase testing overview — https://supabase.com/docs/guides/local-development/testing/overview
- Supabase RLS testing with pgTAP — https://supabase.com/docs/guides/database/postgres/testing-row-level-security
- Testing Trophy — https://kentcdodds.com/blog/the-testing-trophy-and-testing-classifications

## Decision summary

1. Test at the **lowest layer that can prove the behavior**. Do not push business rules into browser tests.
2. **Static checks + integration are the core of confidence** for this app (Next.js App Router, Server Actions, Supabase Postgres/RLS, Razorpay). Unit tests cover pure logic; E2E covers only critical user journeys.
3. **Few E2E tests, strong ones**: wiring, login/session, redirects, permissions, money path. Never mock our own Server Actions or DB in E2E.
4. **Every bug fix gets one regression test** that was red before the fix and green after, at the lowest layer that reproduces it.
5. Tests must be isolated, deterministic, readable, and able to fail. A test that cannot fail proves nothing.
6. Retries cover infrastructure wobble only. Repeated flakes get a ticket/quarantine, never silent normalization.

## Test layers — what goes where

| Layer | Tool | What we test here | Gate |
|---|---|---|---|
| 0. Static | TypeScript, ESLint, static verification scripts | Types, lint, template/branding/security gates | Every PR |
| 1. Unit | Vitest (fast, no DB/network) | Pure rules: pricing/fees, cancellation/refund math, settlement/penalty math, order-status transition tables, validation, hooks/components. Fake timers for time windows. Mock only framework boundaries (`next/navigation`, `next/cache`, `next/headers`) and external providers. Do not mock the DB for money/state rules | Every PR |
| 2. Integration | Vitest against a **dedicated hosted test Supabase project** | Real Server Actions + real DB: create/accept/cancel/refund order, legal/illegal status transitions, idempotency (double tap, duplicate webhook), settlement parity, RLS allow/deny by role/user, migrations and constraints | Nightly + on demand (and targeted runs while developing) |
| 3. E2E | Playwright | Only critical journeys: customer online order, cancel/refund, owner accept/dispatch, rider deliver/settlement/return | Smoke on every PR; full suite nightly / on demand |
| Add-on: Accessibility | axe-core via Playwright + manual checklist | Key screens only. Automated scanners catch only part of WCAG; keyboard, labels, heading order, and contrast still need manual checks | When UI changes |
| Add-on: Security | Integration/webhook tests | Webhook HMAC on raw body, forged payload rejected, replay rejected, tampered client price re-priced, wrong actor cannot cancel/deliver | When touching money/auth/webhooks |

## How to write each kind of test

### Unit (Vitest)
- One behavior per test; descriptive name ("refund at stage 2 retains delivery fee").
- Arrange → Act → Assert. No network, no real DB, no arbitrary sleeps.
- Use fake timers/injected clock for cancel windows, release windows, and expiry rules.
- Mock external modules only; assert the returned values and any DB payload arguments that matter.

### Integration (Vitest + hosted test DB)
- Call the real Server Action or route handler; assert the **persisted DB state**, not just `{ success: true }`.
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

### Regression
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

- **Per PR / pre-merge:** lint, typecheck, static gates, unit, smoke E2E.
- **Nightly / pre-deploy:** integration suite against hosted test DB, full E2E, real Razorpay test-mode capture path (where configured).
- **Local development:** targeted unit/integration tests while coding; single E2E spec with `--workers=1` when debugging.

## Diagnostics and flake policy

- On failure: trace, screenshot, and error context; read the trace/diff before guessing.
- Retries only for infrastructure/network variance. A test that flakes twice becomes a ticket with an owner and is fixed or quarantined — never ignored.
- Periodically verify critical tests can fail (sabotage/mutation check on money/auth/state rules).

## Project-specific decisions and trade-offs

- **Supabase RLS:** official Supabase DB testing uses pgTAP via `supabase test db`, which expects a local Supabase stack (Docker). Our no-Docker rule makes that awkward today. **Decision:** cover RLS and DB rules with role-based Node integration tests against the dedicated hosted test Supabase project now; revisit pgTAP if Supabase branching/CI database is adopted later.
- **Razorpay:** PR gate never drives the live provider UI. Webhooks are tested with signed raw-body fixtures and replay cases; provider-confirmed refunds assert the `processed`-only rule.
- **Capacitor rider app:** Playwright covers the web rider surface. Native shell behavior (GPS/background/permissions) stays on a short manual/device checklist; browser tests do not prove native behavior.
- **Next.js async Server Components:** Vitest does not support async Server Components directly; test their data functions at unit/integration level and their rendered behavior via E2E.
- **E2E environment:** CI smoke/full should run against a production build (`next build && next start`), keeping `next dev` for local only, so dev overlays do not create false failures.

## Workflow per change

1. Write down the risk: what breaks if this is wrong? (money, auth, order state, data loss, display)
2. Pick the lowest layer that proves it.
3. Write the test first when practical (fail → implement → pass → refactor).
4. For new features cover: happy path, main failure path, relevant edge cases, permissions, and money/state persisted correctly.
5. For bug fixes: add the regression test at the lowest layer.
6. Add an E2E test only if the change affects a critical actor journey; otherwise rely on lower layers + existing smoke.
7. Update the smoke list only when the critical money path changes.
