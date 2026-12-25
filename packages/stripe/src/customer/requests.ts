/* Synchronize Stripe Customers, open billing management and confirm deletion. */
import { Data, Effect, Redacted, Result, Schema } from "effect";
import type Stripe from "stripe";

import { options, stripeError } from "#setup/protocol.ts";
import { paymentUrl, validId } from "#setup/read.ts";

// @lat: [[openCustomerPortal#Failures and retries]]
export const openPortal = Effect.fnUntraced(function* (
  client: Stripe,
  customer: string,
  returnUrl: string,
) {
  const session = yield* Effect.tryPromise({
    try: () => client.billingPortal.sessions.create({ customer, return_url: returnUrl }, options),
    catch: (cause) => {
      const error = stripeError(cause);
      const details = { cause: Redacted.make(error) };
      return [400, 401, 403, 404].some((status) => status === error.statusCode) &&
        error.type !== "StripeIdempotencyError"
        ? new PortalUnavailable(details)
        : new OutcomeUnknown(details);
    },
  });
  if (
    session?.object !== "billing_portal.session" ||
    !validId(session.id) ||
    session.customer !== customer ||
    session.return_url !== returnUrl
  )
    return yield* new OutcomeUnknown({});
  const url = paymentUrl(session.url);
  if (!url) return yield* new OutcomeUnknown({});
  return url;
});

// @lat: [[stripe#Customer synchronization]]
export const synchronize = Effect.fnUntraced(function* (
  client: Stripe,
  customer: {
    readonly id: string;
    readonly email: string | null;
    readonly name: string | null;
    readonly metadata: unknown;
  },
  stripeCustomerId: string | null,
) {
  const { id, email, name, metadata } = customer;
  const entries = yield* decodeMetadata(metadata === null ? {} : metadata).pipe(
    Effect.mapError(
      () =>
        new InvalidMetadata({ customerId: id, message: "Use a record of string metadata values." }),
    ),
  );
  const invalid = invalidMetadataKey(id, entries);
  if (invalid) return yield* invalid;
  const fields = { email: email ?? "", name: name ?? "" };
  const result = yield* Effect.tryPromise({
    try: () =>
      stripeCustomerId === null
        ? client.customers.create(
            { ...fields, metadata: { ...entries, synza_customer_id: id } },
            options,
          )
        : client.customers.update(stripeCustomerId, { ...fields, metadata: entries }, options),
    catch: (cause) => new OutcomeUnknown({ cause: Redacted.make(stripeError(cause)) }),
  });
  if (
    result.object !== "customer" ||
    result.deleted ||
    typeof result.id !== "string" ||
    !result.id.trim() ||
    (stripeCustomerId === null
      ? result.metadata?.synza_customer_id !== id
      : result.id !== stripeCustomerId)
  ) {
    return yield* new OutcomeUnknown({});
  }
  return result.id;
});

// @lat: [[stripe#Customer deletion]]
export const remove = Effect.fnUntraced(function* (client: Stripe, stripeCustomerId: string) {
  const deletion = yield* Effect.result(
    Effect.tryPromise({
      try: () => client.customers.del(stripeCustomerId, {}, options),
      catch: stripeError,
    }),
  );
  if (Result.isSuccess(deletion)) {
    if (confirmedDeletion(deletion.success, stripeCustomerId)) return;
    return yield* new OutcomeUnknown({});
  }
  const verification = yield* Effect.result(
    Effect.tryPromise({
      try: () => client.customers.retrieve(stripeCustomerId, {}, options),
      catch: stripeError,
    }),
  );
  if (Result.isSuccess(verification)) {
    if (confirmedDeletion(verification.success, stripeCustomerId)) return;
    return yield* new OutcomeUnknown({ cause: Redacted.make(deletion.failure) });
  }
  if (missingCustomer(verification.failure)) return;
  return yield* new OutcomeUnknown({
    cause: Redacted.make(
      new AggregateError(
        [deletion.failure, verification.failure],
        "Customer deletion and verification failed",
      ),
    ),
  });
});

function invalidMetadataKey(customerId: string, entries: Readonly<Record<string, string>>) {
  for (const key of Object.keys(entries)) {
    if (key.startsWith("synza_"))
      return new InvalidMetadata({
        customerId,
        message: `Rename metadata key ${JSON.stringify(key)}. The synza_ prefix is reserved.`,
      });
    if (!key || key.includes("[") || key.includes("]"))
      return new InvalidMetadata({
        customerId,
        message: `Replace metadata key ${JSON.stringify(key)} with a nonempty key without square brackets.`,
      });
  }
}

function confirmedDeletion(result: Stripe.Customer | Stripe.DeletedCustomer, id: string) {
  return result.object === "customer" && result.id === id && result.deleted === true;
}

function missingCustomer(error: Stripe.errors.StripeError) {
  return (
    error.statusCode === 404 &&
    error.code === "resource_missing" &&
    (error.param === "id" || error.param === "customer")
  );
}

const decodeMetadata = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.String));

class InvalidMetadata extends Data.TaggedError("InvalidMetadata")<{
  customerId: string;
  message: string;
}> {}
class PortalUnavailable extends Data.TaggedError("PortalUnavailable")<{
  cause: Redacted.Redacted<unknown>;
}> {}
export class OutcomeUnknown extends Data.TaggedError("StripeCustomerOutcomeUnknown")<{
  cause?: Redacted.Redacted<unknown>;
}> {}
