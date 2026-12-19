/* Define safe billing errors without loading the server runtime. */

// @lat: [[billingApi#Shared errors]]
export const errors = {
  INVALID_INPUT: [400, "Invalid billing input."],
  UNAUTHENTICATED: [401, "Authentication required."],
  PAYMENT_REQUIRED: [402, "Payment required."],
  FORBIDDEN: [403, "Billing action denied."],
  NOT_FOUND: [404, "Billing resource not found."],
  METHOD_NOT_ALLOWED: [405, "Method not allowed."],
  CONFLICT: [409, "Conflicting billing state."],
  UNSUPPORTED_MEDIA_TYPE: [415, "Expected a JSON body."],
  INTERNAL_ERROR: [500, "Billing could not complete the request."],
  SERVICE_UNAVAILABLE: [503, "Billing is unavailable."],
  OUTCOME_UNKNOWN: [503, "Billing could not confirm the outcome."],
} as const;
export type SynzaErrorCode = keyof typeof errors;

export class SynzaError extends Error {
  readonly code: SynzaErrorCode;
  readonly status: number;
  constructor(code: SynzaErrorCode) {
    const [status, message] = errors[code];
    super(message);
    this.name = "SynzaError";
    this.code = code;
    this.status = status;
  }
}
