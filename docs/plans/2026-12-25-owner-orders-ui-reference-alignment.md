# Owner Orders UI — reference alignment (+ `/loop` runbook)

Status: **READY TO RUN — NOT STARTED** (doc reviewed against both reference images on 2026-12-25; contradictions in the first draft corrected below).
Worktree: `E:\desktop\go4bite\go4bite-code\.claude\worktrees\spec-c` (run every command from here; never `cd` to the main repo)
Branch: `feat/185-owner-orders-redesign` (base `dc239ef`, pushed at `25e6921` / `f168ff4`)

---

## Run this in `/loop` (next session)

Paste the block below as the `/loop` argument. Use `/loop <prompt>` (self-paced — recommended) or
`/loop 10m <prompt>` (fixed interval). All progress lives in **Loop progress** below, so the loop is
resumable after context compaction or a new session.

```text
Read docs/plans/2026-12-25-owner-orders-ui-reference-alignment.md and execute its Loop Protocol to completion. Each iteration: pick the first unchecked item in "Loop progress", implement it, verify it (typecheck/lint/targeted unit + visual capture + reference comparison when UI changed), tick it with evidence, and update the doc. Keep looping; do not stop for compaction or between items. Follow "Reference overrides" as canon — do not chase the reference image where an override is listed. Do not commit or push unless I ask. End the loop (no further wakeups) only when every "Definition of Done" box is checked, or when you are blocked on something only I can do — then report the blocker and what was verified.
```

One-shot fallback (no `/loop`): send the same prompt as a normal message.

**Loop Protocol**

1. Read this doc + `git status` first. Do not re-derive decisions from the images or git history.
2. Run at most one checklist item per iteration, then tick it in **Loop progress** with evidence
   (command output summary / screenshot filename). Never tick an item you did not verify.
3. After any UI/source change: run `npm run typecheck` + `npm run lint` + the targeted unit tests
   for the touched components. Run the visual capture (below) when a visual decision changed.
4. Keep the dev server alive across iterations; reuse it instead of restarting when possible.
5. If a visual snapshot differs from the reference, compare against **Reference overrides** first —
   disallowed diffs get fixed, allowed overrides are left alone.
6. Do not touch unrelated code, tests, or `.planning/`. Never commit/push. Keep the tree clean of
   temp fixture rows (visual script cleans its own rows in `finally`).
7. When all DoD boxes pass, update the state docs listed in DoD and end the loop. If blocked by a
   user-only action (missing env, hosted DB down, permission prompt), stop and report exactly what
   is needed.

**Session setup for unattended looping:** allow edits + command execution for the session (accept
edits / bypass permission prompts), otherwise the loop will stall on approval dialogs. The dev
server runs at `http://localhost:3000`; hosted Supabase comes from `.env` / `.env.e2e` (no Docker).

---

## Goal & canonical sources

Make the owner order cards and dashboard look like the two reference images, except for the
explicit **Reference overrides** below.

- `docs/design/references/owner-orders-dashboard.jpg` — active cards + dashboard chrome
- `docs/design/references/owner-cancelled-cards.jpg` — cancelled card states
- Old visual evidence (recapture during the loop): `docs/verification/owner-orders-redesign/01-active-dashboard.png` … `07-cancelled-section.png`

Reference-state facts verified by cropping the images on 2026-12-25:

- Active row: one 3-column grid under a plain `Current Orders` heading with red PREPARING
  (unassigned), green READY · RIDER ASSIGNED, blue OUT FOR DELIVERY cards side by side.
  - Headers: `BILL: ₹482 (Paid)`; red/green cards have `Prep: 10:33` / `Prep: 04:15`; blue card has
    `Dispatched: 08m`.
  - `Customer & Items` expanded shows `Name • Phone` inline, pin + address, plain item rows, no
    total row, no maps/click-to-view text.
  - Bidirectional details: pickup code box + Rapido button side by side under the rider block.
  - Blue card: light-blue `Rider Status` box (`Rider: Name (phone) • Out for Delivery`).
  - Footer: quiet `Unable to fulfil` at left, outlined `KOT` / `Bill`, orange primary at right.
- Cancelled cards:
  - **Case 1 default (left):** Order details **expanded**, Cancel Source & Reason **expanded**,
    amber Rider Status, Return Code + Confirm food returned row, full-width Confirm with penalty.
  - **Case 1 penalty-expanded (middle):** Order details **collapsed**, Cancel Source & Reason
    **collapsed**, penalty panel open (100% / custom / ₹ input / full-width confirm / centered Cancel).
  - **Case 2 read-only (right):** Order details **expanded**, Cancel Source & Reason **expanded**
    (Source/Reason visible), no controls, `REFUNDED (₹310) • Paid online` (ref says "via UPI" — see overrides).
  - Header is only `#ORD-XXXX • CANCELLED` + status pill (no customer/placed line).

---

## Reference overrides (locked; treat as canon — do NOT "fix" to match the image)

These deliberate decisions supersede the reference images:

| Area | Reference image shows | We build |
|---|---|---|
| Collapsed rider bar | `Rider: Not Assigned (Tap to Assign)` / `Rider Assigned: Amit Kumar (…phone…) Tap to view` | Label only **`Unassigned`** (red bar) or **`Assigned`** (green bar), left icon (AlertTriangle / Bike), right **eye icon + `View`**; whole bar toggles. Name, phone, `Rider earns ₹X`, offline warning live in the expanded neutral panel only. |
| Rapido button | Pale-orange outline, orange text | **Yellow fill (`#FFD400`), black text + black bike icon**, label `Rapido`. Booked state stays yellow with `Booked` + `Unbook`. |
| `View Rider Payouts` link | Shown under heading | **Removed** from the Orders page (Settlements remains in sidebar). |
| Tabs / alerts | Underline tabs `All Orders · Cancelled (1) · Completed` + red cancelled alert banner | Keep pill tabs `Orders · Cancelled · All Orders`; Cancelled is its own tab/view at `?view=cancelled` (user follow-up 2026-12-25) and is not stacked under Current Orders. Do **not** add the reference underline tabs or alert banner. |
| OFD footer | `Unable to fulfil · KOT · Bill` only | Keep existing behavior: no cancel for OFD (no `Unable to fulfil`); `Bill` only when print is available; existing `Override` (when handler + rider) and `Delivered` (disabled when rider assigned; primary when riderless) remain. |
| OFD header chips | None | Keep existing `Rider verified` / `Dispatch` / `Owner override` / `Rapido` chips (restyle visually only). |
| OFD pickup code | `Pickup Code: 7321` shown | **Not shown on OFD** — `readOrderPickupCode` returns `code: null` unless `preparing`/`ready`; do not change the API or behavior. |
| OFD Rapido control (user follow-up 2026-12-25) | Yellow `Rapido` button under the Rider Status box | **Hidden on OFD** — `bookForRapido`/`unbookRapido` accept only staged unassigned orders, so the trigger is a dead end once out for delivery. Keep the header `Rapido` chip when booked; staged and confirmed cards keep their Rapido control. |
| Footer cancel action (user follow-up 2026-12-25) | Quiet grey `Unable to fulfil` text link | **Outlined secondary button with black text** (`h-10 px-4 rounded-lg border border-[#C9CED6] bg-order-surface text-black`), same row as KOT/Bill/primary actions — not a subtle link. |
| Cancelled footer payment status (user follow-up 2026-12-25) | Plain white footer text | `PAYMENT STATUS:` label plus the status value in the **same pale-pink/maroon pill** as the header status pill (`rounded-full bg-[#F6D9DE] text-[#8E1F3D]`). |
| KOT button | On all cards | Keep existing availability: `KOT` on `confirmed` / `preparing`; `Bill` on `ready` / `out_for_delivery`. Both only render when print is available — in browser captures `canPrint()` is false, so print buttons are absent; verify them in Electron only, never fake/hide them. |
| Paid wording | `Paid via UPI` | `formatRefundFooter` / `(Paid)` only — never guess UPI/card: footer says `Paid online`; active header shows `(Paid)` only for online-paid orders. |
| Branding/chrome | "Goodrest" sidebar, mock names | Never copy; restaurant identity comes from `NEXT_PUBLIC_RESTO_*` (template rule). |

