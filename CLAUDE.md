# go4bite — Agent Rules

Restaurant ordering template (clone-per-restaurant): customer menu/checkout, admin dashboard, rider delivery tracking.

**Current work:** read `docs/agents/current-work.md` first — it holds the live branch, open PRs, ticket frontier, and next step. Update it at the end of each batch instead of re-deriving state from `git log` / `gh issue list`.

## Project Map

- `src/app/actions/` — Server Actions: mutations, auth, business logic (**source of truth**)
- `src/app/` — App Router: pages, API routes, webhooks
- `src/components/` — React UI (admin, checkout, tracking)
- `src/lib/` — Infra glue (supabase, razorpay, distance, pricing)
- `src/types/` — Shared/generated types
- `supabase/migrations/` — DB schema (**canonical data model**)
- `src/middleware.ts` — Auth guard; `src/hooks/useCart.ts` — Cart state machine
- `src/lib/supabase.ts`, `src/lib/supabaseAdmin.ts` — Supabase clients
- `src/app/api/webhooks/razorpay/route.ts` — Razorpay webhook
- `.claude/skills/` — Canonical agent skills (committed project scope)
- `.planning/` — Reference only (do not edit)

## Commands

| Command | Purpose |
|---------|---------|
| `npm run dev` | Dev server |
| `npm run build` | Prod build |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript (`tsc --noEmit`; ~20s) |
| `npm run test` | Vitest unit (~2,650 tests / ~5.5 min) |
| `npm run test:changed` | Vitest unit for changed files only (fast per-ticket loop) |
| `npm run test:integration` | DB integration (test Supabase; nightly) |
| `npm run test:e2e:smoke` | Smoke E2E (`@smoke`; 8 specs / 16 tests, ~3 min dev) |
| `npx playwright test` | Full E2E (same 16 tests today; dev local, CI prod build) |
| `npm run verify:static` | Template/safety static gates |
| `npm run verify:spec` | Spec completion baseline (lint + typecheck + static + unit + build) |
| `npm run verify:predeploy` | Lint + typecheck + static + unit + build + full E2E |

## How to Work

- Smallest correct change. No new abstraction/file/dependency unless needed.
- Read file first; follow its patterns.
- Don't ask what an obvious fix answers. Ask only when wrong guess = real waste.
- Reproduce or test before claiming a bug; never report one from source reading alone.
- After grilling, before editing code for any multi-file/schema/UI/feature task, propose `/to-spec` then `/to-tickets`. Do not jump from a design discussion or "proceed" into implementation until the user explicitly approves the ticket breakdown or explicitly waives tickets.
- External writes — creating/commenting on/closing GitHub issues, opening PRs, pushing — only when the user explicitly asks. Research findings stay in `docs/research/`; never file them as issues on your own.

## Manual / device testing protocol

A test-only action is still an action. Before any UI poking, adb interaction, or live-DB write:

1. Write the plan to `docs/plans/<YYYY-MM-DD>-<slug>-TEST-PLAN.md`. It must contain: canonical source, fixture (exact IDs), expected numeric values, pass/fail per step, write risk, cleanup.


## Code Style

- TS strict — no `any`
- Concise, direct, no over-engineering
- Self-documenting; minimal comments
- Follow patterns in file being edited
- Server Actions return `{ success, data?, error? }`

## Safety Rules

- `.planning/` read-only
- `supabase/migrations/` — no destructive change without confirmation
- `src/lib/razorpay.ts` + auth — approval required
- No "fixed" claim without verification
- Never delete/move any file/dir without explicit user confirmation
- New billable external API call: first grep for existing call to same endpoint (+ recent commits) — reuse, widen field mask, or cache. Unavoidable? justify why reuse impossible.

## Template Rules (clone-per-restaurant; multi-tenant later)

- No restaurant-specific values in code/migrations/tests. Names, coords, URLs, package IDs, storage keys → `NEXT_PUBLIC_RESTO_*` env or `docs/clone-config.sql`.
- Migrations restaurant-neutral. Never bake coords/names/seeds — applied migrations can't be edited per clone. Per-clone data → `docs/clone-config.sql` only.
- Keep multi-tenant doors open. Don't drop `restaurant_id`-style keys; don't assume "exactly one restaurant ever" in schema/code.
- `TEMPLATE-DRIFT` tests = gates. Need hardcoded brand string? Design wrong — make env-driven.

## Verification (MANDATORY — tiered)

Proof, not claims. Run smallest tier that proves the change.

- Docs/config only: `npm run verify:static` (+ `npm run lint` when lint config or code is touched).
- Logic / per-ticket loop: `npm run typecheck` + `npm run test:changed` (or targeted unit test file(s)).
- Money / auth / refund / order-state: unit + integration where applicable; mock-only calls are not proof.
- Pre-deploy: `npm run verify:predeploy`.

**Spec completion gate (`/implement-spec` — run once at spec finish, never per ticket):**

