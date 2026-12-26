# Handoff — Spec #185 Owner Orders redesign (committed 25e6921, pushed 2026-12-25)

## Where this lives

- Worktree: `E:\desktop\go4bite\go4bite-code\.claude\worktrees\spec-c` (do not `cd` out or touch sibling worktrees; shared stash is off-limits).
- Branch: `feat/185-owner-orders-redesign` (based on `dc239ef`), pushed to `origin/feat/185-owner-orders-redesign`; commit `25e6921`.
- All #185 work is committed and pushed except the pre-existing unrelated `GLOSSARY.md` modification, left uncommitted as instructed. No PR, issue comments, or closures were created.
- Dev server is stopped; port 3000 free. `npm ci` was run at the start of the session.
- Status: implementation + all 7 independent-review fixes complete; lint/typecheck/static/full unit/build and affected integration + E2E specs pass (see Verification below). Remaining action is user-approved PR/issue closures.

## What is implemented (#195–#203)

Reference designs (committed in `25e6921`):
- `docs/design/references/owner-cancelled-cards.jpg`
- `docs/design/references/owner-orders-dashboard.jpg`

Main changes:
- **Owner dashboard board** (`src/components/owner/OwnerDashboardClient.tsx`, `OrderCard.tsx`, `src/app/globals.css`): Current Orders (confirmed/preparing/ready) and Dispatched Orders (out_for_delivery), maroon cancelled band `#8E1F3D`, reference-style header bands/rider strips/pickup code, 15s snapshot poll, hidden-tab pause, visibility refresh, pending-order preservation, 50-newest active cap.
- **Cancelled section** (`CancelledOrderCard.tsx`, `CancelledOrdersSection.tsx`, `CancelledOrdersRead`): handoff cards Case 1 default/penalty-expanded (pending return) and Case 2 read-only, `ReturnOtpPanel.tsx`, `ReturnControl.tsx` (penalty panel collapses other accordions per #199), `RiderPanel.tsx`; server-side search via `cancelled_q` (300ms debounce, abort stale request, 15/page, clear restores unresolved); fingerprint-driven refetch of unresolved cancelled/returns.
- **All Orders log** (`CompletedOrdersTable.tsx`, `src/lib/completedOrdersRead.ts`): lazy only when tab opened/search/range/load-more, delivered + settled cancelled, `created_at desc, id desc`, 15/page, default last 7 IST days, read-only, no polling.
- **Owner cancel** (`src/app/actions/ownerOrderCancelActions.ts`): full refund of `total_amount`, no fees retained, COD no refund, `cancelled_by='owner'`, stage clamped 0→1, guarded update, close pickup code, dissolve batch, `executeRefund` for captured online; paid online with no `razorpay_payment_id` sets `requires_refund`, succeeds with warning, stays unresolved.
- **Rapido Drop Page** (`src/lib/jwtSecrets.ts`, `src/lib/rapidoDropToken.ts`, `src/app/actions/rapidoDropActions.ts`, `src/app/drop/[token]/page.tsx`, `src/components/RapidoDropActions.tsx`, `src/proxy.ts`): JWT role `rapido-drop`, 10 min TTL, `/drop/<token>`, noindex/no-store/no-referrer; `RapidoDispatch.tsx` has a single Rapido control that books or reopens the panel, with inline Unbook; panel mints QR on open.
- **Reads/routes/pages**: `src/lib/ownerOrdersRead.ts`, `src/lib/ownerDashboardRead.ts`, `src/lib/cancelledOrdersRead.ts`, `src/lib/completedOrdersRead.ts`, `src/app/api/admin/orders/route.ts`, `src/app/admin/orders/page.tsx`.

Tests added/updated (committed in `25e6921`):
- Unit: `OwnerDashboardRedesign.test.tsx` (11 incl. authoritative poll + stale load-more races), `CancelledOrderCard.test.tsx`, `CancelledOrdersSection.test.tsx`, `OrderCardCancel.test.tsx`, `ReturnOtpPanel.test.tsx` (incl. expired-rotation retry), `RapidoDropActions.test.tsx`, `rapidoDropActions.test.ts`, `rapidoDropPage.test.tsx`, `rapidoDropToken.test.ts`, `jwtSecrets.test.ts`, `ownerOrdersRead.test.ts`, `ownerOrderCancelActions.test.ts` (incl. late-capture races), `ownerOrderCancelSettlement.test.ts`, `ReturnControl.test.tsx` (custom penalty validation), plus updates to existing owner/order tests.
- Integration: `src/tests/integration/orders/owner-orders-reads.test.ts` (7 incl. mixed unresolved/delivered pagination), `owner-cancel.test.ts`.
- E2E: new `src/tests/e2e/owner-orders-redesign.spec.ts`; updated `cancelled-orders-shell.spec.ts`, `completed-orders-view.spec.ts`, `rider-return-settlement.spec.ts`.
- Regression test updated: `src/tests/unit/bug-051-061-062-regression.test.ts` now targets `CancelledOrderCard.tsx` (date formatter/stable item key moved there).

## Verification already done

Detailed evidence: `docs/plans/2026-12-24-owner-orders-redesign-TEST-PLAN.md`.

- Integration `owner-orders-reads`: 6/6 passed (active cap with 52 non-confirmed active fixtures, unresolved membership, cancelled search pagination, All Orders membership/range/pagination, fingerprint, API no-store/no scoping leak).
- New E2E `owner-orders-redesign.spec.ts`: 1/1 passed (24.2s) with 5 fixture orders + rider. Combined updated E2E specs initially 4/5, failure was wrong URL regex in `completed-orders-view.spec.ts` (`/admin/orders?q=...&view=all`); fixed regex to `/[?&]view=all/`, rerun passed.
- Cleanup verified 0 remaining rows for prefixes `E2E-ORS-%`, `E2E-COMP-%`, `IT-READ-%`, `VIS-%`.
- Visual evidence at `docs/verification/owner-orders-redesign/01-active-dashboard.png` … `07-cancelled-section.png` (PNGs ignored by `.gitignore`; exist on disk), **re-captured 2026-12-25 after final CSS restore + review fixes** (prefix `VIS-ORS-my2ir65l7064`, console errors none, cleanup 0). Capture script outside repo at `C:\Users\iamku\AppData\Local\Temp\owner185-visual\visual-verify.mjs`.
- After fixing `verify:spec` unit failures: 8 affected unit files / 52 tests pass; `npm run lint`, `npm run typecheck`, `npm run verify:static` (19 gates) pass.
- **Final verification (2026-12-25, after review fixes):** `lint`, `typecheck`, `verify:static` (19 gates) passed; full unit suite **438 files / 4,189 tests passed**; `next build` passed. A combined `npm run verify:spec` was interrupted during its unit stage by the background-process low-memory reaper after lint/typecheck/static had passed, so the full `npm run test` and `npm run build` were completed separately and passed. Integration `owner-orders-reads.test.ts` passed **7/7** (incl. new mixed unresolved-cancelled + delivered pagination test); `owner-cancel.test.ts` passed **5/5** in the combined rerun. Affected Playwright specs passed **6/6** in 1.5m after fixes; dev server stopped; fixture cleanup re-query returned 0 leftovers.

## Independent review findings — all fixed 2026-12-25

Review of money/auth/order-state/shared interfaces completed 2026-12-25; all 7 findings were then fixed with regression tests:

1. **Important — active cards go stale.** `OwnerDashboardClient.tsx:386-403,442,486,494-526`, `ownerOrderColumns.ts:71-95`, `ownerOrdersRead.ts:40-46`. Incremental poll uses `since`; rows that leave active set (delivered/cancelled) are omitted by server, `mergeOwnerOrders` keeps old row, and full reconcile only happens when unresolved-cancelled fingerprint changes (never for delivered/settled cancelled). Fix direction: reconcile active set authoritatively every tick (list capped at 50 so full active read is cheap), e.g. drop `since` use for active snapshot and remove non-returned IDs from state (don't gate active reconcile on cancelled fingerprint); or snapshot returns active IDs. Add RTL/unit regression where poll drops an order after transition.
2. **Important — All Orders pagination offsets raw rows.** `completedOrdersRead.ts:160-218,243`, client dedupe `OwnerDashboardClient.tsx:1052-1061`. Query returns delivered + all cancelled, unresolved dropped in JS, but `offset` advances by raw chunk length → duplicate pages / `nextPage` stuck/infinite load-more when unresolved cancelled precede delivered. Fix: paginate over filtered membership (push settled predicate into SQL or keep matched-row scan cursor across pages); add integration test mixing unresolved cancelled + settled rows.
3. **Important — owner cancel capture race.** `ownerOrderCancelActions.ts:140-145,155-157,191-204,217-228`. If order was pending/no-payment-id at SELECT but Razorpay capture sets paid/payment id before guarded UPDATE, `refundAmount=0`; update omits `payment_status`; post-update row is paid but no `requires_refund` and no `executeRefund`, so cancelled paid with refund 0 gets classified settled. Fix: derive refund/capture state from post-update row (or guard/re-read), set `cancellation_refund_amount` + `requires_refund` in guarded follow-up and call `executeRefund`; add unit test pending/no-payment-id → updated paid.
4. **Important — ReturnOtpPanel stalls at 0s.** `ReturnOtpPanel.tsx:56-95`, `returnOtpActions.ts:37-59`. At `now >= expiresMs` refresh runs once; if server returns same `otp`/`expiresAt` (server clock behind PC — note hosted DB clock skew ~30s) or rotation fails, state is unchanged, `refreshedForRef` resets null, effect deps `[hasExpiry, secsLeft, expiresMs]` don't change → frozen expired code at 0s. Fix: schedule retry when returned `expiresAt` is unchanged or `<= Date.now()`, or apply server clock offset; add RTL test.
5. **Nit — snapshot scans all cancelled history + unused pending returns.** `cancelledOrdersRead.ts:271-300`, `ownerDashboardRead.ts:130-149`, `OwnerDashboardClient.tsx:454-463,558-561`. Every 15s snapshot calls `readCancelledOrders()` without query scanning cancelled chunks + returns/riders; client sends `includePendingReturns: true` but never consumes `pendingReturnIds`. Fix: narrow DB-side fingerprint query or stop including pending returns from client; check snapshot unit tests mocking `includeReturns`/`pendingReturnIds` before changing shape.
6. **Nit — load-more response can append into changed search/range.** `OwnerDashboardClient.tsx:975-1017,1024-1068`. In-flight load-more isn't cancelled/keyed when search text or range changes; old page can append into new state and overwrite pagination. Fix: snapshot request key + drop mismatched response or abort controller on search/range change; add RTL test.
7. **Nit — empty custom penalty silently submits ₹1.** `ReturnControl.tsx:22-26,95-96,205-218`. `clampPenalty('')` → `Math.max(1, 0) = 1`; custom mode empty/0 submits ₹1 with no validation. Fix: custom mode requires non-empty integer in `[1, cap]` with inline error; add test.

Review verified no defect in: Rapido drop signing/scope/TTL/proxy headers/page; E2E teardown cascades; active-only cap + `cancelled_q`/`q` separation; owner cancel auth/stage/refund guards/pickup close/batch dissolve/rider payout.

Fix summary: (1) active snapshot poll is authoritative without `since`/cursor merge and drops orders leaving the active set; (2) All Orders paginates over filtered settled membership; (3) owner cancel re-reads capture state post-update and sets refund amount/`requires_refund`/executes refund; (4) `ReturnOtpPanel` retries when the returned `expiresAt` is already expired; (5) snapshot computes fingerprint from narrow `readCancelledFingerprintState()` and client sends `includePendingReturns: false`; (6) cancelled and All Orders load-more requests abort/drop on search/range changes; (7) custom penalty requires a non-empty integer in `[1, cap]` with inline error. Regression tests: `OwnerDashboardRedesign.test.tsx` (11), `OwnerDashboardMerge.test.tsx`, `ownerOrderCancelActions.test.ts`, `ReturnOtpPanel.test.tsx`, `ReturnControl.test.tsx`, `completedOrdersRead.test.ts`, `ownerDashboardSnapshot.test.ts`, `owner-orders-reads.test.ts` (mixed pagination) plus updated legacy `bug-057-065-gates.test.ts`.

## Next steps

0. **Next session — UI reference alignment (NOT STARTED):** follow `docs/plans/2026-12-25-owner-orders-ui-reference-alignment.md` (locked card/layout/timer/cancelled-card decisions from user's reference review + uncommitted Dispatch wording change). Do not re-derive the plan from this handoff.
1. **Committed and pushed** as `25e6921` on `origin/feat/185-owner-orders-redesign` (pre-existing `GLOSSARY.md` change excluded and left uncommitted). No further code changes known outstanding besides item 0.
2. Only if asked: open PR for `feat/185-owner-orders-redesign` and close #195–#203 / #185. Do not open PR/comment on issues without explicit user request.
3. If re-running the complete gate as one command, run foreground on a machine with sufficient free memory (or `npm run test` + `npm run build` separately, as done here).

## Important repo context / gotchas

- CLAUDE.md verification tiers: per-ticket `typecheck` + `test:changed`; spec gate `verify:spec`; Playwright for customer-facing UI/runtime flows; independent review for money/auth/order-state.
- Repo rule: never delete/move any file/dir without explicit user confirmation. `.planning/` read-only. `supabase/migrations/` destructive changes need confirmation. `src/lib/razorpay.ts` + auth changes need approval (note `jwtSecrets.ts`/`rapidoDropToken.ts`/`proxy.ts` were already modified this session as part of Rapido Drop; confirm before further auth-path edits).
- E2E runs against shared hosted Supabase from `.env`; serial; must scope/clean up fixtures. Hosted DB clock ~30s behind PC (matters for ReturnOtpPanel timing/Poll).
- Template-drift gate scans `src`, `electron`, `config` for forbidden literals incl. `'919876543210'`; test phone literals now use `'9000000001'` / `'919000000001'`.
- Pre-existing unrelated change in worktree: `GLOSSARY.md` was already modified (`Customer delivery charge` row); do not revert/blame #185.
- Untracked new docs/images: `docs/design/references/*.jpg` (requested to store), `docs/plans/2026-12-24-owner-orders-redesign-TEST-PLAN.md`; `docs/verification/owner-orders-redesign/*.png` are ignored by git. Temp files outside repo can remain.
