/**
 * Spec #225B: customer-unavailable shared constants, types and refusal copy.
 */

export const CUSTOMER_UNAVAILABLE_WAIT_MINUTES = 7;
export const CUSTOMER_UNAVAILABLE_WAIT_MS = CUSTOMER_UNAVAILABLE_WAIT_MINUTES * 60_000;
export const CUSTOMER_ARRIVAL_TOLERANCE_KM = 0.2;
export const CUSTOMER_ARRIVAL_LOCATION_MAX_AGE_MS = 60_000;
export const CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET = 'customer-unavailable-evidence';
export const CUSTOMER_UNAVAILABLE_EVIDENCE_MAX_BYTES = 10 * 1024 * 1024;
export const CUSTOMER_UNAVAILABLE_EVIDENCE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
] as const;
export const CUSTOMER_UNAVAILABLE_EVIDENCE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'avif'];
export const CUSTOMER_UNAVAILABLE_ALERT_EVENT = 'customer_unavailable_alert';
export const CUSTOMER_UNAVAILABLE_SOURCE = 'customer_unreachable';
export const CUSTOMER_UNAVAILABLE_RETENTION_DAYS = 7;

export type CustomerUnavailableAlertState = 'sent' | 'queued' | 'not_sent';

export interface CustomerUnavailableCaseSummary {
  id: string;
  status: string;
  outcome: string | null;
  wait_started_at: string;
  wait_expires_at: string;
  declared_at: string | null;
  resolved_at: string | null;
  alert_status: string | null;
  alert_state: CustomerUnavailableAlertState;
  alert_error: string | null;
  evidence_available: boolean;
  evidence_purged: boolean;
  dispute_status: string;
}

export interface CustomerUnavailableEvidenceInfo {
  available: boolean;
  purged: boolean;
  purged_at: string | null;
  uploaded_at: string | null;
  content_type: string | null;
  size: number | null;
  signed_url: string | null;
  signed_url_expires_in: number | null;
}

export interface CustomerUnavailableAttemptInfo {
  sequence: number;
  attempted_at: string;
}

export interface CustomerUnavailableAlertInfo {
  status: string | null;
  attempts: number;
  sent_at: string | null;
  provider_message_id: string | null;
  last_error: string | null;
  state: CustomerUnavailableAlertState;
}

export interface CustomerUnavailableCaseView {
  orderId: string;
  caseId: string;
  status: string;
  outcome: string | null;
  waitStartedAt: string;
  waitExpiresAt: string;
  declaredAt: string | null;
  resolvedAt: string | null;
  disputeStatus: string;
  disputeOpenedAt: string | null;
  disputeClosedAt: string | null;
  attempts: CustomerUnavailableAttemptInfo[];
  alert: CustomerUnavailableAlertInfo;
  evidence: CustomerUnavailableEvidenceInfo;
}

export function evidenceObjectPath(
  orderId: string,
  caseId: string,
  ext: string,
  uploadToken?: string,
): string {
  const filename = uploadToken ? `evidence-${uploadToken}.${ext}` : `evidence.${ext}`;
  return `customer-unavailable/${orderId}/${caseId}/${filename}`;
}

export function alertStateFor(status: string | null | undefined): CustomerUnavailableAlertState {
  if (status === 'sent') return 'sent';
  if (status === 'pending' || status === 'sending') return 'queued';
  return 'not_sent';
}

export interface CustomerUnavailableTimelineEvent {
  key: string;
  label: string;
  at: string | null;
  detail?: string;
}

export interface CustomerUnavailableFinancialOutcome {
  totalAmount: number;
  deliveryFee: number;
  refundAmount: number;
  paymentMethod: string | null;
  paymentStatus: string | null;
  refundStatus: string | null;
  refundedAmount: number | null;
  cancellationStage: number | null;
  riderEarning: number | null;
  riderBasePay: number | null;
  riderReturnPay: number | null;
  riderPeakPay: number | null;
  returnStatus: string | null;
  returnLegEarning: number | null;
  returnCreatedAt: string | null;
}

export interface CustomerUnavailableCaseReview extends CustomerUnavailableCaseView {
  attempts: CustomerUnavailableAttemptInfo[];
  timeline: CustomerUnavailableTimelineEvent[];
  financial: CustomerUnavailableFinancialOutcome;
}

export interface CustomerUnavailableCaseAlertDetail extends CustomerUnavailableAlertInfo {
  providerMessageId: string | null;
}

export function customerUnavailableRefusalMessage(reason: string | null | undefined): string {
  switch (reason) {
    case 'not_found':
      return 'Order not found';
    case 'not_assigned':
      return 'Not your order';
    case 'not_out_for_delivery':
      return 'This action is only available for an out-for-delivery order';
    case 'order_not_active':
      return 'Order is no longer active';
    case 'pickup_unverified':
      return 'Pickup must be verified first';
    case 'stale_location':
      return 'Location is stale — wait for a fresh GPS fix and try again';
    case 'location_unavailable':
      return 'Location unavailable — enable GPS and try again';
    case 'outside_tolerance':
      return 'You are not at the customer location yet';
    case 'arrival_required':
      return 'Record arrival before starting the wait';
    case 'attempt_required':
      return 'Record at least one call attempt first';
    case 'no_case':
      return 'Start the customer-unavailable wait first';
    case 'case_not_active':
      return 'This customer-unavailable case is already closed';
    case 'wait_not_elapsed':
      return 'The 7-minute wait has not elapsed yet';
    case 'attempts_required':
      return 'Record at least two call attempts before declaring';
    case 'evidence_required':
      return 'Upload the call-history screenshot before declaring';
    case 'stop_1_active':
      return 'Batch: complete stop 1 first';
    case 'batch_conflict':
      return 'Could not verify batch order. Please try again.';
    case 'invalid_type':
      return 'Invalid image type';
    case 'invalid_size':
      return 'Image too large';
    case 'invalid_path':
      return 'Invalid evidence path';
    case 'dispute_not_open':
      return 'No open dispute to close';
    default:
      return 'Customer-unavailable action could not be completed';
  }
}
