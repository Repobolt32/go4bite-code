# Current work

Last updated: 2026-12-18 (verified via `git log -1`, `git status`, `gh pr list`, `gh issue list`).
Read this first; update it at the end of each batch instead of re-deriving state from `git log` / `gh issue list`.

## Live state

- Branch `fix/154-terminal-earnings` (branched from `main` at `26ba8a5`) with local fix for Spec `#154` / Ticket `#155` committed; `origin/main` pushed to `16c09e9` (`main` has local unpushed docs/CI commits).
- Working tree: pre-existing uncommitted changes in `AGENTS.md`, `GEMINI.md`, `src/app/actions/trackActions.ts` (stray `to d` at line 144 breaking `tsc` and 10 `trackActions` unit suites), and untracked `gsizes.html` / `gtest.html`.
- Stale worktrees: `git worktree prune` still pending; `.worktrees/review-gaps` has uncommitted changes and must not be removed.
- Open PRs:

| PR | Title | Branch | Author |
|---|---|---|---|
| #143 | perf(owner): consolidate orders dashboard snapshot reads (#135) | `feat/135-dashboard-snapshot` | — |
| #142 | perf(admin): parallelize independent admin page queries after auth (#136) | `perf/136-parallelize-admin-page-queries` | — |
| #141 | Page load: lazy-load inactive settings tab forms (#137) | `feat/137-lazy-load-settings-tabs` | — |
| #140 | Page load: add sampled web-vitals diagnostic sink | `feat/138-web-vitals-diagnostic-sink` | app/claude |
| #129 | ci(agent): switch Claude Agent to Muse Ember 1.1 Free | `ci/agent-muse-model` | Repobolt32 |
| #128 | fix(refunds): never mark refunded before provider confirms (#109) | `fix/109-refund-provider-confirm` | Repobolt32 |
| #125 | test(settlement): assert settled balance parity after owner/rider merge | `fix/parity-after-merge` | Repobolt32 |
| #89 | fix(e2e): exact-text locator for delivery-route alert in sweep 1.4 (#82) | `fix/82-failure-path-sweep-14-exact-locator` | app/claude |
| #74 | chore(agents): configure Antigravity Remote Agents setup | `chore/remote-agent-setup` | Repobolt32 |

## Ticket frontier

