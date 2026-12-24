/* Distinguish invalid Stripe responses from failed resource reads. */
import { Data, Effect, Predicate, Redacted } from "effect";
import Stripe from "stripe";

import { stripeError } from "./protocol.ts";

// @lat: [[boundaries#Failures and diagnostics]]
export function read<A>(resourceId: string, operation: string, request: () => PromiseLike<A>) {
  return Effect.tryPromise({
    try: request,
    catch(failure) {
      const cause = stripeError(failure);
      // Stripe wraps JSON parse failures in StripeAPIError. The exception can contain the raw body.
      if (
        cause instanceof Stripe.errors.StripeAPIError &&
        Predicate.hasProperty(cause.raw, "exception") &&
        cause.raw.exception instanceof SyntaxError
      )
        return new InvalidStripeResponse({
          resourceId,
          field: "JSON",
          cause: Redacted.make(cause),
        });
      return new StripeReadFailed({ operation, resourceId, cause: Redacted.make(cause) });
    },
  });
}

export function validPage(page: { object: string; data: unknown; has_more: boolean }) {
  return page?.object === "list" && Array.isArray(page.data) && typeof page.has_more === "boolean";
}

export function validId(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]+$/.test(value) && !value.includes("_secret_");
}

// @lat: [[billingApi#Shared representations]]
export function paymentUrl(value: unknown) {
  if (typeof value !== "string" || !/^https:\/\//i.test(value) || /[\s\\]|_secret_/i.test(value))
    return null;
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url.href : null;
}

export function id(value: string | { id: string } | null) {
  return typeof value === "string" ? value : (value?.id ?? null);
}

export function referenceId(value: unknown) {
  const key = Predicate.isObject(value) ? value.id : value;
  return typeof key === "string" ? key : undefined;
}

export class InvalidStripeResponse extends Data.TaggedError("InvalidStripeResponse")<{
  resourceId: string;
  field: string;
  cause?: Redacted.Redacted<Stripe.errors.StripeAPIError>;
}> {}

class StripeReadFailed extends Data.TaggedError("StripeReadFailed")<{
  resourceId: string;
  operation: string;
  cause: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}

export const invalidResponse = (resourceId: string, field: string) =>
  new InvalidStripeResponse({ resourceId, field });