Everything else matches the reference images.

---

## Locked decisions — dashboard chrome

- **Merge sections:** one `<section id="current-orders-section">` containing one grid
  `grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5` with all active orders
  (`confirmed`, `preparing`, `ready`, then `out_for_delivery`) under a plain heading
  `Current Orders` (`text-base font-semibold text-slate-900`, no icon, no count, no uppercase).
  Remove `<section id="dispatched-orders-section">` and its heading. Empty state only when there
  are zero active orders. Pass the same OrderCard props (accept/dispatch/recommendation/rapido/
  print/cancel) to every active card.
- **Remove duplicate online toggle:** drop `OnlineToggle` from `OwnerDashboardClient.tsx` along with
  `online`/`toggleLoading`/`handleToggleOnline` state and the `toggleOnlineStatus` import. Keep the
  top-bar toggle in `src/app/admin/layout.tsx` (canonical `app_settings.delivery_enabled`) and change
  its label `Delivery` → `Store` so it reads `STORE` / `ONLINE|OFFLINE`. Leave the `initialOnlineStatus`
  prop accepted (optional, unused) so the page and existing prop-passing tests keep compiling.
- **Remove `View Rider Payouts` link** (and the NOW-unused `href=/admin/settlements` block) from the
  dashboard heading area.
- **Trial banner gating:** render `<PlanUsageBanner usage={usage} snapshotManaged={true} />` on the
  dashboard only when `usage?.daysUntilExpiry !== null` and
  `(usage.daysUntilExpiry <= 3 || usage.licenseState === 'grace')`. Do not change
  `PlanUsageBanner.tsx` itself (plan page keeps it).

---

## Locked decisions — active cards (reference 1)

### Card geometry

- Keep the `.glass-card` class on the root (E2E locators depend on it). Add/complete an
  `.owner-order-card` override **in `globals.css` after `.glass-card`** (unlayered CSS beats Tailwind
  `rounded-*` utilities): `border-radius: 0.75rem`, quiet shadow `0 1px 2px rgb(16 24 40 / .06)`,
  no hover lift. Root also gets a 2px dark-slate border `border-2 border-order-card-border`
  (`#4B5563`, softened from `#000000` after 2px black rendered too bold), white
  `bg-order-surface`, flex column.
- Body padding ~`p-4`, gap ~`gap-3`; inner controls use tighter `rounded-lg` (reference inner radius),
  summary triggers keep their colors (red/green/yellow); all expanded states use the same neutral
  white/light surface, `border-order-panel-border`, dark ink typography as Customer & Items.

### Header band

- Band colors: red `bg-order-band-unassigned` (unassigned active), green `bg-order-band-assigned`
  (rider assigned on preparing/ready), blue `bg-order-band-dispatched` (OFD).
- Order id: `font-mono font-extrabold text-xl tracking-tight text-white`.
- Status pill: pale token bg / dark token text, `rounded-full px-3 py-1 text-[11px] font-bold uppercase`.
- Second row (`text-sm font-semibold text-white`):
  - Left: `BILL: ₹{total}` + ` (Paid)` **only** when `payment_method !== 'cod' && payment_status === 'paid'`.
    Never render `COD` or `Unpaid` on the card. Do not change payment logic.
  - Right: `PrepTimer` for both `preparing` and `ready` whenever `prep_deadline` exists (regardless of
    rider assignment); `PrepTimer` renders plain white bold text + clock icon (no pill background;
    keep urgent pulse). For `out_for_delivery`: `Dispatched: {MM}m` (2-digit minutes) computed from
    `rider_started_at ?? updated_at`, self-ticking every 30 s.
- Keep existing chips row (Rider verified / Dispatch / Owner override / Rapido) when present.

### Customer & Items

- Summary label `Customer & Items` (no `(Click to View)`), user icon, chevron. Collapsed by default.
- Panel: white background, `rounded-lg border border-order-panel-border`; expanded body white (no
  `bg-slate-100` slab), scrollable `max-h-56 overflow-y-auto`, dark high-contrast text.
- Rows: `Name • Phone` inline (phone is a `tel:` link styled dark/semibold, not orange right-aligned);
  pin icon + address; item rows plain (no inner grey box), `qty x name` left / `₹line` right; keep
  `customer_help_message` notice if present.
- **Remove:** `Order total` row, `Open in Maps` link, and the `mapsUrl` variable.

### Rider block + pickup/Rapido row

- **Unassigned bar** (`preparing`/`ready` unassigned, and `confirmed`): full-width button,
  `min-h-14` (~56 px), `rounded-lg bg-order-strip-unassigned text-white`, left AlertTriangle +
  `Unassigned`, right Eye + `View`. Expanded neutral panel keeps the broadcast hint.
- **Assigned bar** (`preparing`/`ready` with rider): same geometry in `bg-order-strip-assigned`,
  left Bike + `Assigned`, right Eye + `View`. No offline chip in the bar. Expanded neutral panel:
  rider name, phone (`tel:` link), `Rider earns ₹{rider_earning}` when > 0, offline warning when
  offline (`Rider offline` / batched: `Rider offline — trip won’t dispatch`).
- **OFD:** light-blue Rider Status box (pale blue bg, blue border, Bike icon left in blue, title
  `Rider Status` bold navy, line `Rider: {name} ({phone}) • Out for Delivery`; if no rider:
  `Not assigned • Out for Delivery`). No pickup code row and **no Rapido control** here (user
  follow-up 2026-12-25); the header keeps its `Rapido` chip when booked.
