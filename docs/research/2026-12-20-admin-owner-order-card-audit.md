# Admin Owner Order Card — UI/UX & Technical Audit

**Date:** 2026-12-20
**Scope:** Read-only UI/UX and code audit of the admin owner order card (`src/components/owner/OrderCard.tsx`) and its dashboard container (`src/components/owner/OwnerDashboardClient.tsx`) plus child panels. No product code was changed.
**Method:** Direct inspection of `OrderCard.tsx`, `OwnerDashboardClient.tsx`, `src/app/admin/layout.tsx`, `src/app/globals.css`, `src/lib/ownerOrderColumns.ts`, `PrepTimer.tsx`, `RiderPanel.tsx`, `PickupCodePanel.tsx`, `RapidoDispatch.tsx`, `ReturnControl.tsx`, `ReturnOtpPanel.tsx`, and unit/E2E tests referencing `OrderCard` / `.glass-card`.

---

## 1. Executive Summary

`OrderCard` has grown organically through multiple feature additions (batching, Rapido fallback, pickup OTP, delivery override, unable-to-fulfil, food returns) without an underlying layout grid or visual hierarchy. Every addition was appended as another full-width row inside a single `flex flex-col gap-4` stack, inside a single-column `flex flex-col gap-4` page container stretching up to `max-w-7xl` (~1,100px wide on desktop).

Key symptoms:
- **No visual hierarchy:** 13 stacked blocks, micro-sized uppercase text (`8px–11px`), and competing alert boxes drown out the order ID, payment type, items, and primary action.
- **Missing operational basics:** `payment_method` (`cod` vs `online`) and `payment_status` are fetched in `OWNER_ORDER_COLUMN_LIST` but never rendered; `created_at` order time is missing; `total_amount` is buried at the bottom-right of the address row as `"INR 450"`.
- **Redundant and clashing sub-panels:** Duplicate rider-offline warnings, two stacked Rapido rows on every kitchen card, double `32px` margins (`gap-4` + `mt-4`), dark-theme hex colors hardcoded inside `ReturnControl`, and `opacity-70` washing out active `Out for Delivery` cards.

---

## 2. Detailed Findings

### 2.1 Container & Card Surface Issues

| Area | Source | Finding |
|---|---|---|
| Single-column stretch | `src/components/owner/OwnerDashboardClient.tsx:762-870` | All four sections (`Pending Acceptance`, `Kitchen`, `Out for Delivery`, `Food Returns`) use `flex flex-col gap-4` inside `max-w-7xl` (`src/app/admin/layout.tsx:812`). On desktop screens, every card spans the entire ~1,100px content area, wasting horizontal space and magnifying vertical scroll. |
| Card hover jump & flat contrast | `src/app/globals.css:171-181` | `.glass-card` has no border/ring definition against `#f8fafc` (`--background`), and `.glass-card:hover` forces `transform: translateY(-2px) !important` on large interactive POS cards with buttons, inputs, and `<select>` menus. |
| Washed-out dispatched list | `src/components/owner/OwnerDashboardClient.tsx:838` | The `Out for Delivery` wrapper applies `opacity-70 hover:opacity-100`, making live elapsed timers, `Bill`, `Override`, and `Delivered` buttons look disabled until hovered. |
| Double vertical spacing (`32px`) | `OrderCard.tsx:176`, `PickupCodePanel.tsx:83`, `ReturnOtpPanel.tsx:54`, `ReturnControl.tsx:92` | `OrderCardInner` wraps children in `flex flex-col gap-4` (`16px`), while `PickupCodePanel`, `ReturnOtpPanel`, and `ReturnControl` each hardcode `mt-4` (`16px`), creating inconsistent `32px` gaps above those panels. |

### 2.2 Header, Typography & Information Hierarchy

