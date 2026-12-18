/* Keep Customer instruments, the reusable default and terminal detachment in Jazz. */
import { Data, Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { BillingReads } from "synza/provider";

import { stripeCustomerOwner } from "#customer/provider.ts";
import type { StripeContext } from "#setup/context.ts";
import { options } from "#setup/protocol.ts";
import { invalidResponse, read, validId } from "#setup/read.ts";
import { processWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

type Tables = StripeContext["tables"];

// @lat: [[paymentMethod#List payment methods]]
export const paymentMethods = Effect.fnUntraced(function* (
  tables: Tables,
  tx: JazzTransaction,
  customerId: string,
) {
  const rows = yield* tx.all(
    tables.synza_stripe_payment_method
      .where({ customerId })
      .orderBy("stripePaymentMethodId", "asc"),
  );
  return rows.map((row) => ({
    paymentMethodId: row.stripePaymentMethodId,
    type: row.type,
    isDefault: row.isDefault,
    cardBrand: row.brand,
    cardLast4: row.last4,
    cardExpMonth: row.expMonth,
    cardExpYear: row.expYear,
  }));
});

// @lat: [[paymentMethod#Synchronize saved payment methods]]
export const methodEvent = (
  ctx: StripeContext,
  event: Delivery,
  resource: { object: "payment_method"; id: string },
) =>
  processWebhook(ctx.db, ctx.tables, event, resource, (tx) =>
    Effect.gen(function* () {
      const { tables } = ctx;
      if (event.type === "payment_method.detached") {
        const methods = tables.synza_stripe_payment_method;
        for (const row of yield* tx.all(methods.where({ stripePaymentMethodId: resource.id })))
          yield* tx.delete(methods, row.id);
        return;
      }
      const method = yield* decodeMethod(event.data.object);
      if (yield* detached(tx, tables, method.id)) return;
      if (!method.customer) return yield* new PaymentMethodConflict();
      const owner = yield* stripeCustomerOwner(tx, tables, method.customer);
      if (Option.isNone(owner)) return yield* new PaymentMethodConflict();
      yield* saveMethod(tx, tables, owner.value.customerId, method);
    }),
  ).pipe(Effect.asVoid);

// @lat: [[paymentMethod#Synchronize saved payment methods]]
export const checkoutMethod = Effect.fnUntraced(function* (
  stripe: Stripe,
  sub: Stripe.Subscription,
  customer: string,
) {
  const ref = sub.default_payment_method;
  if (ref == null) return;
  if (typeof ref === "string" && !validId(ref))
    return yield* invalidResponse(sub.id, "default_payment_method");
  const value =
    typeof ref === "string"
      ? yield* read(ref, "Subscription default", () =>
          stripe.paymentMethods.retrieve(ref, {}, options),
        )
      : ref;
  const method = yield* decodeMethod(value);
  if (typeof ref === "string" && method.id !== ref)
    return yield* invalidResponse(ref, "payment method identity");
  if (method.customer === null) return;
  if (method.customer !== customer) return yield* new PaymentMethodConflict();
  return method;
});

// @lat: [[paymentMethod#Synchronize saved payment methods]]
export const saveCheckoutMethod = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  customerId: string,
  method: PaymentMethod,
) {
  if (yield* detached(tx, tables, method.id)) return;
  const promote = method.type === "card" && !(yield* defaultCard(tx, tables, customerId));
  yield* saveMethod(tx, tables, customerId, method, promote);
});

const detached = (tx: JazzTransaction, tables: Tables, stripeResourceId: string) =>
  Effect.map(
    tx.one(
      tables.synza_stripe_webhook_event.where({
        stripeResourceId,
        eventType: "payment_method.detached",
        status: "processed",
      }),
    ),
    Option.isSome,
  );

const saveMethod = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  customerId: string,
  method: PaymentMethod,
  promote = false,
) {
  const methods = tables.synza_stripe_payment_method;
  const rows = yield* tx.all(methods.where({ stripePaymentMethodId: method.id }));
  const [existing] = rows;
  if (
    rows.length > 1 ||
    (existing && (existing.customerId !== customerId || existing.type !== method.type))
  )
    return yield* new PaymentMethodConflict();
  const card = method.type === "card" ? method.card : null;
  const fields = {
    ...(promote && { isDefault: true }),
    brand: card?.brand ?? null,
    last4: card?.last4 ?? null,
    expMonth: card?.exp_month ?? null,
    expYear: card?.exp_year ?? null,
  };
  if (existing) yield* tx.update(methods, existing.id, fields);
  else
    yield* tx.insert(methods, {
      customerId,
      stripePaymentMethodId: method.id,
      type: method.type,
      ...fields,
    });
});

export const defaultCard = Effect.fnUntraced(function* (
  db: BillingReads,
  tables: Tables,
  customerId: string,
) {
  const cards = yield* db.all(
    tables.synza_stripe_payment_method.where({ customerId, isDefault: true }),
  );
  const [card] = cards;
  if (cards.length > 1 || (card && card.type !== "card")) return yield* new PaymentMethodConflict();
  return card?.stripePaymentMethodId;
});

const identifier = Schema.String.check(Schema.makeFilter(validId));
const methodSchema = Schema.Struct({
  object: Schema.Literal("payment_method"),
  id: identifier,
  type: identifier,
  customer: Schema.NullOr(identifier),
  card: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        brand: Schema.NonEmptyString,
        last4: Schema.String.check(Schema.isPattern(/^\d{4}$/)),
        exp_month: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
        exp_year: Schema.Int,
      }),
    ),
  ),
});
export type PaymentMethod = typeof methodSchema.Type;
const decodeMethod = Schema.decodeUnknownEffect(methodSchema);
export class PaymentMethodConflict extends Data.TaggedError("PaymentMethodConflict") {}