- **Pickup Code + Rapido row** (directly under the rider bar for `preparing`/`ready`): 2-column grid
  `grid-cols-[minmax(0,1fr)_120px] gap-2 items-stretch`, both cells equal height (~46 px / `min-h-[46px]`).
  - `PickupCodePanel`: single line `Pickup Code: {code}` in white bordered `rounded-lg` box, no helper
    sentence. Renders nothing when no code; keep an empty cell wrapper so Rapido stays in column 2.
  - `RapidoDispatch`: yellow/black control per overrides; button/cell fills the cell height. When its
    Drop Page panel opens it must span the full card width below the row (grid `col-span-full`), neutral
    white panel styling (border slate-200, white bg, dark text). Preserve all Rapido behavior and test
    ids (`rapido-control`, `rapido-tools`, `rapido-panel`, `rapido-mint-error`, `rapido-qr-expired`,
    `rapido-drop-qr`, `rapido-get-address`, `rapido-ineligible-reason`, `rapido-control-error`,
    `rapido-control` booking/unbooking/QR/tracking flows). Label changes: eligible unbooked control
    shows `Rapido` (was `Book Rapido`); booked shows `Booked` + `Unbook`. Update tests/specs to match.
  - Non-grid contexts (`confirmed` tools) keep the same yellow `Rapido` trigger in a right-aligned
    row under the rider block/status box. `out_for_delivery` renders neither control.
- Remove the outer `Rider earns ₹X` pill from OrderCard.
- **OFD overdue:** body overdue box (red) + `Remind rider` WhatsApp link only when
  `elapsedMin >= overdueAfter` (`90` with rider, `60` riderless). Otherwise render nothing in the
  body — elapsed lives in the header.

### Footer

- Footer bar: `px-4 py-3 bg-order-surface border-t border-slate-200 flex flex-wrap items-center gap-2`.
- Left (when `canCancel`): outlined secondary button **`Unable to fulfil`** (`h-10 px-4 rounded-lg
  border border-[#C9CED6] bg-order-surface text-black hover:bg-slate-50 hover:border-slate-400
  text-sm font-semibold btn-press`; updated from quiet grey text on 2026-12-25), same
  `data-testid="owner-cancel-button"` and `aria-expanded`; keep the cancel form below with existing
  test ids (`owner-cancel-form`, `owner-cancel-reason`, `owner-cancel-confirm`,
  `owner-cancel-dismiss`, `owner-cancel-error`).
- Right group (`ml-auto flex items-center gap-2`):
  - Outlined `KOT` / `Bill`: white bg, `rounded-lg border border-[#C9CED6] px-4 h-10 text-sm font-semibold`
    with Printer icon (existing per-status availability rules).
  - Primary orange: `rounded-lg h-10 px-5 bg-order-cta hover:bg-order-cta-hover text-white text-sm
    font-semibold` with icon. Labels keep `Food Is Ready` / `Dispatch` / `Accept Order` / `Override` /
    `Delivered` (`failed`? no — `(Paid)` wording only in header). No `flex-1` stretch; keep
    `bg-order-cta` on enabled primary. Disabled `Delivered` (rider assigned) stays muted
    (`bg-order-surface text-slate-400 border`, `cursor-not-allowed`, `title="Rider completes delivery"`).

---

## Locked decisions — cancelled cards + timer (reference 2)

### Accordion defaults (corrected to match the reference images)

- Case 1 (pending return) **default:** Order details **expanded**, Cancel Source & Reason **expanded**.
- Case 1 **penalty-expanded** (clicking `Confirm with penalty` invokes `onOpenPenalty`): Order details
  **collapsed**, Cancel Source & Reason **collapsed**, penalty panel open.
- Case 2 (settled / read-only): Order details **expanded**, Cancel Source & Reason **expanded**.
- `highlighted` (deep-link arrival): both expanded (existing behavior).
- Update `CancelledOrderCard.test.tsx` expectations accordingly (Case 2 details + source now expanded).

### Card look

- Root: `rounded-xl overflow-hidden border-2` (2px keeps all four sides continuous;
  `#4B5563` dark slate applied 2026-12-25) with
  `border-order-card-border`, white bg; keep
  highlighted classes (`border-[#E61D49]`, `bg-rose-50/30`, `ring-2 ring-[#E61D49]`) and all data attrs.
- Maroon header band (`bg-order-band-cancelled`) with `#ORD-XXXX • CANCELLED` + pill right
  (`RETURN PENDING` / `CANCELLED` pale pink bg, maroon text). **Remove the customer/Placed second
  line** (not in reference).
- Accordion panels: `rounded-lg border border-order-panel-border bg-white`, header row
  `px-3.5 py-3 text-sm font-semibold`, icon + label left, right chevron (Order details also shows
  `₹total`). Darker ink (`text-order-detail`) and stronger borders throughout.
- Order details body: user icon + `Name • phone`; MapPin icon + address (replace bullet dot); item
  rows; border-top divider + right-aligned `Total: ₹X`.
- Cancel Source & Reason: X icon; `Source: ` / `Reason: ` bold labels; neutral fallbacks preserved.
- Case 1:
  - Amber `Rider Status` box (`cancelled-rider-status`): Bike icon left, `Rider Status` bold
    orange-brown, second line `Rider: {name} ({phone}) • Returning items`.
  - Row: `ReturnOtpPanel` box (single-line `Return Code: 4921`, white, bordered, equal height ~46 px)
    + green `Confirm food returned` button (`CheckCircle2` icon, green `#1FAE6B`/hover darker,
    `rounded-lg min-h-[46px] text-sm font-semibold`, flex-1) — `items-stretch` row.
  - Full-width red `Confirm with penalty` (`rounded-lg py-2.5 text-sm font-bold bg-[#D02745]`).
  - Penalty panel: pale rose bg/border, title **`SELECT PENALTY AMOUNT`** bold dark + muted
    `(Order value: ₹{cap})`, radio rows, custom amount input with `₹` prefix (`aria-label="Custom
    penalty amount"`, clamp/blur rules unchanged), reason textarea, full-width confirm (`Confirm with
    100% Penalty (₹X)` etc.), **centered `Cancel`** text button below. Keep all validation/error copy
    tested in `ReturnControl.test.tsx`. Force-close flow unchanged.
- Footer: maroon band, `PAYMENT STATUS:` label + `{formatRefundFooter(order)}` value in the same
  pale-pink/maroon pill as the header (`data-testid="cancelled-refund-status"`, `rounded-full
  bg-[#F6D9DE] text-[#8E1F3D]`; e.g. `REFUND QUEUED (₹220) • Paid online`, `REFUNDED (₹310) • Paid
  online`). Footer wording rules unchanged.

### Return-code timer

- `ReturnOtpPanel.tsx`: **remove the visible countdown element** (`return-otp-countdown` /
  `{secsLeft}s`). Keep the silent refresh logic exactly: server rotates code at expiry; re-fetch via
  `getOrderReturnOtp` when `expiresAt` passes (the `now` tick is still required to detect expiry),
  including retry every 2 s when server returns an already-expired/unchanged `expiresAt` (clock skew),
  and resubscribe on `orderId` change. Update `ReturnOtpPanel.test.tsx` to assert no countdown while
  keeping the rotation + retry tests.

---

## Files expected to change

- `src/app/globals.css` — tokens (`--color-order-rapido-yellow(-hover)`, `--color-order-card-border`,
  `--color-order-panel-border`, `--color-order-detail`) + `.owner-order-card` override after
  `.glass-card`. (Partial version already in tree — see Current uncommitted state.)