- **Rider Terminal earnings (spec #154):** `#155` implemented and verified locally on `fix/154-terminal-earnings` (unit + hosted-DB integration + static gates + eslint); `#156` (`ready-for-human` live deploy & verification) remains.
- **Page load:** spec #132 (`bug`, `spec`, `ready-for-agent`); tickets #133–#139 are `ready-for-agent`:
  #133 measurement harness → #134 admin layout reads → #135 owner dashboard reads → #136 parallel admin queries → #137 lazy settings forms → #138 web-vitals sink (PR #140) → #139 verification report.
- **Rider APK nav latency (spec #146):** `ready-for-agent` frontier #147 History abortable read; #150 dashboard 10 s poll blocked by #147; #149 Earnings initial read blocked by #147; #151 Earnings poll blocked by #149; #148 device isolation is `ready-for-human` manual (no blockers). All five are sub-issues of #146 with native blocking edges.
- **Pickup OTP / manual dispatch action-queue latency (spec #157):** tickets #158 (owner order refresh off the Server Action queue, no blockers) → #159 (owner advisories + pickup-code/rider-info panels off the queue, blocked by #158); #160 (rider pickup confirm unblocked by a held dashboard refresh, blocked by #150). All `bug`, `ready-for-agent`, sub-issues of #157 with native blocking edges.
- **Other `ready-for-agent` leaves:** #110 rider new-order bell lag, #109 refunds (PR #128), #113 owner ratings panel, #82 E2E locator (PR #89), #79–#81 credit-note slices under spec #56.
- **Owner report date-range selector (spec #126):** tickets #152 (range-capable action + range-framed default view, no blockers) → #153 (calendar picker + URL state, blocked by #152); both `ready-for-agent`, sub-issues of #126 with native blocking edge.
- **`ready-for-agent` specs:** #146 rider APK in-app nav latency (S1–S4; S4 device isolation is manual), #56 Section 34 GST credit note, #5 rider speed & customer-tracker reliability (S1–S5).
- **`ready-for-human`:** #131 unit-test audit, #78 credit-note print decision, #4 and #3 E2E residuals, #83–#87 E2E residuals.
- **Factory-retro leftovers (open):** #94, #130.

## Next step

1. Preflight (2026-12-18) done locally for VM/persistent-machine run:
   - Tree committed (agent config, CI env fix, docs); push of 3 commits still fails with connection reset.
   - Local baseline green: `verify:static`, `lint`, `typecheck`, unit 397 files / 3622 tests, integration 11 files / 51 tests, Playwright smoke 16/16 (4.1m).
   - GitHub Actions blocked by account billing ("recent account payments have failed or your spending limit needs to be increased") — 2s job failures on PR #142/#143 are from this, not the repo. Main integration job was also fixed by adding `SUPABASE_DB_URL` to its env (`a1a29f9`).
2. Then choose VM/persistent run scope and merge policy; page-load PRs #141–#143 are open and need triage/review. Sources:
   - `docs/handoffs/2026-12-17-issue-5-page-load-handoff.md`
   - `docs/research/2026-12-17-issues-5-6-page-load-bell-latency.md`
   - `docs/plans/2026-12-16-integration-regression-ports-TEST-PLAN.md` (pending integration/regression ports)

## Notes

- **Review item 8 reproduced (2026-12-17, pickup OTP ~20 s / owner dispatch 35+ s):** reproduced on phone + desktop live app. Pickup verify 55.5 s in one run, 0.72 s in the next; owner manual dispatch 22.3 s in one run, 1.9 s in the next. Server actions fast (450–479 ms verify, 264–386 ms dispatch; Google route store only 168–185 ms). Cause is the same intermittent Chromium/WebView network-stack `sendStart` stall (19.4 s desktop, ~54 s phone) multiplied by Next 16.4.6 client action-queue serialization (one in-flight poll blocks the next action). Evidence: `docs/plans/2026-12-17-pickup-otp-dispatch-latency-TEST-PLAN.md`. No fix applied. Spec published as #157 (`bug`, `spec`, `ready-for-agent`): move background reads off the Server Action queue onto GET route handlers, load-once pickup code/rider info, poll abort/backoff, E2E held-refresh regression seam. Tickets #158–#160 created as sub-issues of #157.
- **Rider APK nav-latency diagnosis (2026-12-17, issue #5 follow-up):** reproduced in-app on the OnePlus CPH2487. Requests intermittently queue in WebView's network stack for 8–75 s *before being sent* (`sendStart` 14–18 s late in CDP timing); once sent, server answers in ~100–200 ms. PC replay of the same server-action POST: 12/12 in 136–548 ms. Phone ping to router and 8.8.8.8 during a stall: 0% loss, 3–78 ms. Evidence and measurements: `docs/plans/2026-12-17-rider-apk-nav-latency-TEST-PLAN.md` (Results); continuation handoff: `docs/handoffs/2026-12-17-rider-apk-nav-latency-handoff.md`. App-side gaps found: Earnings initial load has no timeout; `withTimeout` doesn't abort the fetch; 10 s/60 s polls keep firing during a stall; History 8 s timeout shows empty "No trips" instead of an error. Fixes proposed, not yet implemented. Spec filed as #146 (`bug`, `spec`, `ready-for-agent`); tickets #147–#151 created as sub-issues of #146 (`#147/#149/#150/#151` `ready-for-agent`, `#148` device isolation `ready-for-human`), no code yet. Note: Next 16.4.6 Server Action calls cannot take an `AbortSignal`, so S1 requires an abortable read path rather than a `Promise.race` timeout; `/api/rider/*` `Access-Control-Allow-Methods` must add `GET` for the read routes.
- CI only in `.github/workflows/`: `ci.yml`, `security.yml`, `build-apk.yml`. No autonomous agent workflows run on issues or PRs.
- Agent-config pass: `docs/plans/2026-12-17-agent-config-discipline-PLAN.md`.
