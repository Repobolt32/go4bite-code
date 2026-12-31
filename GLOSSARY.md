# Glossary

Domain terms shared by the product, tickets, and ADRs. Definitions stay at
the business level; how each rule is implemented lives in the code and ADRs.

| Term | Meaning |
| --- | --- |
| **Penalty** | A charge the owner imposes on a rider for a failed food handback or a force-closed return. A penalty is always a positive amount and is never recorded as negative earnings or negative cash. |
| **Net payout** | The balance of a settlement after every penalty applied in it, including debt carried in from earlier settlements. It may be negative on paper. |
| **Cash paid** | The money actually paid out to the rider in a settlement. It is the net payout floored at zero: the rider is never paid a negative amount and never hands cash back at settlement. |
| **Outstanding penalty debt** | The part of an applied penalty that the settlement's earnings could not absorb. It is a positive amount the rider owes the owner, recovered from later earnings. |
| **Debt adjustment** | An owner-recorded, permanent movement on a rider's penalty debt — a repayment, waiver, or correction — stored alongside confirmed settlement earnings deductions while the rider's outstanding debt remains the single authoritative balance. |
| **Repayment** | A positive owner-recorded debt adjustment for cash the rider has paid outside settlement, not exceeding the rider's adjustable debt. |
| **Waiver** | A positive owner-recorded debt adjustment that forgives part or all of the rider's adjustable debt, with a mandatory reason. |
| **Correction** | A signed, non-zero owner-recorded debt adjustment with a mandatory reason and a reference to the entry, penalty, or settlement it corrects. A positive correction increases debt; a negative correction reduces only adjustable debt and never rewrites earlier facts. |
| **Reserved debt** | The exact outstanding debt set aside for recovery when a settlement is reserved and pending. It is unavailable to reductions until the settlement is confirmed or cancelled; adjustable debt is outstanding debt minus reserved debt. |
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
| **Customer-unavailable case** | The record of a rider reporting that they could not reach the customer after arriving. It keeps the arrival, call attempts, wait window, alert state, evidence status, dispute state, declaration, and outcome together for the rider and owner. |
| **Customer arrival** | The rider recording, from a fresh trusted location at the customer's delivery point, that they have reached the customer. It is required before starting the customer-unavailable wait or declaring the customer unavailable, and a repeat recording keeps the original arrival. |
| **Call attempt** | A rider tapping the customer's phone number to record that they tried to call. The system records the time and order but does not place the call; one attempt is needed to start the wait and two attempts are needed to declare. |
| **Customer-unavailable wait** | The fixed seven-minute window that starts after the rider arrives and records a first call attempt. The rider may still deliver during it, a repeat start keeps the original window, and delivery or cancellation closes the case automatically. |
| **Urgent alert** | The restaurant notification queued when the customer-unavailable wait starts. It is sent through the messaging channel when configured and consented; its status may be queued, sent, or not sent, and it never claims that the restaurant read or received it. |
| **Customer-unavailable evidence** | The private call-history screenshot the rider must upload before declaring the customer unavailable. Only the case rider and an owner admin can open it through a short-lived signed link, and the file must be a small JPEG, PNG, WebP, or AVIF image. |
| **Evidence retention** | The rule that customer-unavailable evidence is kept until seven days after the case resolves or, if a dispute was closed, seven days after the dispute closes. An open dispute pauses eligibility; when eligible, the image is deleted while the case and financial records remain. |
| **Dispute** | An owner admin flag on a customer-unavailable case that pauses evidence deletion while open and restarts the seven-day retention clock when closed. |
| **Customer-unavailable declaration** | The rider confirming the customer cannot be reached after the required arrival, wait, call attempts, and evidence are complete. It atomically cancels the order under the stage-3 customer-unavailable rules, keeps the rider's base pay, creates a pending food return with its return-leg pay, and requests the customer's refund when a captured online payment is due. |