- `src/components/owner/OrderCard.tsx` — header billing/prep/OFD elapsed/geometry, Customer & Items,
  RiderPanel/Rapido wiring, remove total/maps/click-to-view/earnings pill, footer + unable-to-fulfil,
  bold border/flatter shape, remove outer earning pill.
- `src/components/owner/RiderPanel.tsx` — Assigned/Unassigned bar, eye+View, neutral expanded panel
  with name/phone/earning/offline warning, OFD blue Rider Status box, pickup + Rapido grid layout
  coordination (`rapidoSlot`, `riderEarning` props).
- `src/components/owner/PickupCodePanel.tsx` — compact single-line box, no helper sentence.
- `src/components/owner/RapidoDispatch.tsx` — yellow/black control + labels, equal-height/grid cell
  mode (panel spans full width), neutral Drop Page panel; preserve behavior/test ids.
- `src/components/owner/PrepTimer.tsx` — plain white header styling for the active card header.
- `src/components/owner/CancelledOrderCard.tsx` — accordion defaults, header line removal, icons,
  stronger borders/contrast, pin icon.
- `src/components/owner/ReturnControl.tsx` — equal-height code/confirm row, check icon, green tone,
  penalty panel layout (title split, ₹ prefix input, full-width confirm, centered Cancel).
- `src/components/owner/ReturnOtpPanel.tsx` — remove visible countdown, keep silent refresh.
- `src/components/owner/OwnerDashboardClient.tsx` — merged grid/heading/order, remove OnlineToggle +
  View Rider Payouts link, trial banner gating, unified OrderCard props.
- `src/app/admin/layout.tsx` — top-bar toggle label `Store` (`STORE ONLINE`).
- `src/components/owner/PlanUsageBanner.tsx` — only if gating is moved there instead of dashboard.
- `src/components/owner/CompletedOrdersTable.tsx` — only if shared wording/labels affected.
- Tests + capture script (below).

Confirmed NOT in scope: `readOrderPickupCode` API/status gate, cancel rules for OFD, Rapido
book/unbook logic, tab chrome, cancelled alert banner, payment/refund logic.

---

## Visual verification loop (do this every visual iteration)

- **Dev server:** use `C:\Users\iamku\AppData\Local\Temp\owner185-visual\start-dev.mjs` (spawns
  `npm run dev` from the worktree with `E2E_MODE=false E2E_ALLOWED=false NEXT_PUBLIC_ENABLE_COD=true
  NEXT_PUBLIC_RESTO_APP_URL=http://localhost:3000 LICENSE_ALLOW_UNCONFIGURED=true`), or `npm run dev`
  with the same env. Verify `curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/admin/orders`
  returns a response before capturing.
- **Capture script:** `C:\Users\iamku\AppData\Local\Temp\owner185-visual\visual-verify.mjs` (present
  2026-12-25; recreate from this spec if gone). It uses `.env`/`.env.e2e` service key, mints the admin
  JWT cookie, seeds a rider + fixtures on the hosted Supabase DB with prefix `VIS-ORS-<suffix>`,
  screenshots at 1920×1080 into `docs/verification/owner-orders-redesign/`, logs console errors, and
  deletes its own orders/riders/returns/OTPs/pickup rows in `finally` (cleanup must report 0 leftovers).
- **Required fixture updates for reference parity:**
  - Active 1 (red): `preparing`, unassigned, `payment_method: 'online'`, `payment_status: 'paid'`,
    `total_amount: 482`, `prep_deadline` ≈ now + 10:33, pickup code `2946`, items 2×Paneer Tikka ₹140,
    1×Garlic Naan ₹60, 1×Dal Makhani ₹140.
  - Active 2 (green): `ready`, rider assigned (Amit Kumar), online+paid, total 320, **`prep_deadline`
    ≈ now + 04:15**, pickup code `1842`, `rider_earning: 32`, items 1×Paneer Tikka ₹280, 1×Dal Makhani ₹40.
  - Active 3 (blue): `out_for_delivery`, rider assigned, online+paid, total 450, `rider_started_at`
    and `pickup_otp_verified_at` ≈ 8 min ago, `manual_dispatch: false`, items 1×Butter Chicken ₹350,
    2×Tandoori Roti ₹25, 1×Jeera Rice ₹50.
  - Case 1: `cancelled`, `cancelled_by: 'customer'`, reason `Customer requested cancellation • Ordered
    wrong items, cancelled immediately`, `cancellation_stage: 3`, `cancellation_refund_amount: 220`,
    online, `payment_status: 'requires_refund'`, rider assigned, pending `order_returns` row, return OTP
    `4921`; items 1×Paneer Tikka ₹140, 1×Butter Naan ₹40, 1×Dal Makhani ₹40.
  - Case 2: same cancelled shape, total 310, **`payment_status: 'refunded'`, `refund_status:
    'refunded'`, `refunded_amount: 310`**, no return row, items 1×Masala Dosa ₹140, 1×Paneer Tikka ₹170.
  - Capture flow: wait for dashboard + pickup codes `2946`/`1842` + `cancelled-order-card` +
    `return-otp-code`; hide `nextjs-portal` and pin header (`header{position:static!important}`);
    expand each card's `summary` (Customer & Items) like the reference; screenshot
    `01-active-dashboard.png`; screenshot `#current-orders-section` as `02-active-current-orders.png`;
    screenshot the OFD card element as `03-active-dispatched-orders.png` (replaces removed
    `#dispatched-orders-section`); `04` case1 default; click `Confirm with penalty` → `05` penalty
    expanded → close via `Cancel`; `06` case 2; `07` `#cancelled-orders-section`.
- **Compare:** open reference crops + fresh screenshots side by side (Read tool renders PNG/JPG).
  Check geometry, palette, typography, borders, spacing, footer, state defaults. Ignore only the
  approved overrides and fixture-only mock names. Fix the biggest visual delta per iteration, then
  recapture. Keep iterating until DoD visual box passes.
- If the script's `finally` leaves rows, fix cleanup before continuing (shared hosted DB).

---

## Loop progress (tick with evidence each iteration)

- [x] **0. Baseline + fixtures:** dev server reachable; update capture script fixtures (above);
  capture baseline screenshots; record current git status + confirm branch/worktree.
  - Evidence 2026-12-25: worktree `spec-c`, branch `feat/185-owner-orders-redesign` at `f168ff4`; pre-existing modified tree (Dispatch wording + globals tokens + docs) confirmed. Updated `visual-verify.mjs` fixtures: active 1/2 online-paid, active 2 `prep_deadline` +4:15, active 3 OFD 8m elapsed, case 1 pending return OTP 4921, case 2 `refunded` (₹310); `03` now captures OFD card element. Baseline capture prefix `VIS-ORS-my2m3mg86991`, console errors none, `01`–`07` written; cleanup query `TOTAL_LEFTOVER: 0`.
- [x] **1. Design tokens:** `globals.css` tokens + `.owner-order-card` override (keep `.glass-card`).
  - Evidence: `src/app/globals.css:76-80` has `--color-order-rapido-yellow` (`#FFD400`), `--color-order-rapido-yellow-hover`, `--color-order-card-border`, `--color-order-panel-border`, `--color-order-detail`; `.owner-order-card` at `:219-226` overrides radius/shadow/hover after `.glass-card` (`:205-215`). Already present from prior partial work; no additional edit needed for this step.