| Area | Source | Finding |
|---|---|---|
| Broken 3-child header layout | `src/components/owner/OrderCard.tsx:178-216` | The header uses `flex items-center justify-between flex-wrap gap-3` with 3 direct children: (1) the badge cluster, (2) `order.customer_name`, and (3) `order.customer_phone`. Because name and phone are not grouped in a wrapper, `justify-between` spaces the three children awkwardly across the card and breaks inconsistently when badges wrap. |
| Micro-typography soup | `OrderCard.tsx` (`188-238`, `285-555`) | Almost every badge, item pill, address line, and button uses `text-[8px]`, `text-[9px]`, `text-[10px]`, or `text-[11px]` with `uppercase tracking-wide`. Nothing establishes quick scannability at POS/kitchen distance. |
| Buried total & falsy-zero bug | `src/components/owner/OrderCard.tsx:236-238` | `total_amount` sits at the bottom-right of the delivery address row formatted as `INR {order.total_amount}` instead of `₹`. `{order.total_amount && ...}` also renders a literal `0` if `total_amount === 0`. |
| Unreadable item pills | `src/components/owner/OrderCard.tsx:219-225` | Items render as a wrapped strip of `text-[9px]` pills (`2x Masala Dosa`). Multi-item orders are tedious to scan, and item prices (`price` / `price_at_order`) and total item counts are omitted. |
| Non-interactive phone & clipped address | `src/components/owner/OrderCard.tsx:215, 228-230` | `customer_phone` is plain text rather than a `tel:` link (unlike `src/app/admin/layout.tsx:736`). `delivery_address` uses `line-clamp-1` with no expand toggle, tooltip, or map link even when `lat`/`lng` are present. |

### 2.3 Redundant, Cluttered & Clashing Sub-Panels

| Area | Source | Finding |
|---|---|---|
| Duplicate Rider Offline banner | `RiderPanel.tsx:100-107`, `OrderCard.tsx:251-259` | When a rider is offline, `RiderPanel` renders `{riderName || 'Rider'} — Offline`, and `OrderCard` immediately renders a second amber box below it saying `"Rider offline"` (or `"Rider offline — trip won’t dispatch"`). |
| Two stacked Rapido rows | `OrderCard.tsx:261-310`, `RapidoDispatch.tsx:86-99` | Every card renders a right-aligned `Rapido` WhatsApp tools button row. Unassigned `preparing`/`ready` cards render a second right-aligned `Book Rapido` button row directly underneath it—two nearly identical orange pill rows with `Bike` icons. Even when booked (`Booked for Rapido`), the collapsed `Rapido` tools button still sits on its own row above it. |
| Prominent red `Unable to fulfil…` block | `src/components/owner/OrderCard.tsx:502-561` | Every `preparing` and `ready` card renders a dedicated full-width `border-red-100 bg-red-50/50` box below the main action buttons for a rare destructive escape hatch. |
| Dark-mode palette bleed in `ReturnControl` | `src/components/owner/ReturnControl.tsx:92-187` | Hardcodes `#FFF5F5`, `#E23744`, `#3AB757`, `#252525` (`Force close` dark button), and `#9C9C9C` inside a light slate POS card. Additionally, when `canForceClose` is true, the `Force close` textarea, evidence URL input, and checkbox are permanently expanded instead of toggled like `confirmPenalty`. |
| `OFDElapsedTimer` link layout & UUID leak | `src/components/owner/OrderCard.tsx:79-96` | On overdue deliveries, `"Remind rider"` (`<a>`) sits outside the flex `<p>` row with `ml-2` and interpolates the raw UUID `order.id` in the `wa.me` message instead of `friendly_id`. |
| Native browser `confirm` / `prompt` | `OwnerDashboardClient.tsx:510, 669` | `handleConfirmDeliveryOverride` calls `window.prompt(...)` and `handleBookRapido` calls `window.confirm(...)`, interrupting the POS flow with OS-level browser dialogs. |

---

## 3. Data Already Fetched vs. Not Surfaced

`OWNER_ORDER_COLUMN_LIST` (`src/lib/ownerOrderColumns.ts:9-44`) already selects the following columns onto `OrderRecord` without needing extra DB queries:

| Column(s) | Current Status in `OrderCard` | Why It Matters for Owners |
|---|---|---|
| `payment_method`, `payment_status` | **Unused** | Owners cannot tell whether an order is **COD** (collect cash on handoff) or **Online Paid**. |
| `created_at`, `accepted_at`, `food_ready_at` | **Unused** | Only `prep_deadline` (`preparing`) and `rider_started_at` (`out_for_delivery`) show time. `confirmed` and `ready` orders have no timestamp or age indicator. |
| `batch_id`, `batch_index` | **Partially used** | `showCombined` only renders on `ready` when `batch_id && rider_id`. Batched orders in `preparing` or `out_for_delivery` lose their batch/stop indicator. |
| `lat`, `lng` | **Only passed to `RapidoDispatch`** | Not surfaced as a quick Google Maps link on the delivery address row. |
| `items[].price` / `price_at_order` | **Unused** | Item chips only show `{item.quantity}x {item.name}`. |