1. **Always (once per spec):** `npm run verify:spec` (`lint` + `typecheck` + `verify:static` + `npm run test` + `build`).
2. **Conditional — run only what the spec's `## Testing Decisions` requires:**
   - Touches SQL, RLS, money, auth, or order-state → `npx vitest run --config vitest.integration.config.ts <spec-file-or-dir>` (leave full `npm run test:integration` for nightly CI or release batch).
   - Touches live App Router navigation/runtime, request-queue, auth redirects, cross-role journeys, or customer-facing UI flows → `npx playwright test <spec-file>`.
3. **Review:** run an independent review subagent on money, tenancy, auth, concurrency, or shared-interface specs (skip for simple copy/wiring).
4. **Batch / release gate:** when CI is unavailable or before deploying a multi-spec batch, run `npm run test:e2e:smoke` + `npm run test:integration` (or `npm run verify:predeploy`) once for the batch — never per spec.

## Fact Discipline (hard rule)

Any checkable claim — versions, CLIs, APIs, repos, prices, benchmarks, doc contents — verify with tool (`gh`, `--version`, file read, Tavily, WebFetch) BEFORE stating. Tag `[verified: <source/command>]`. Unverified → write `[unverified]`; never state as fact. Long sessions, compressed context, "I remember" = highest risk. GitHub/local → `gh`/file reads; open web → Tavily CLI (`tvly search "<query>" --max-results N --json`) or WebFetch — the built-in `WebSearch` tool is non-functional in this environment. Tool contradicts prior claim → correct explicitly next message.

## CI Gates

`.github/workflows/ci.yml` = enforcement:

- `quality` every PR/push — `npm ci`, lint, `verify:static`, unit, build (placeholder env). Required check in branch protection.
- `smoke` PR when `vars.E2E_ENABLED=true`; `full-e2e` on `workflow_dispatch` only. Both run against the project configured by the repo secrets (this clone's Supabase), so specs must create and clean up only their own rows.
- `integration` nightly when `vars.INTEGRATION_ENABLED=true` — fail if suite silently skipped (DB unconfigured).

`.github/workflows/` ships CI only (`ci.yml`, `security.yml`, `build-apk.yml`); no autonomous agent workflows run on issues or PRs.

Green local ≠ gate unless CI enforces. Never merge with red `quality`/`smoke`.

## Test Integrity

- Test behavior, not source text. No `readFileSync`+regex on components/migrations; durable invariants → `scripts/check-static-gates.mjs` or ESLint.
- No test-of-test assertions; no meta-tests breaking on normal product changes.
- No bare `test.skip` in unit tests. DB-gated skips explicit + fail CI when DB expected; irreversible integration rows documented.
- Mock-only (`toHaveBeenCalled`) insufficient for money/auth/refund/order-state; assert outputs + DB payloads.
- Deterministic: fake timers; no arbitrary `waitForTimeout` in E2E; web-first assertions/`expect.poll`.
- Pyramid: many fast unit/RTL tests, fewer integration tests, few E2E. Push regression tests down to the lowest tier that catches the failure; reserve E2E for runtime flows `jsdom`/Node cannot test.

## Anti-Patterns

- Don't trust client input — validate server-side
- No `any`
- Don't skip error handling
- Don't batch unrelated changes
- No source-string/meta tests; no asserting on another test file
- No E2E as sole coverage for business logic

## Verified gotchas

- **Database pooling:** do not initialize a standard DB pool; serverless limits cause timeouts. Import the Supabase adapters from `src/lib/supabase.ts`.
- **Razorpay webhooks:** verify the HMAC against the raw request body, never a JSON-parsed string.
- **Styling:** Tailwind v4. Design tokens live in `src/app/globals.css` via `@theme`; `tailwind.config.js` is not the token source.
- **Verification:** `npm run lint` is ESLint only; type errors are caught by `npm run typecheck` (or `npm run build`).
- **Owner order list cap:** `/admin/orders` and the 15 s `getOrdersForOwner` poll return only the 50 newest rows. E2E specs must scope themselves with `?q=<fixture-prefix>` or the seeded order falls out of the window/poll cursor under suite load.
- **Fee config cache:** `getCachedDeliveryFeeConfig` is `unstable_cache` (tags `settings`,`delivery-fee`, stale-while-revalidate, on-disk in dev). After seeding `app_settings`, call `/api/e2e/rate-limit-reset` (it purges those tags with `{ expire: 0 }`) or the next render serves the old fee.
- **Owner release-window test timing:** a confirmed order is hidden until `created_at + CANCEL_FREE_WINDOW_SECONDS` (app clock) and the bell surfaces it on its next 15 s poll, so its toast can land ~50 s after creation; allow 60 s in E2E.
- **Rider broadcast modal:** any unassigned preparing/ready order pops a full-screen overlay that intercepts clicks on the rider page. Specs should dismiss it via `broadcast-reject-btn` (rejection rows only; order untouched).

## Agent skills

### Issue tracker

Issues are tracked as GitHub issues in Repobolt32/go4bite, driven by the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles map to same-named labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.

### Disabled skills

Do not load or invoke these external skills in this repository (also `off` in `.claude/settings.json`): `agent-reach`, `brandkit`, `btw`, `find-skills`, `openmotion` / `openmotion-*`, `video-edit`, `video-shotcraft`, `video-talkcraft`, `video-understand`.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