- [x] **2. Active card shell + header:** OrderCard root/border/geometry, header (bill/paid, prep for
  preparing+ready, OFD Dispatched), chips restyle.
  - Evidence: `OrderCard.tsx` root now `.glass-card.owner-order-card rounded-xl border-2 border-order-card-border`; header id `text-xl`, pill `px-3 py-1 text-[11px]`, second row `text-sm font-semibold`, `BILL: ₹… (Paid)` only for online-paid, `PrepTimer` on preparing+ready, OFD `Dispatched: NNm` from shared 30s hook; `PrepTimer.tsx` plain white clock+text with urgent pulse. `typecheck` pass, `lint` pass, capture prefix `VIS-ORS-my2m75qb9519` (`CONSOLE_ERRORS []`, leftovers 0) shows updated headers; compared to `owner-orders-dashboard.jpg` (pending body/footer in later steps).
- [x] **3. Customer & Items + rider block:** OrderCard details panel, RiderPanel bars/expanded
  panel/earning/offline, OFD blue Rider Status, PickupCodePanel, RapidoDispatch grid cell + yellow
  controls + neutral panel.
  - Evidence: `OrderCard.tsx` white Customer & Items panel (`max-h-56`, `Name • Phone` tel link, pin+address, plain item rows, help notice; removed total/maps/mapsUrl); `RiderPanel.tsx` full-width min-h-14 `Unassigned`/`Assigned` bars with Eye+`View`, white expanded panels (broadcast hint; rider name/tel/`Rider earns ₹X`/offline warning), blue OFD `Rider Status` box (assigned/not assigned), 2-col pickup+Rapido grid for preparing/ready and right-aligned Rapido for confirmed/OFD, earning pill removed; `PickupCodePanel.tsx` single-line `Pickup Code: {code}` box; `RapidoDispatch.tsx` yellow `#FFD400` black controls (`Rapido` / `Booked`+`Unbook`), grid fragment with `col-span-full` panel, neutral white panel, all test ids/flows preserved. Typecheck/lint pass; targeted unit `OrderCard/RiderPanel/PickupCodePanel/RapidoDispatch` **4 files / 54 tests pass**; capture prefix `VIS-ORS-my2mcszi5032` (`CONSOLE_ERRORS []`, leftovers 0) matches active refs except later footer/chrome/cancelled steps (name/phone group wrapping tweak then verified by tests).
- [x] **4. Active footer + cancel form:** Unable to fulfil quiet action, outlined KOT/Bill, orange
  primary, disabled Delivered, cancel form ids preserved.
  - Evidence: `OrderCard.tsx` footer `px-4 py-3 bg-order-surface border-t border-slate-200 flex flex-wrap items-center gap-2`; quiet `Unable to fulfil` (`text-[13px] font-medium text-slate-500 hover:text-red-700 hover:underline`) with `owner-cancel-button`/`aria-expanded`; right group `ml-auto` with outlined KOT/Bill (`h-10 px-4 rounded-lg border border-[#C9CED6]`) and orange primary (`h-10 px-5 rounded-lg bg-order-cta`, no `flex-1`, label `Food Is Ready`); disabled Delivered `bg-order-surface text-slate-400 border` + `cursor-not-allowed` + title `Rider completes delivery`; cancel form test ids unchanged. Typecheck + lint pass; `OrderCard/OrderCardCancel/OrderCardLiveDesign/OrderCardMemo` **4 files / 44 tests pass**; capture prefix `VIS-ORS-my2mny3t8738` (`CONSOLE_ERRORS []`, cleanup `TOTAL_LEFTOVER: 0`); `02-active-current-orders.png` shows quiet left `Unable to fulfil` / right orange primary (print buttons absent in browser per `canPrint()`); `03` fresh.
- [x] **5. Dashboard chrome:** merged 3-col grid under `Current Orders` (`#current-orders-section`
  only), remove in-page toggle + View Rider Payouts, trial banner gating, top-bar `Store` label.
  - Evidence: `OwnerDashboardClient.tsx` now sorts `confirmed`, `preparing`, `ready`, `out_for_delivery` into one `#current-orders-section` grid `grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5` under plain `Current Orders` (`text-base font-semibold text-slate-900`), passes all OrderCard props to every active card, empty state only when zero active; removed `#dispatched-orders-section`, `OnlineToggle`/state/`handleToggleOnline`/`toggleOnlineStatus`/`emitDeliveryStatus`/`subscribeDeliveryStatus` imports, and `View Rider Payouts` link; `initialOnlineStatus` prop kept optional/unused; `PlanUsageBanner` gated on `usage != null && daysUntilExpiry !== null && (daysUntilExpiry <= 3 || licenseState === 'grace')`; `src/app/admin/layout.tsx` top-bar label `Store` (`STORE ONLINE`). Unit updates: `OwnerDashboardClient.test.tsx` (no payouts link/no duplicate toggle), `OrdersPageShell.test.tsx` (merged grid/heading/no section/toggle), `OwnerDashboardRedesign.test.tsx` (merged heading), `PendingReturns.test.tsx`, `AdminLayout.test.tsx` (`Store` label), `OwnerDashboardSnapshot.test.tsx` (banner gating + retry test now expires in 2 days). `npm run typecheck` pass, `npm run lint` pass; targeted **7 files / 67 tests pass**; capture prefix `VIS-ORS-my2mzdwc7425` (`CONSOLE_ERRORS []`, cleanup `TOTAL_LEFTOVER: 0`); `01-active-dashboard.png` shows STORE ONLINE, plain Current Orders heading with red/green/blue cards in one 3-col row, no payout link/duplicate toggle.
- [x] **6. Cancelled cards + return timer:** accordion defaults per reference, header line removal,
  visuals/icons, ReturnControl row/penalty layout, ReturnOtpPanel countdown removal with silent
  refresh kept.
  - Evidence: `CancelledOrderCard.tsx` root `rounded-xl overflow-hidden border-2` + `border-order-card-border bg-white` (highlighted keeps `border-[#E61D49] bg-rose-50/30 ring-2 ring-[#E61D49]`), maroon header only `#ORD-XXXX • CANCELLED` + pill (customer/Placed line and `formatDateTime` removed), both accordions default `useState(true)` (Case 1, Case 2, highlighted), panels `rounded-lg border-order-panel-border bg-white`, header `px-3.5 py-3 text-sm font-semibold`, `MapPin` address icon, User icon, total divider, amber Rider Status with left `Bike` icon, footer `text-xs font-semibold` (no uppercase). `ReturnControl.tsx` equal-height `items-stretch` row (ReturnOtpPanel `min-h-[46px]` + green `#1FAE6B` `Confirm food returned` with `CheckCircle2`, `rounded-lg text-sm`), full-width red `#D02745` `Confirm with penalty`, split `SELECT PENALTY AMOUNT` + muted `(Order value: ₹cap)`, `₹` prefix on custom input (`aria-label="Custom penalty amount"`, clamp/blur unchanged), full-width confirm, centered `Cancel` below. `ReturnOtpPanel.tsx` countdown element removed; silent expiry refresh/2 s clock-skew retry/resubscribe logic untouched, box restyled single-line `min-h-[46px] rounded-lg border-order-panel-border`. Unit tests updated: `CancelledOrderCard.test.tsx` (Case 2 both expanded, neutral fallback, header-line absence), `ReturnOtpPanel.test.tsx` (no countdown, rotation + skew retry preserved); targeted `CancelledOrderCard/ReturnControl/ReturnOtpPanel/CancelledOrdersSection` **4 files / 38 tests pass**; `npm run typecheck` + `npm run lint` pass; capture prefix `VIS-ORS-my2n3qw31776` (`CONSOLE_ERRORS []`, cleanup `TOTAL_LEFTOVER: 0`); `04`/`05`/`06`/`07` match reference defaults/layout with approved `Paid online` wording and no countdown.