---

## 4. Existing Test & Selector Contracts to Preserve

Any UI refactor must account for these existing unit and E2E couplings:

1. **`.glass-card` root selector** (`src/app/globals.css:162`): Playwright specs locate cards via `.glass-card` + customer name (`batch-dispatch.spec.ts`, `cod-delivery-journey.spec.ts`, `online-payment.spec.ts`, `owner-panels-and-clean-dispatch.spec.ts`, `owner-release-dispatch.spec.ts`, `rider-return-settlement.spec.ts`).
2. **`React.memo` export** (`src/tests/unit/components/owner/OrderCardMemo.test.tsx:74-105`): Tests assert `OrderCard` is wrapped in `memo(...)` and skips re-renders when props are unchanged.
3. **Test IDs & exact accessible names**:
   - `[data-testid="pickup-code-panel"]` (`PickupCodePanel.tsx:84`) and `[data-testid="return-otp-code"]` (`ReturnOtpPanel.tsx:60`)
   - Buttons by accessible role/name: `Accept Order`, `Food Ready`, `Manual dispatch`, `Override` (exact), `Delivered` (exact), `KOT`, `Bill`, `Book Rapido`, `Unbook`, and `Open Rapido WhatsApp tools` / `Close Rapido tools` (verified across all 6 statuses in `OrderCard.test.tsx:276-292`).
   - Text badges: `'Rider verified'`, `'Manual dispatch'`, `'Owner override'`, `'Rider earns ₹...'` (`order-card-earning-chip.test.tsx:85`).
4. **Hard-coded Tailwind class assertions in `OrderCard.test.tsx:223-256`**:
   - Tests assert `Override` contains `flex-1`, `bg-amber-500`, `py-2.5`.
   - Tests assert `Delivered` (with rider) is disabled and contains `bg-white`, `text-slate-400` (and NOT `bg-green-500` or `flex-1`); and `Delivered` (without rider) contains `bg-green-500` and `flex-1`.
   - If the redesigned action bar changes these utility classes, `OrderCard.test.tsx` should be updated in the same change to assert behavior/attributes instead of styling classes.

---

## 5. Recommended Redesign Direction

1. **Responsive Grid & Calm Card Surface**
   - Change `OwnerDashboardClient` section lists from `flex flex-col gap-4` to `grid grid-cols-1 xl:grid-cols-2 gap-5`.
   - Keep `.glass-card` for E2E compatibility, remove `translateY(-2px) !important` hover lift, add a crisp `border border-slate-200/80` + status-colored left border (`border-l-4`), and remove `opacity-70` from `Out for Delivery`.
2. **Structured 4-Zone Card Anatomy**
   - **Header bar:** Left = Order ID (`font-mono font-bold text-sm`), status badge, batch badge (`batch_id`), order time (`created_at`), and live `PrepTimer` / `OFDElapsedTimer`. Right = `₹total_amount` (`text-lg font-bold`) + explicit **Payment pill** (`COD` vs `PAID`).
   - **Customer & Delivery strip:** `customer_name` + clickable `tel:` link (`customer_phone`), full/expandable `delivery_address` with optional Maps link (`lat`/`lng`), and `Rider earns ₹X`.
   - **Body:** Readable item list (`2 × Masala Dosa`, item count summary, optional line prices) paired with a unified Rider + Pickup Code section (eliminating the duplicate offline banner and double `mt-4` spacing).
   - **Footer action bar:** Left = secondary utilities (`KOT`/`Bill`, a single compact `Rapido` menu/popover combining `Book Rapido`/`Unbook` + WhatsApp tools, and a subtle `Unable to fulfil…` trigger); Right = primary status CTA (`Accept Order`, `Food Ready`, `Manual dispatch`, `Override` / `Delivered`).
3. **Polish Secondary Flows**
   - Restyle `ReturnControl` to match the light slate POS tokens and gate `Force close` inputs behind an explicit toggle.
   - Replace `window.confirm` (`Book Rapido`) and `window.prompt` (`Override`) with inline drawers or modal confirmation UIs.

## 6. Reference design review

