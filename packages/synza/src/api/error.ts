/* Define safe billing errors without loading the server runtime. */

// @lat: [[billingApi#Shared errors]]
export const errors = {
  INVALID_INPUT: { status: 400, message: "Invalid billing input." },
  UNAUTHENTICATED: { status: 401, message: "Authentication required." },
  PAYMENT_REQUIRED: { status: 402, message: "Payment required." },
  FORBIDDEN: { status: 403, message: "Billing action denied." },
  NOT_FOUND: { status: 404, message: "Billing resource not found." },
  METHOD_NOT_ALLOWED: { status: 405, message: "Method not allowed." },
  CONFLICT: { status: 409, message: "Conflicting billing state." },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, message: "Expected a JSON body." },
  INTERNAL_ERROR: { status: 500, message: "Billing could not complete the request." },
  SERVICE_UNAVAILABLE: { status: 503, message: "Billing is unavailable." },
  OUTCOME_UNKNOWN: { status: 503, message: "Billing could not confirm the outcome." },
} as const;
export type ServerErrorCode = keyof typeof errors;
export type SynzaErrorCode = ServerErrorCode | "TRANSPORT_ERROR" | "RESPONSE_ERROR";

export function isServerCode(code: unknown): code is ServerErrorCode {
  return typeof code === "string" && Object.hasOwn(errors, code);
}

export class SynzaError extends Error {
  readonly code: SynzaErrorCode;
  readonly status: number | undefined;
  constructor(code: SynzaErrorCode, receivedStatus?: number) {
    const { status, message } =
      code === "TRANSPORT_ERROR"
        ? { status: undefined, message: "Could not reach billing." }
        : code === "RESPONSE_ERROR"
          ? { status: receivedStatus, message: "Invalid billing response." }
          : errors[code];
    super(message);
    this.name = "SynzaError";
    this.code = code;
    this.status = status;
  }
}