- [x] **7. Visual loop:** recapture 01–07, compare both references, fix diffs until visual DoD passes
  (allow only approved overrides); record final screenshot check + console errors none + cleanup 0.
  - Evidence: recaptured `01`–`07` with prefix `VIS-ORS-my2n3qw31776`; `CONSOLE_ERRORS []`; cleanup `TOTAL_LEFTOVER: 0`. Compared `01`/`02`/`03` with `owner-orders-dashboard.jpg`: single 3-col row under plain `Current Orders`, red/green/blue bands, `BILL: ₹… (Paid)`, `Prep:`/`Dispatched: 08m`, white Customer & Items with pin/address/plain rows, full-width Unassigned/Assigned bars with eye+`View`, yellow Rapido beside single-line pickups, blue OFD Rider Status box with right-aligned Rapido, footer quiet `Unable to fulfil`/outlined-off-in-browser print/orange primary + disabled Delivered. Compared `04`/`05`/`06`/`07` with `owner-cancelled-cards.jpg`: Case 1 both accordions expanded with maroon `#VIS-1163 • CANCELLED` + RETURN PENDING pill, amber Rider Status (Bike left), equal-height Return Code + green CheckCircle2 `Confirm food returned`, full-width red `Confirm with penalty`; penalty click collapses both accordions and shows rose panel (`SELECT PENALTY AMOUNT` + muted `(Order value: ₹220)`, radios/custom field/reason, full-width confirm, centered Cancel); Case 2 both accordions expanded with `CANCELLED` pill and no controls; no countdown. Only approved overrides/fixture-prefix wrapping remain (no payout link, pill tabs/no alert, yellow Rapido, no OFD pickup code, `Paid online`, no new tabs).
- [x] **8. Unit tests:** update all affected unit files (list below) + add/adjust assertions for new
  labels/defaults; run targeted tests, then `npm run typecheck`, `npm run lint`, `npm run verify:static`,
  then full `npm run test` (or document why full run is deferred) — record counts.
  - Evidence: updated all affected files in the list: `OrderCard.test.tsx`, `OrderCardLiveDesign.test.tsx`, `OrderCardCancel.test.tsx`, `OrderCardMemo.test.tsx`, `order-card-earning-chip.test.tsx` (earning moved into expanded rider panel), `RapidoDispatch.test.tsx`, `RiderPanel.test.tsx`, `PickupCodePanel.test.tsx`, `ReturnControl.test.tsx`, `ReturnOtpPanel.test.tsx`, `CancelledOrderCard.test.tsx`, `CancelledOrdersSection.test.tsx`, `OwnerDashboardClient.test.tsx` (both), `OwnerDashboardRedesign.test.tsx`, `OrdersPageShell.test.tsx`, `PendingReturns.test.tsx`, `AdminLayout.test.tsx`, `OwnerDashboardSnapshot.test.tsx` (banner gating), `PlanUsageBanner.test.tsx` (passes unchanged; component untouched), `bug-051-061-062-regression.test.ts` (CancelledOrderCard no longer renders placed time; asserts no bare locale call instead of requiring `formatDateTime`). Final `npm run typecheck` pass, `npm run lint` pass, `npm run verify:static` all gates pass, full `npm run test`: **438 files / 4195 tests passed** (269.76 s).
- [x] **9. E2E:** update selectors/labels (`Rapido` booking button, `Unable to fulfil`, merged heading /
  removed section id, cancelled accordion text if needed) and run affected specs (below); record passes
  or blockers.
  - Evidence 2026-12-25: updated `cancelled-orders-shell.spec.ts` (merged `Current Orders` heading exact, `#current-orders-section` visible, no `Dispatched Orders` heading or `#dispatched-orders-section`), `owner-orders-redesign.spec.ts` (`Rapido` booking button / `Booked` booked state, exact names), `owner-panels-and-clean-dispatch.spec.ts` (click collapsed `Assigned` rider bar, then assert rider name + phone link), `cod-delivery-journey.spec.ts` / `online-payment.spec.ts` / `rider-trip-payout.spec.ts` (`Food Is Ready` button), and pickup-code extraction in `cod-delivery-journey` + `rider-trip-payout` to `span.tabular-nums` (new single-line PickupCodePanel). Ran affected specs serially against dev server `:3000` (reuseExistingServer) — batch 1 (`cancelled-orders-shell`, `owner-dispatch-queue-latency`, `owner-orders-redesign`, `owner-panels-and-clean-dispatch`, `owner-release-dispatch`) **8 passed (1.6m)**; batch 2 (`batch-dispatch`, `cod-delivery-journey`, `online-payment`, `rider-return-settlement`, `rider-trip-payout`) **8 passed (4.3m)**; **16/16 passed across 10 spec files**. `npm run typecheck` pass, `npm run lint` pass; `check-cleanup.mjs` `TOTAL_LEFTOVER: 0` (all order/rider prefixes 0).
- [x] **10. Close-out docs + gates:** `npm run build` if not covered; update
  `docs/plans/2026-12-24-owner-orders-redesign-TEST-PLAN.md` evidence, `docs/agents/current-work.md`,
  `todo.md`; tick DoD box; end loop. Do not commit/push.
  - Evidence 2026-12-25: dev server stopped; `npm run build` passed (`BUILD_ID` `2N7L6P1CSRFQ9_kc3M2Uf`, compiled + TypeScript + static pages); `npm run typecheck`, `npm run lint`, `npm run verify:static` (all 19 gates) pass; appended 2026-12-25 alignment evidence to `docs/plans/2026-12-24-owner-orders-redesign-TEST-PLAN.md`; updated `docs/agents/current-work.md` and `todo.md` to completed (uncommitted); all DoD boxes ticked below. No commit/push/PR/issue writes.

---

## Tests / verification (explicit)

Update (run `rg` for other assertions on changed copy — do not assume this list is exhaustive):