### Direction from the owner

- Give Orders three views: **All Orders**, **Cancelled**, and **Completed**. Use cards for live and cancelled orders and a table for completed orders.
- Give cards a prominent top summary, a bottom action bar, and three body controls for **Customer & Items**, **Rider Status**, and **Rapido**. Use red for an unassigned live order, green for an assigned live order, and blue once dispatched. Retain written status labels alongside the colors.
- Use the same card structure for cancellations and include food-return information where applicable. Build on the existing order data and fulfillment rules.

### Current behavior relevant to the design

- The current card already renders a payment badge, a rupee amount, and a callable customer phone number. The reference moves the bill and payment state into a more prominent summary. [verified: `src/components/owner/OrderCard.tsx`]
- The Orders dashboard renders cancellations only when there is a pending food return. The separate Cancelled Orders page initially shows **Pending Refunds**, which excludes cancellations with nothing to refund. The admin bell already has a cancellation list. [verified: `src/components/owner/OwnerDashboardClient.tsx`, `src/components/admin/CancelledOrdersClient.tsx`, `src/app/admin/layout.tsx`]
- The owner gets a **Pickup Code** for rider collection and a separate **Return Code** when a qualifying cancellation requires food handback. The customer sees a **Delivery Code** for the doorstep exchange. The Orders food-return cards show the Return Code today. The Cancelled Orders cards show refund and return controls. [verified: `src/components/owner/PickupCodePanel.tsx`, `src/components/owner/ReturnOtpPanel.tsx`, `src/components/OrderTracker.tsx`, `src/components/admin/CancelledOrdersClient.tsx`]
- Riders accept broadcast offers. The owner can use the existing batch controls or Rapido fallback where eligible. **Unable to fulfil** is the existing cancellation action on eligible preparing and ready orders and requires a reason. [verified: `src/components/rider/OrderBroadcast.tsx`, `src/components/owner/OrderCard.tsx`, `src/app/actions/ownerActions.ts`]
- The current Orders query limits a mixed-status result to the newest 50 rows. A history view needs its own status-scoped read so browsing history and recent history volume do not displace active orders. The current order schema has creation and update timestamps available for cancellations. [verified: `src/app/admin/orders/page.tsx`, `src/lib/ownerOrdersRead.ts`, `src/app/admin/cancelled-orders/page.tsx`, `src/types/database.types.ts`]

### Confirmed decisions

- Show a compact new-cancellation notice on **All Orders** that opens the relevant card in **Cancelled**. Show all cancellations in **Cancelled**, including those with no refund, with refund and return details on their cards.
- Open delivery details and eligible actions from **Rider Status**. Riders accept orders through the rider app.
- Use one code slot per card. Show the **Pickup Code** when available on a live card and the **Return Code** when available on a pending-return card. See the [glossary](../../GLOSSARY.md) for the three handoff terms.
- Open **Customer & Items** by default on preparing cards, with the full address and item list visible. Other cards start with a compact summary showing customer name, phone, and item count. The owner can toggle details on any card.
- Keep printing tied to order stage. Show **KOT** during pending acceptance and preparation and **Bill** once food is ready and while out for delivery, when a printer is available.

### Section headings and return actions

- **Current** covers orders awaiting acceptance, preparing, or ready for pickup. Use red for an unassigned order and green for an order with an assigned rider. Keep the order's kitchen status in the header.
- **Out for Delivery** shows blue cards once dispatched, including manual dispatch and Rapido. Keep **Delivery override** on eligible out-for-delivery cards. [verified: `src/components/owner/OwnerDashboardClient.tsx`, `src/app/actions/ownerActions.ts`]
- **Cancelled** shows the source of cancellation, reason when recorded, and refund state. The recommendation is to use a compact **Cancelled** notice on **All Orders** and open the matching full card in the **Cancelled** view. Keep orders requiring a food return prominent there even after their refund is resolved.
- For a pending food return, show the **Return Code** when issued, the return status, **Confirm food returned**, and **Confirm with penalty**. Use the existing **Force close return** action for the return exception, with its waiting period and required reason. A cancellation without a pending return shows its cancellation and refund details. [verified: `src/components/owner/ReturnOtpPanel.tsx`, `src/components/owner/ReturnControl.tsx`, `src/app/actions/ownerActions.ts`]
- **Completed** remains the table of delivered orders.
