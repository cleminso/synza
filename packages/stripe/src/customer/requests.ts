import { Data, Effect, Result, Schema } from "effect";
import Stripe from "stripe";

class InvalidMetadata extends Data.TaggedError("INVALID_INPUT")<{
  customerId: string;
  message: string;
}> {}
class OutcomeUnknown extends Data.TaggedError("OUTCOME_UNKNOWN")<{ cause?: unknown }> {}

// @lat: [[stripe#Integration scope and API version]]
const options = {
  apiVersion: "2026-11-18.endive",
  maxNetworkRetries: 1,
} satisfies Stripe.RequestOptions;

const decodeMetadata = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.String));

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
  for (const key of Object.keys(entries)) {
    if (key.startsWith("synza_")) {
      return yield* new InvalidMetadata({
        customerId: id,
        message: `Rename metadata key ${JSON.stringify(key)}. The synza_ prefix is reserved.`,
      });
    }
    if (!key || key.includes("[") || key.includes("]")) {
      return yield* new InvalidMetadata({
        customerId: id,
        message: `Replace metadata key ${JSON.stringify(key)} with a nonempty key without square brackets.`,
      });
    }
  }
  const fields = { email: email ?? "", name: name ?? "" };
  const result = yield* Effect.tryPromise({
    try: () =>
      stripeCustomerId === null
        ? client.customers.create(
            { ...fields, metadata: { ...entries, synza_customer_id: id } },
            options,
          )
        : client.customers.update(stripeCustomerId, { ...fields, metadata: entries }, options),
    catch: (cause) => new OutcomeUnknown({ cause }),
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

function missingCustomer(error: unknown) {
  return (
    error instanceof Stripe.errors.StripeError &&
    error.statusCode === 404 &&
    error.code === "resource_missing" &&
    (error.param === "id" || error.param === "customer")
  );
}

// @lat: [[stripe#Customer deletion]]
export const remove = Effect.fnUntraced(function* (client: Stripe, stripeCustomerId: string) {
  const deletion = yield* Effect.result(
    Effect.tryPromise(() => client.customers.del(stripeCustomerId, {}, options)),
  );
  let result: Stripe.Customer | Stripe.DeletedCustomer;
  if (Result.isFailure(deletion)) {
    const verification = yield* Effect.result(
      Effect.tryPromise(() => client.customers.retrieve(stripeCustomerId, {}, options)),
    );
    if (Result.isFailure(verification)) {
      const { cause } = verification.failure;
      if (missingCustomer(cause)) return;
      return yield* new OutcomeUnknown({
        cause: new AggregateError(
          [deletion.failure.cause, cause],
          "Customer deletion and verification failed",
        ),
      });
    }
    result = verification.success;
  } else {
    result = deletion.success;
  }
  if (result.object !== "customer" || result.id !== stripeCustomerId || result.deleted !== true) {
    return yield* new OutcomeUnknown({
      cause: Result.isFailure(deletion) ? deletion.failure.cause : undefined,
    });
  }
});
