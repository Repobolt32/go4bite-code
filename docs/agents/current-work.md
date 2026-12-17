# Current work

Last updated: 2026-12-17 (verified via `git log -1`, `git status`, `gh pr list`, `gh issue list`).
Read this first; update it at the end of each batch instead of re-deriving state from `git log` / `gh issue list`.

## Live state

- Branch `main` at `16c09e9` (Merge branch `fix/e2e-determinism-migration-ledger`, 2026-12-16).
- Working tree: uncommitted docs/plan/review edits, new page-load handoff + research, and this agent-config change (staged, not committed).
- Open PRs:

| PR | Title | Branch | Author |
|---|---|---|---|
| #140 | Page load: add sampled web-vitals diagnostic sink | `feat/138-web-vitals-diagnostic-sink` | app/claude |
| #129 | ci(agent): switch Claude Agent to Muse Ember 1.1 Free | `ci/agent-muse-model` | Repobolt32 |
| #128 | fix(refunds): never mark refunded before provider confirms (#109) | `fix/109-refund-provider-confirm` | Repobolt32 |
| #125 | test(settlement): assert settled balance parity after owner/rider merge | `fix/parity-after-merge` | Repobolt32 |
| #89 | fix(e2e): exact-text locator for delivery-route alert in sweep 1.4 (#82) | `fix/82-failure-path-sweep-14-exact-locator` | app/claude |
| #74 | chore(agents): configure Antigravity Remote Agents setup | `chore/remote-agent-setup` | Repobolt32 |

## Ticket frontier

- **Page load:** spec #132 (`bug`, `spec`, `ready-for-agent`); tickets #133–#139 are `ready-for-agent`:
  #133 measurement harness → #134 admin layout reads → #135 owner dashboard reads → #136 parallel admin queries → #137 lazy settings forms → #138 web-vitals sink (PR #140) → #139 verification report.
- **Other `ready-for-agent` leaves:** #110 rider new-order bell lag, #109 refunds (PR #128), #113 owner ratings panel, #82 E2E locator (PR #89), #79–#81 credit-note slices under spec #56.
- **`ready-for-agent` specs:** #126 owner report date-range selector, #56 Section 34 GST credit note, #5 rider speed & customer-tracker reliability (S1–S5).
- **`ready-for-human`:** #131 unit-test audit, #78 credit-note print decision, #4 and #3 E2E residuals, #83–#87 E2E residuals.
- **Factory-retro leftovers (open):** #94, #130.

## Next step

1. Review, commit, and push this agent-config discipline change; the `.github/workflows/` deletions only take effect on GitHub after push.
2. Page-load workstream: triage PR #140 and start at #133 (measurement harness). Sources:
   - `docs/handoffs/2026-12-17-issue-5-page-load-handoff.md`
   - `docs/research/2026-12-17-issues-5-6-page-load-bell-latency.md`
   - `docs/plans/2026-12-16-integration-regression-ports-TEST-PLAN.md` (pending integration/regression ports)

## Notes

- CI only in `.github/workflows/`: `ci.yml`, `security.yml`, `build-apk.yml`. No autonomous agent workflows run on issues or PRs.
- Agent-config pass: `docs/plans/2026-12-17-agent-config-discipline-PLAN.md`.
