import { Data, Option, Schema } from "effect";

export class PurchaseError extends Data.TaggedError("PurchaseError")<{
  readonly code:
    | "INVALID_INPUT"
    | "NOT_FOUND"
    | "FORBIDDEN"
    | "CONFLICT"
    | "OUTCOME_UNKNOWN"
    | "INTERNAL_ERROR"
    | "SERVICE_UNAVAILABLE";
  readonly message: string;
}> {}

export type PurchaseInput = {
  readonly customerId: string;
  readonly planId: string;
  readonly requestKey?: string | undefined;
  readonly successUrl: string;
  readonly cancelUrl: string;
};

// @lat: [[billingApi#Billing interaction results]]
export type SubscribeResult = {
  readonly status: "accepted" | "scheduled" | "interaction_required" | "pending";
  readonly paymentUrl: string | null;
  readonly requiredAction?:
    | { readonly type: string; readonly paymentIntentId?: string | undefined }
    | null
    | undefined;
  readonly invoice?:
    | {
        readonly currency: string;
        readonly hostedUrl: string | null;
        readonly providerInvoiceId: string;
        readonly status: string | null;
        readonly totalAmount: number;
      }
    | undefined;
};

const decodeUrl = Schema.decodeUnknownOption(Schema.URLFromString);

// @lat: [[billingApi#Return destinations]]
// Check raw text before URL parsing can discard controls or normalize backslashes.
function absoluteDestination(value: string): URL {
  if (value.trim() !== value || /[\p{Cc}\\]/u.test(value)) {
    throw new PurchaseError({ code: "INVALID_INPUT", message: "Invalid return destination." });
  }
  const parsed = decodeUrl(value);
  if (Option.isNone(parsed)) {
    throw new PurchaseError({ code: "INVALID_INPUT", message: "An absolute URL is required." });
  }
  const url = parsed.value;
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (
    url.username !== "" ||
    url.password !== "" ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  ) {
    throw new PurchaseError({ code: "INVALID_INPUT", message: "Invalid return destination." });
  }
  return url;
}

/** Policy is immutable request data, not a host callback repeated by transaction retries. */
export function captureDestinations(
  input: Pick<PurchaseInput, "successUrl" | "cancelUrl">,
  returnUrlBase: string | undefined,
  approvedReturnOrigins: readonly string[],
) {
  const base =
    returnUrlBase === undefined
      ? undefined
      : approveDestination(returnUrlBase, approvedReturnOrigins);
  return resolveDestinations(input, base, approvedReturnOrigins);
}

function approveDestination(value: string, approvedReturnOrigins: readonly string[]) {
  const url = absoluteDestination(value);
  if (!approvedReturnOrigins.includes(url.origin)) {
    throw new PurchaseError({
      code: "FORBIDDEN",
      message: "Return destination is not approved.",
    });
  }
  return url.href;
}

// @lat: [[billingApi#Return destinations]]
// Replay authorizes resolved destinations. An unused captured base is not a destination.
export function resolveDestinations(
  input: Pick<PurchaseInput, "successUrl" | "cancelUrl">,
  returnUrlBase: string | undefined,
  approvedReturnOrigins: readonly string[],
) {
  const resolve = (value: string) => {
    if (value.trim() !== value || /[\p{Cc}\\]/u.test(value) || value.startsWith("//")) {
      throw new PurchaseError({ code: "INVALID_INPUT", message: "Invalid return destination." });
    }
    if (value.startsWith("/")) {
      if (returnUrlBase === undefined) {
        throw new PurchaseError({ code: "INVALID_INPUT", message: "A frontend base is required." });
      }
      return approveDestination(
        new URL(value, absoluteDestination(returnUrlBase)).href,
        approvedReturnOrigins,
      );
    }
    return approveDestination(value, approvedReturnOrigins);
  };
  return {
    ...(returnUrlBase === undefined ? {} : { returnUrlBase }),
    successUrl: resolve(input.successUrl),
    cancelUrl: resolve(input.cancelUrl),
  };
}