- Unit: `src/tests/unit/components/OrderCard.test.tsx`,
  `.../owner/OrderCardLiveDesign.test.tsx`, `.../owner/OrderCardCancel.test.tsx`,
  `.../order-card-earning-chip.test.tsx`, `.../RapidoDispatch.test.tsx`,
  `.../owner/RiderPanel.test.tsx`, `.../owner/ReturnControl.test.tsx`,
  `.../owner/ReturnOtpPanel.test.tsx`, `.../owner/CancelledOrderCard.test.tsx`,
  `.../owner/CancelledOrdersSection.test.tsx`, `.../owner/OwnerDashboardClient.test.tsx`,
  `.../owner/OwnerDashboardRedesign.test.tsx`, `.../owner/OrdersPageShell.test.tsx`,
  `.../owner/PendingReturns.test.tsx`, `.../owner/CompletedOrdersTable.test.tsx`,
  `.../owner/PlanUsageBanner.test.tsx`, `.../owner/PrepTimerIsolation.test.tsx`,
  `.../AdminLayout.test.tsx`, `.../OrderCardMemo.test.tsx`, `.../MergeAlertDashboard.test.tsx`,
  `.../MergeBanner.test.tsx`, `src/tests/unit/app/admin-orders-page.test.tsx`,
  `src/tests/unit/components/OwnerDashboardClient.test.tsx` (old standalone dashboard test),
  `src/tests/unit/components/owner/OrdersPageShell.test.tsx` grid/toggle assertions.
- E2E: `owner-orders-redesign.spec.ts`, `owner-panels-and-clean-dispatch.spec.ts`,
  `owner-dispatch-queue-latency.spec.ts`, `owner-release-dispatch.spec.ts`, `batch-dispatch.spec.ts`,
  `online-payment.spec.ts`, `cancelled-orders-shell.spec.ts` (asserts old
  `Current Orders (\d+)` / `Dispatched Orders (\d+)` headings — update to merged `Current Orders`).
- Commands (from worktree; dev server on :3000 while Playwright runs):
  - per iteration: `npm run typecheck`, `npm run lint`, `npx vitest run <changed test files>`
  - visual: `node C:/Users/iamku/AppData/Local/Temp/owner185-visual/visual-verify.mjs`
  - final: `npm run verify:static`, `npm run test` (~4.4k tests, several min), `npm run build`,
    `npx playwright test <affected spec files>` (serial on shared DB; fixtures use unique prefixes and
    clean up). Avoid re-running the full unit suite every iteration.
- Evidence to record: screenshot list + visual pass notes, unit counts, typecheck/lint/static results,
  E2E pass list, fixture cleanup result.

---

## Definition of Done (loop stops only when all checked)

- [x] Visual: fresh captures (`docs/verification/owner-orders-redesign/01…07`) match both reference
  images except only the **Reference overrides** table. Specifically: one 3-col grid under plain
  `Current Orders`; red/green/blue headers with `BILL: ₹…` (+`(Paid)` only online-paid), `Prep:` on
  preparing & ready, `Dispatched:` on OFD; white/neutral expanded panels; full-width
  Unassigned/Assigned bars with eye+`View`; yellow `Rapido` beside single-line `Pickup Code` in an
  equal-height row; blue OFD `Rider Status`; enabled/disabled footer styling; cancelled Case 1
  default both accordions open, Case 1 penalty both collapsed + panel, Case 2 both accordions open,
  no `115s` countdown, maroon header/footer, no customer/Placed header line.
  - Evidence 2026-12-25: recaptured `01`–`07` prefix `VIS-ORS-my2n3qw31776` compared with both references; `CONSOLE_ERRORS []`, cleanup `TOTAL_LEFTOVER: 0` (Steps 7 + 9 + TEST-PLAN 2026-12-25 section).
- [x] Approved deviations hold (rider-bar labels, yellow Rapido, no View Rider Payouts link, no new
  tabs/alert, OFD footer behavior, no OFD pickup code, KOT availability, `Paid online` wording,
  browser captures have no print buttons).
  - Evidence 2026-12-25: confirmed in captures `01`–`07` and Steps 3–7 notes (Step 7: only approved overrides/fixture-prefix wrapping remain; top bar `STORE ONLINE`, pill tabs, print absent per `canPrint()`).
- [x] `npm run typecheck`, `npm run lint`, `npm run verify:static` pass.
  - Evidence 2026-12-25: all three pass at Step 8 and re-verified at Step 10 (`verify:static`: all 19 gates pass; lint clean; typecheck clean).
- [x] All affected unit tests updated and pass; full unit suite result recorded (pass count or
  explicit blocker).
  - Evidence 2026-12-25: Step 8 full `npm run test`: **438 files / 4,195 tests passed** (269.76 s); source unchanged after Step 8 (only E2E specs/docs since).
- [x] Affected E2E specs updated; run result recorded (passes or explicit blocker/env reason).
  - Evidence 2026-12-25: Step 9 serial Playwright runs on dev `:3000`: **16/16 passed across 10 spec files** (batch 1 8 passed 1.6m; batch 2 8 passed 4.3m); `check-cleanup.mjs` `TOTAL_LEFTOVER: 0`.
- [x] Visual fixture cleanup 0 leftovers; browser console errors none.
  - Evidence 2026-12-25: Step 7 `CONSOLE_ERRORS []` + `TOTAL_LEFTOVER: 0`; Step 9 post-E2E cleanup re-query all prefixes 0.
- [x] Docs updated: this doc's Loop progress + evidence, `docs/plans/2026-12-24-owner-orders-redesign-TEST-PLAN.md`
  evidence, `docs/agents/current-work.md`, `todo.md`.
  - Evidence 2026-12-25: all four updated (Step 10); pre-existing `GLOSSARY.md` + handoff untouched, "Dispatch" wording diff preserved.
- [x] No commit/push/PR/issue updates (unless the user explicitly asked).
  - Evidence 2026-12-25: branch `feat/185-owner-orders-redesign` HEAD still `f168ff4`; changes remain in working tree only; no commit/push/PR/issue writes performed.

---

## Current uncommitted state at handoff

- Prior-session "Manual dispatch" → "Dispatch" wording change is already applied in the working tree
  on source + unit/E2E tests (see `git status`); verified earlier with 6 unit files / 71 tests +
  typecheck + lint; E2E not rerun. Fold into the same commit as this alignment if/when user asks to
  commit.
- `src/app/globals.css` also has a small uncommitted start from the 2026-12-25 plan-review session:
  tokens `--color-order-rapido-yellow`, `--color-order-rapido-yellow-hover`,
  `--color-order-card-border`, `--color-order-panel-border`, `--color-order-detail`, and an
  `.owner-order-card` override after `.glass-card`. Keep/complete it in step 1; nothing else from
  that review session was edited.
- `GLOSSARY.md` has a pre-existing unrelated modification — leave uncommitted / never include.
- Prior-session doc edits are also uncommitted: `docs/agents/current-work.md`,
  `docs/handoffs/2026-12-25-spec-185-owner-orders-redesign-handoff.md`, `todo.md`. Update them again
  in step 10; include in a commit only when the user asks.

---

## Gotchas

- Worktree only; never `cd` to the main repo root. Never use bare `git stash` / `git stash pop`
  (shared stash stack across worktrees).
