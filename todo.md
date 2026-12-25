# Session handoff — 2026-12-13 (triage + CI pipeline)

> **Latest handoff (2026-12-25, Spec #185 implemented + review fixes verified):** `docs/handoffs/2026-12-25-spec-185-owner-orders-redesign-handoff.md` — state, verification, fixed review findings, and next steps (awaiting user-approved commit/push).

**Updated 2026-12-14 — owner decisions (canonical status in `review-testing.md`):**

| Item | Status |
|---|---|
| 1, 2 | DONE — merged (#107, #108, #120, #121) |
| 3 | OPEN — #109 (PR #128 blocked by CI) |
| 4 | ANSWERED — no change |
| 5 | OPEN — needs measurement; no ticket |
| 6 | LEFT AS-IS — #111 merged, #110 left open untouched |
| 7 | CLOSED — current rule is fine; #112 deleted |
| 8 | CLOSED — left as-is; #127 deleted |
| 9 | OPEN — #113 narrowed to average only |
| 10 | CLOSED — left as-is; removed from tracker |

## Skipped triage items (no ticket created, per owner)

These were reported in `review-testing.md` but deliberately left out of the CI
issue set. Details are here so the next session can pick them up.

### Item 5 — Slow loading — OPEN (needs measurement; no ticket; was old issue #98, deleted)
- Report: “I can see you are taking extremely high time to load. Too much time to load.”
- Verified: inconclusive. Backend was fast from this machine (42 ms ping, 128 ms for a 50-row owner-orders query). No page-level trace was captured.
- Known contributing path: the Google Routes call that blocks pickup OTP and dispatch (see item 8); admin layout polls every 15 s without a hidden-tab check.
- Still needed: which surface (customer menu / admin / rider), production vs `npm run dev`, a DevTools Performance trace or HAR, and whether it reproduces on hard refresh vs client navigation.
- Proposed state: bug / needs-info.

### Item 8 — Rider OTP 20 s / dispatch 35 s — CLOSED 2026-12-14 (left as-is; #127 deleted)
- Report: “typing the OTP, it is 20 seconds just to verify. While order dispatch 35+ sec.”
- Verified: confirmed. Pickup-code verification and owner dispatch both `await ensureOrderRoutePolyline(...)` (Google Routes, 8 s timeout) per dispatched order before returning. A two-stop batch can add up to 16 s to a tap that already committed the order state.
- Fix direction: return success as soon as the state transition commits; fetch/store the polyline off the response path (fire-and-forget or background job), keep the tracking fallback, log/retry failures. Do not await it in the action.
- Tests: prove the action returns before the route helper resolves; tracking still renders the polyline on success.
- Proposed state: bug / ready-for-agent.

### Item 10 — Rider location stuck ~1 minute — CLOSED 2026-12-14 (left as-is; removed from tracker; no ticket)
- Report: “While the rider is moving, the location I saw was stuck … after first update … stuck at the same location … now it updated maybe a minute later. I’m using a simulation app.”
- Verified: confirmed. DB location history shows fixes mostly 60–130 s apart with brief 8–20 s bursts. Causes:
  - Native foreground service: 25 m movement filter + 60 s distance-ungated heartbeat, so slow movement produces nothing until the heartbeat.
  - Web fallback: uploads only when ≥10 s AND moved ≥25 m.
  - Server speed guard: rejects impossible jumps without advancing the stored timestamp, so the next accepted fix can be delayed. It also compares an app-clock interval with a DB-clock timestamp.
- Fix direction: time-bound the moving cadence (~10 s) independent of the distance filter; align the web gate; use one clock source in the speed guard and define what happens to the timestamp on rejection; regression test for slow movement + teleport.
- Note: E2E rider-GPS reset (BUG-064) is a separate defect (#84).
- Proposed state: bug / ready-for-agent.

### Item 4 — `#01` / `#02` customer numbering (ANSWERED 2026-12-14; no ticket; not a bug)
- `friendly_id` is assigned by trigger as `PREFIX-NNNN`, a global serial that resets per IST day from `order_daily_counters`. It is the day’s running order number, not the customer’s order count. Two different customers on the same day get `#01` and `#02`.
- If the owner wants per-customer order counts, that is a new enhancement, not a fix to the ID.

## Research pass (2026-12-13)

`docs/research/2026-12-13-owner-report-item-solutions.md` — per-item options,
sources, and verification steps; read-only (no code/config/DB change).

Corrections to carry into the issues:

- **Item 3 / #109:** the provider-confirmed refund machinery is correct in the
  main path. `executeRefund` and the `refund.*` handlers only close on a
  `processed` receipt, and the manual action delegates to `initiateRefund` for
  online payments. The real gaps are: (a) the live endpoint is probably not
  subscribed to `refund.created/processed/failed` (ledger shows only
  `payment.captured`); (b) `updateRefundStatus` never writes `refunded_amount`
  for COD/manual refunds — the likely NULL-row cause; (c) recovery is daily
  only (`0 0 * * *`), and Razorpay normal refunds take 5–7 working days, so
  “processing” is partly expected. P0 = subscribe the webhook; P1 = money-field
  fix (needs approval); P2 = hourly recovery / read-only “check with provider”.
  Verify the manual path’s stale-status write before changing it.
- **Item 6a / #110:** 0 native push subscriptions; `notifyRidersOfOrder` is
  fire-and-forget and serverless may cut it off (Next `after()`); Capacitor
  data-only pushes do not reach the app when killed.
- **Item 5:** prior perf work is merged; 14/24 pages remain `force-dynamic`;
  `staleTimes` is experimental — measure before caching changes.
- **Item 8:** confirmed, small fix (same as above).
- **Item 9 / #113:** both rating reads page up to 100k rows; Uber uses a
  90-day weighted average from completed orders (first-party). **Owner decision
  2026-12-14:** show the average only — no comments, detail view, trend, or
  distribution.
- **Item 7 / #112:** delay-only, max 2, no distance threshold; no first-party
  numeric threshold found. **CLOSED — current rule is fine; #112 deleted.**

## Research pass 2 (2026-12-13)

`docs/research/2026-12-13-remaining-issues-solutions.md` — primary-source
solutions for #109, #110, #113; read-only. Corrections:

- **#109:** `updateRefundStatus` is the only path that never writes
  `refunded_amount`; its select omits `cancellation_refund_amount`. Add an
  explicit amount for COD/manual refunds, keep online refunds provider-truth.
  Vercel Hobby cron is once/day, so the daily recovery is expected; hourly
  needs Pro `[unverified plan]`. `after` is stable in next@16.4.6.
- **#110:** the native payload is already notification + data (my earlier
  “data-only” note was wrong and is corrected on the issue). Real gaps:
  native registration is skipped unless `NEXT_PUBLIC_NATIVE_PUSH_ENABLED` is
  `true`, and the triggers are `void` (use `after()`).
- **#113:** use SQL RPCs instead of the 100k-row JS scan; add
  `(menu_item_id, created_at desc)`. **Superseded by owner decision 2026-12-14:**
  average only — no trend, distribution, raw comments, or detail view.
  (Original note: `security definer` RPCs were corrected to `security invoker`
  on the issue.)

## Current CI state (2026-12-13)

- Issues created: #107 (item 1), #108 (item 2), #109 (item 3),
  #110 (item 6a), #111 (item 6b), #112 (item 7), #113 (item 9).
  **2026-12-14:** #112 and #127 deleted; #113 narrowed to average only;
  #110 left open untouched; item 10 has no ticket.
- Merged: PR #119 → closes #111 (owner ghost bell); PR #115 → closes #108
  (cancelled earnings); PR #117 → closes #107 (rider return card). Required
  checks and smoke were green on all three. Issues #107, #108, #111 closed.
- Pipeline fixes: PR #124 merged. `agent-review.yml` now allows the Claude bot
  actor; `claude.yml` links `.claude/skills`, allows `Skill/Task/Agent`, and
  invokes `Skill(implement)`; PR comments are excluded from `issue_comment`;
  parent issues are skipped. The temporary worktree
  `E:/desktop/go4bite/g4b-pipeline-fix` still exists (branch
  `fix/agent-pipeline-skills` is checked out there); remove it only with owner
  confirmation.
- Closed as stale/duplicate: PRs #105, #106, #114, #116, #118.
- **Open status (2026-12-14):** #109 open (PR #128 blocked, money path),
  #110 open (left as-is per owner), #113 open (narrowed). #107, #108, #111,
  #120, #121 are all closed/merged.

## Pipeline fixes still to land (user asked for these first)

Worktree already created:
`E:/desktop/go4bite/g4b-pipeline-fix`
branch `fix/agent-pipeline-skills` (off `origin/main`, HEAD `d95c05f`).

Planned edits (not yet made):
1. `.github/workflows/agent-review.yml`: add `allowed_bots: "claude"` to the
   `Run Claude reviewer` step’s `with:`. Current failure: “Workflow initiated
   by non-human actor: claude (type: Bot)”.
2. `.github/workflows/claude.yml`:
   - Add `allowed_bots: "claude,github-actions"`.
   - Add `Skill,Task,Agent` to `--allowedTools`.
   - Add a step `node scripts/link-agent-skills.mjs` before the action so
     `.claude/skills/implement` and `tdd` exist in CI (they are untracked
     symlinks locally; the action checks out the default branch).
   - Replace the inline prompt with one that calls `Skill(implement)` with
     `#<issue>`; keep the no-merge / no-main / no-deps / migration limits.
   - Exclude PRs from the `issue_comment` gate
     (`github.event.issue.pull_request == null`).
   - Extend the frontier guard with `sub_issues_summary.total > 0` (parent).
3. Open a PR, wait for `Lint, unit tests, build` + `secret-scan`, merge.
4. Then “make CI active”: the workflow is already triggered by the
   `ready-for-agent` label; re-adding the label on a ticket fires a run. Do
   not re-run #107/#108 while their PRs are open unless intentionally
   regenerating them with the skill.
