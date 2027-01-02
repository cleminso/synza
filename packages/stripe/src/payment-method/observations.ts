/* Project verified Stripe snapshots for Customer display only. */
import { Array, Data, Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { countIds } from "synza/provider";

import { stripeCustomerOwner } from "#customer/provider.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";
import { id, validId } from "#setup/read.ts";
import { hasDetachmentReceipt, processWebhook } from "#webhook/processing.ts";
import { invalidResource } from "#webhook/verification.ts";
import type { Delivery } from "#webhook/verification.ts";

type Tables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_stripe_customer"
  | "synza_stripe_payment_method"
  | "synza_stripe_webhook_event"
>;

// @lat: [[customer#List payment methods]]
export const paymentMethods = Effect.fnUntraced(function* (
  tables: Tables,
  tx: JazzTransaction,
  synzaCustomerId: string,
  limit: number,
  offset: number,
) {
  const methods = tables.synza_stripe_payment_method.where({ synzaCustomerId });
  const total = yield* countIds(tx, methods.select("id"));
  if (!total) return { data: [], total };
  const links = yield* tx.all(
    tables.synza_stripe_customer
      .where({ synzaCustomerId })
      .select("observedDefaultStripePaymentMethodId")
      .limit(2),
  );
  if (links.length > 1) return yield* new PaymentMethodConflict();
  if (offset >= total) return { data: [], total };
  const rows = yield* tx.all(
    methods
      .orderBy("stripePaymentMethodId", "asc")
      .select("stripePaymentMethodId", "type", "brand", "last4", "expMonth", "expYear")
      .offset(offset)
      .limit(Math.min(limit, total - offset)),
  );
  const data = rows.map((row) => ({
    paymentMethodId: row.stripePaymentMethodId,
    type: row.type,
    isDefault: row.stripePaymentMethodId === links[0]?.observedDefaultStripePaymentMethodId,
    cardBrand: row.brand,
    cardLast4: row.last4,
    cardExpMonth: row.expMonth,
    cardExpYear: row.expYear,
  }));
  return { data, total };
});

// @lat: [[customer#Observe saved payment methods]]
export const methodEvent = ({ db, tables }: StripeContext, event: Delivery, resourceId: string) =>
  processWebhook(db, tables, event, resourceId, (tx) => {
    if (event.type === "customer.updated") return observePreference(tx, tables, event, resourceId);
    if (event.type === "payment_method.detached") return detachMethod(tx, tables, resourceId);
    return observeMethod(tx, tables, event);
  }).pipe(Effect.asVoid);

const observePreference = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  event: Delivery,
  stripeCustomerId: string,
) {
  const observedAt = new Date(event.created * 1000);
  const customer = yield* decodePreference(event.data.object).pipe(
    Effect.mapError(invalidResource(event.id)),
  );
  const preference = customer.invoice_settings?.default_payment_method;
  if (preference === undefined) return;
  const owner = yield* stripeCustomerOwner(tx, tables, stripeCustomerId);
  if (Option.isNone(owner)) return;
  const { mappingId, preferenceObservedAt } = owner.value;
  if (preferenceObservedAt && preferenceObservedAt > observedAt) return;
  const observedDefaultStripePaymentMethodId = id(preference);
  if (observedDefaultStripePaymentMethodId)
    yield* ownedMethod(tx, tables, owner.value.customer.id, observedDefaultStripePaymentMethodId);
  yield* tx.update(tables.synza_stripe_customer, mappingId, {
    observedDefaultStripePaymentMethodId,
    preferenceObservedAt: observedAt,
  });
});

// @lat: [[webhookProcessing#Retention and removal]]
const detachMethod = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  stripePaymentMethodId: string,
) {
  const methods = tables.synza_stripe_payment_method;
  const rows = yield* tx.all(methods.where({ stripePaymentMethodId }).select("id"));
  for (const row of rows) yield* tx.delete(methods, row.id);
});

// @lat: [[customer#Observe saved payment methods]]
const observeMethod = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  event: Delivery,
) {
  const method = yield* decodeMethod(event.data.object).pipe(
    Effect.mapError(invalidResource(event.id)),
  );
  if (!method.customer) return;
  const detached = yield* hasDetachmentReceipt(tx, tables, method.id);
  if (detached) return;
  const owner = yield* stripeCustomerOwner(tx, tables, method.customer);
  if (Option.isNone(owner)) return;
  const synzaCustomerId = owner.value.customer.id;
  const observedAt = new Date(event.created * 1000);
  const methods = tables.synza_stripe_payment_method;
  const existing = yield* ownedMethod(tx, tables, synzaCustomerId, method.id);
  if (Option.isSome(existing)) {
    if (existing.value.type !== method.type) return yield* new PaymentMethodConflict();
    if (existing.value.observedAt > observedAt) return;
  }
  const card = method.type === "card" ? method.card : null;
  const fields = {
    observedAt,
    brand: card?.brand ?? null,
    last4: card?.last4 ?? null,
    expMonth: card?.exp_month ?? null,
    expYear: card?.exp_year ?? null,
  };
  if (Option.isSome(existing)) yield* tx.update(methods, existing.value.id, fields);
  else
    yield* tx.insert(methods, {
      synzaCustomerId,
      stripePaymentMethodId: method.id,
      type: method.type,
      ...fields,
    });
});

const ownedMethod = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  synzaCustomerId: string,
  stripePaymentMethodId: string,
) {
  const rows = yield* tx.all(
    tables.synza_stripe_payment_method
      .where({ stripePaymentMethodId })
      .select("id", "synzaCustomerId", "type", "observedAt")
      .limit(2),
  );
  const existing = Array.head(rows);
  if (
    rows.length > 1 ||
    (Option.isSome(existing) && existing.value.synzaCustomerId !== synzaCustomerId)
  )
    return yield* new PaymentMethodConflict();
  return existing;
});

const identifier = Schema.String.check(Schema.makeFilter(validId));
const decodePreference = Schema.decodeUnknownEffect(
  Schema.Struct({
    invoice_settings: Schema.optionalKey(
      Schema.Struct({
        default_payment_method: Schema.optionalKey(
          Schema.NullOr(Schema.Union([identifier, Schema.Struct({ id: identifier })])),
        ),
      }),
    ),
  }),
);
const decodeMethod = Schema.decodeUnknownEffect(
  Schema.Struct({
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
  }),
);
class PaymentMethodConflict extends Data.TaggedError("PaymentMethodConflict") {}