- Hosted Supabase DB clock runs ~30 s behind the PC (return-code expiry, prep deadline math).
- E2E uses the shared hosted Supabase DB; serial; scope fixtures by unique prefix and clean them up.
- No new dependencies, no `any`, smallest correct change. Do not touch `.planning/`; destructive
  migrations or `src/lib/razorpay.ts` / auth changes require user approval (none expected).
- Keep the `.glass-card` class on active cards (E2E locators). Because `.glass-card` is unlayered CSS
  with `border-radius: var(--radius-card)` + shadow + hover lift, Tailwind `rounded-xl` alone cannot
  flatten cards — add `.owner-order-card` after `.glass-card` in `globals.css`.
- `docs/plans/2026-12-24-owner-orders-redesign-TEST-PLAN.md` is the existing evidence file; append a
  new step for this alignment rather than rewriting old steps.
- Existing tests asserting old visuals are expected to change; preserve behavior coverage (Rapido
  flows, cancel flow, return OTP silent rotation/clock-skew retry, highlighted cancelled card, OFD
  actions, owner list search/polling). Do not delete tests to get green.
- Browser captures never show KOT/Bill because `canPrint()` is false — do not hide them or fake them;
  verify in Electron only.
- Owner order list cap: `/admin/orders` and the 15 s `getOrdersForOwner` poll return only the 50
  newest rows; E2E specs must scope themselves with `?q=<fixture-prefix>` / `cancelled_q=`; the visual
  script already does this.
- Rider broadcast modal can intercept clicks on the rider page (not relevant to owner-only captures).
- If the capture script crashes, its `finally` block still cleans up known IDs; check for leftover
  `VIS-ORS-*` rows if the process was killed.

---

## 2026-12-25 user review follow-up (verified, uncommitted)

Applied after the user reviewed the result preview:

1. **OFD Rapido control hidden.** `OrderCard` no longer passes a Rapido slot for `out_for_delivery`,
   and `RiderPanel` no longer renders `rapidoSlot` in its OFD branch. The header keeps its `Rapido`
   chip when `rapido_booked_at` is set; `confirmed` and staged cards keep their controls.
   - Tests: `OrderCard.test.tsx` now asserts one control on confirmed/preparing/ready and none on OFD
     (plus booked header chip preserved); `RiderPanel.test.tsx` asserts confirmed keeps the slot and
     OFD does not; `RapidoDispatch.test.tsx` integration row for OFD expects no `rapido-*` region.
2. **`Unable to fulfil` restyled.** Now an outlined secondary button with black text
   (`h-10 px-4 rounded-lg border border-[#C9CED6] bg-order-surface text-black ...`) instead of a
   quiet grey text link, so it reads as an action and stays visible on the footer bar.
3. **Cancelled footer payment status boxed.** `CancelledOrderCard` renders `PAYMENT STATUS:` plus
   the refund/status value in the same pale-pink/maroon rounded pill as the header status
   (`data-testid="cancelled-refund-status"`); `CancelledOrderCard.test.tsx` asserts the pill classes
   and text.
4. **Why `#VIS-1165` in the captures:** `VIS-` was the visual-capture fixture prefix hardcoded in
   the temporary `visual-verify.mjs` (`friendly_id: 'VIS-1165'`, etc.), not product formatting.
   Production `friendly_id` is assigned by the trigger as `restaurant_profile.order_prefix ||
   'ORD'` + `-NNNN` (the reference shows `#ORD-1165`). `formatFriendlyId` was not changed; the
   capture fixtures were updated to `ORD-1165` / `ORD-1164` / `ORD-1162` / `ORD-1163` / `ORD-1158`
   so captures match production/reference. The `VIS-ORS-*` prefix in customer names remains only
   the test-cleanup tag.

Verification (2026-12-25):

- `npm run typecheck` pass; `npm run lint` pass; `npm run verify:static` pass (all gates);
  `npm run build` pass.
- Targeted unit: **8 files / 89 tests passed** (`OrderCard`, `OrderCardLiveDesign`,
  `OrderCardCancel`, `OrderCardMemo`, `RiderPanel`, `RapidoDispatch`, `CancelledOrderCard`,
  `CancelledOrdersSection`).
- Visual recapture: prefix `VIS-ORS-my2pb9g16544`, `CONSOLE_ERRORS []`; `docs/verification/owner-orders-redesign/01`–`07`
  refreshed; observed `#ORD-116x` headers, OFD card (`03`) with no Rapido button, black-text
  outlined `Unable to fulfil` (`02`), and boxed `REFUND QUEUED` / `REFUNDED` footer pills (`04`/`06`).
  Cleanup `TOTAL_LEFTOVER: 0`.
- Affected E2E: **7/7 tests passed in 48.2s** (`cancelled-orders-shell` 2, `owner-orders-redesign` 1,
  `owner-panels-and-clean-dispatch` 1, `owner-release-dispatch` 3); dev server stopped; cleanup
  re-query across all fixture prefixes `0`. Full 10-spec E2E batch was not rerun for this follow-up.
- No commit/push/PR/issue updates.

---

## 2026-12-25 user follow-up — Cancelled own tab (verified, uncommitted)

User review: Cancelled must not sit below Current Orders; it should be a separate section
alongside the Orders/All Orders views.

Implemented:

- `OwnerDashboardClient` now has a three-pill switcher `Orders | Cancelled | All Orders`; each
  tab renders only its own view (`#current-orders-section`, `#cancelled-orders-section`,
  `all-orders-section`). `?view=cancelled` selects the Cancelled tab; `/admin/cancelled-orders`
  redirect and `?view=cancelled&order=...` / `orderId=` deep links still resolve/highlight.
  Removed the scroll-to-lower-cancelled section effect.
- No API/DB/migration change: cancelled SSR data, `cancelled_q` search, polling refresh and
  lazy All Orders loading remain unchanged; active-order polling continues in the background.
- Tests updated: `OrdersPageShell`, `OwnerDashboardRedesign`, `PendingReturns` now assert
  tab-scoped rendering; E2E specs updated for the extra `Cancelled` tab and rider-return flow.

Verification (2026-12-25):

- `npm run typecheck`, `npm run lint`, `npm run verify:static` (19 gates) and `npm run build`
  pass.
- Targeted unit: **6 files / 48 tests passed** (`OrdersPageShell`, `OwnerDashboardRedesign`,
  `PendingReturns`, `OwnerDashboardClient`, `OwnerDashboardSnapshot`, `CancelledOrdersSection`).
- Affected E2E: **5/5 passed (46.4s)** — `cancelled-orders-shell` 2, `owner-orders-redesign` 1,
  `rider-return-settlement` 2; dev server stopped; cleanup re-query `TOTAL_LEFTOVER: 0`.
- Visual recapture (prefix `VIS-ORS-my2sjxyu4725`, `CONSOLE_ERRORS []`): refreshed
  `docs/verification/owner-orders-redesign/01`–`07` plus new `08-cancelled-tab.png`. `01` shows
  Orders tab with Current Orders only and the three-tab switcher; `08` shows Cancelled tab
  selected with only cancelled cards (no Current Orders above) and returns `TOTAL_LEFTOVER: 0`.
- No commit/push/PR/issue updates.
