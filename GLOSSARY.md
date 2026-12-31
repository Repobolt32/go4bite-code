# Glossary

Domain terms shared by the product, tickets, and ADRs. Definitions stay at
the business level; how each rule is implemented lives in the code and ADRs.

| Term | Meaning |
| --- | --- |
| **Penalty** | A charge the owner imposes on a rider for a failed food handback or a force-closed return. A penalty is always a positive amount and is never recorded as negative earnings or negative cash. |
| **Net payout** | The balance of a settlement after every penalty applied in it, including debt carried in from earlier settlements. It may be negative on paper. |
| **Cash paid** | The money actually paid out to the rider in a settlement. It is the net payout floored at zero: the rider is never paid a negative amount and never hands cash back at settlement. |
| **Outstanding penalty debt** | The part of an applied penalty that the settlement's earnings could not absorb. It is a positive amount the rider owes the owner, recovered from later earnings. |
| **Applied penalty** | A penalty that a settlement has counted. Each penalty is applied at most once, so it is never deducted twice. |
| **Carry-forward** | The rule that unabsorbed penalty debt moves into later settlements, where future earnings absorb it before any cash is paid. |
| **Report range** | An inclusive pair of IST calendar dates selected for an owner report. Start and end dates are both included (equal dates form a single-day range), ranges are capped at 90 days and cannot extend into the future, and missing or invalid selections fall back to the last 7 days (today minus 6 through today, IST). |
| **Report day** | A single IST calendar date inside a report range, to which non-soft-deleted orders are attributed by creation timestamp converted to IST. Days with no orders appear as zero rows. |
| **Report revenue** | Sales takings from captured (paid), non-cancelled orders in the period, calculated as order total minus delivery charge (so tax included in order totals is retained while delivery charges are excluded). |
| **Rider payout** | The sum of rider earnings across delivered orders that have an assigned rider in the report period. |
| **Base pay** | The distance-based part of the payout for one delivery leg, set by the owner's flat and per-km delivery rates. |
| **Return pay** | Pay for the rider's return distance from a delivery's final drop point back to the restaurant, at an owner-set per-km rate when the owner enables it. In a batched trip only the final stop earns it. |
| **Peak pay** | A fixed bonus added to an order's payout when the order was placed inside the owner's peak time window and the owner enables peak pay. |
| **Trip payout** | The total payout fixed on one order when it is placed: base pay plus return pay (when applicable) plus peak pay (when applicable). Cancelled orders do not earn return pay or peak pay. |
| **Restaurant arrival** | The rider recording, from a fresh location within 200 metres of the restaurant, that they have reached the restaurant for their active order. It is the observation used to distinguish waiting at the restaurant from travelling, and it does not by itself start pickup. |
| **Batch hold** | A fixed five-minute waiting window started when an arrived rider accepts a second order whose parcel is ready or still within five minutes of its preparation estimate. Pickup, dispatch, and pickup-issue reporting are locked for both parcels while the hold is live; both must become ready strictly before expiry for the pair to proceed. |
| **Hold outcome** | The recorded resolution of a batch hold: succeeded when both parcels became ready strictly before expiry, expired when the window elapsed first, or cancelled when either parcel was cancelled during the hold. On expiry or cancellation the original order stays with the rider at its pre-hold payout and the second parcel returns to the assignment pool. |
| **Return leg pay** | Pay for bringing food from a cancelled-after-pickup order back to the restaurant; distinct from return pay. |
| **Net margin** | Gross order total (including delivery charge) of paid, non-cancelled orders minus rider payout for the report period, ensuring delivery charges are never subtracted twice. |
| **Customer delivery charge** | The delivery fee shown to and paid by the customer at checkout. The owner sets it independently of rider payout; a free-delivery offer can reduce it to zero (owner-funded) without changing what the rider is paid. |
| **Rapido booking** | The owner reserving an order with no in-app rider for delivery by Rapido, an external courier. A Rapido-booked order is withheld from in-app rider offers and can be unbooked until it is dispatched. |
| **Rapido drop page** | The phone page opened from the Rapido QR on the owner dashboard, used to copy the customer's delivery details into the Rapido app. |
| **Rapido dispatch** | The owner marking a Rapido-booked order out for delivery once it is ready. No in-app rider or tracking link is involved; the customer's order tracking moves to out for delivery. |
