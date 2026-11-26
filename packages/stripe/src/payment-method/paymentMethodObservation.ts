import { DateTime, Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import { billingTransaction, SynzaError } from "synza/effect";
import { customerRequestOptions, customerStripeClient } from "../customers/customerStripeClient.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import { CardSummarySchema, type CardSummary } from "../jazz/stripe.payloads.ts";
import { resourceId } from "../subscriptions/checkoutPurchase.storage.ts";
import { publicPurchaseError } from "../subscriptions/purchase.storage.ts";
import { WebhookProcessingInputSchema } from "../webhook/webhook.ts";
import {
  paymentObservationUnknown,
  readPaymentObservationCustomer,
  samePaymentObservationCustomer,
  type PaymentObservationCustomerTables,
} from "./paymentObservation.storage.ts";

type PaymentMethodRow = {
  id: string;
  customerId: string;
  detachedAt?: Date | null | undefined;
  observationRevision?: string | null | undefined;
};
type PaymentMethodInsert = {
  customerId: string;
  paymentMethodId: string;
  type: string;
  cardBrand?: string | null | undefined;
  cardLast4?: string | null | undefined;
  cardExpMonth?: number | null | undefined;
  cardExpYear?: number | null | undefined;
  detachedAt?: Date | null | undefined;
  observationRevision?: string | null | undefined;
  recordedAt: Date;
  updatedAt: Date;
  syncedAt?: Date | null | undefined;
};
type Receipt = {
  id: string;
  eventId: string;
  type: string;
  paymentMethodId?: string | null | undefined;
  processingInput: unknown;
};
export type PaymentMethodObservationTables = PaymentObservationCustomerTables & {
  synza_stripe_payment_method: TableProxy<PaymentMethodRow, PaymentMethodInsert> & {
    where(filter: { paymentMethodId: string }): QueryBuilder<PaymentMethodRow>;
  };
  synza_stripe_webhook_event: TableProxy<Receipt, unknown> & {
    where(filter: { paymentMethodId: string; type: string }): QueryBuilder<Receipt>;
  };
};

type Identities = {
  readonly stripeCustomerId: string | null;
  readonly accountId: string;
  readonly livemode: boolean;
};

export class PaymentMethodObservationChanged extends SynzaError {
  constructor() {
    super({ code: "CONFLICT", message: "Payment method preparation changed." });
  }
}

export const retryPaymentMethodObservation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      times: 2,
      while: (error) => error instanceof PaymentMethodObservationChanged,
    }),
  );

const readPaymentMethod = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaymentMethodObservationTables,
  paymentMethodId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_payment_method.where({ paymentMethodId }));
  if (rows.length > 1) return yield* Effect.fail(paymentObservationUnknown());
  return rows[0];
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Receipt is terminal evidence even while pending or blocked, and outlives Customer removal.
const hasDetachReceipt = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaymentMethodObservationTables,
  paymentMethodId: string,
  identities: Identities,
) {
  const receipts = yield* tx.all(
    tables.synza_stripe_webhook_event.where({
      paymentMethodId,
      type: "payment_method.detached",
    }),
  );
  for (const receipt of receipts) {
    const input = yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema, {
      onExcessProperty: "error",
    })(receipt.processingInput).pipe(Effect.mapError(paymentObservationUnknown));
    if (
      input.kind !== "paymentMethod" ||
      !input.detached ||
      receipt.paymentMethodId !== paymentMethodId ||
      input.paymentMethodId !== paymentMethodId ||
      receipt.eventId !== input.webhookIdentities.eventId ||
      receipt.type !== input.webhookIdentities.type ||
      input.webhookIdentities.accountId !== identities.accountId ||
      input.webhookIdentities.livemode !== identities.livemode
    )
      return yield* Effect.fail(paymentObservationUnknown());
  }
  return receipts.length > 0;
});

const sameRevision = (left: PaymentMethodRow | undefined, right: PaymentMethodRow | undefined) =>
  left?.id === right?.id &&
  left?.customerId === right?.customerId &&
  (left?.observationRevision ?? null) === (right?.observationRevision ?? null);

export const preparePaymentMethodObservation = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: PaymentMethodObservationTables;
    readonly apiKey: string;
    readonly stripeConfig?: Stripe.StripeConfig | undefined;
  },
  input: {
    readonly paymentMethodId: string;
    readonly detached: boolean;
    readonly webhookIdentities: Identities;
  },
) {
  const initial = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const row = yield* readPaymentMethod(tx, options.tables, input.paymentMethodId);
      const receipt = yield* hasDetachReceipt(
        tx,
        options.tables,
        input.paymentMethodId,
        input.webhookIdentities,
      );
      const terminal = input.detached || receipt || row?.detachedAt != null;
      const owner =
        !terminal && input.webhookIdentities.stripeCustomerId !== null
          ? yield* readPaymentObservationCustomer(
              tx,
              options.tables,
              input.webhookIdentities.stripeCustomerId,
            )
          : undefined;
      return { row, terminal, owner };
    }),
  ).pipe(Effect.mapError(publicPurchaseError));
  let projection: CardSummary | undefined;
  let stripeCustomerId: string | undefined;
  let owner = initial.owner;
  if (!initial.terminal) {
    const stripe = yield* customerStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, customerRequestOptions).pipe(
      Effect.mapError(paymentObservationUnknown),
    );
    if (
      destination.accountId !== input.webhookIdentities.accountId ||
      destination.livemode !== input.webhookIdentities.livemode
    )
      return yield* Effect.fail(paymentObservationUnknown());
    const method = yield* Effect.tryPromise({
      try: () => stripe.paymentMethods.retrieve(input.paymentMethodId, {}, customerRequestOptions),
      catch: paymentObservationUnknown,
    });
    const currentCustomerId = resourceId(method.customer);
    if (
      method.id !== input.paymentMethodId ||
      method.livemode !== destination.livemode ||
      typeof currentCustomerId !== "string" ||
      currentCustomerId.length === 0 ||
      (input.webhookIdentities.stripeCustomerId !== null &&
        input.webhookIdentities.stripeCustomerId !== currentCustomerId) ||
      typeof method.type !== "string" ||
      method.type.length === 0 ||
      (method.type === "card" && !method.card)
    )
      return yield* Effect.fail(paymentObservationUnknown());
    stripeCustomerId = currentCustomerId;
    if (!owner)
      owner = yield* billingTransaction(options.db, (tx) =>
        readPaymentObservationCustomer(tx, options.tables, currentCustomerId),
      ).pipe(Effect.mapError(publicPurchaseError));
    if (initial.row && initial.row.customerId !== owner.customerId)
      return yield* Effect.fail(paymentObservationUnknown());
    projection = yield* Schema.decodeUnknownEffect(CardSummarySchema)({
      type: method.type,
      cardBrand: method.type === "card" ? method.card?.brand : null,
      cardLast4: method.type === "card" ? method.card?.last4 : null,
      cardExpMonth: method.type === "card" ? method.card?.exp_month : null,
      cardExpYear: method.type === "card" ? method.card?.exp_year : null,
    }).pipe(Effect.mapError(paymentObservationUnknown));
    if (projection.type === "card" && projection.cardBrand === null)
      return yield* Effect.fail(paymentObservationUnknown());
  }
  const now = yield* DateTime.nowAsDate;
  const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const current = yield* readPaymentMethod(tx, options.tables, input.paymentMethodId);
    const terminal = yield* hasDetachReceipt(
      tx,
      options.tables,
      input.paymentMethodId,
      input.webhookIdentities,
    );
    if (initial.terminal || terminal || current?.detachedAt != null) {
      // Signed detachment needs no live Customer and never creates an association.
      if (current && current.detachedAt == null)
        yield* tx.update(options.tables.synza_stripe_payment_method, current.id, {
          detachedAt: now,
          observationRevision: crypto.randomUUID(),
          updatedAt: now,
          syncedAt: now,
        });
      return;
    }
    if (!sameRevision(initial.row, current))
      return yield* Effect.fail(new PaymentMethodObservationChanged());
    if (!owner || !stripeCustomerId || !projection)
      return yield* Effect.fail(paymentObservationUnknown());
    const currentOwner = yield* readPaymentObservationCustomer(
      tx,
      options.tables,
      stripeCustomerId,
    );
    if (!samePaymentObservationCustomer(owner, currentOwner))
      return yield* Effect.fail(paymentObservationUnknown());
    const values = {
      ...projection,
      customerId: owner.customerId,
      paymentMethodId: input.paymentMethodId,
      observationRevision: crypto.randomUUID(),
      updatedAt: now,
      syncedAt: now,
    };
    if (current) yield* tx.update(options.tables.synza_stripe_payment_method, current.id, values);
    else
      yield* tx.insert(options.tables.synza_stripe_payment_method, {
        ...values,
        detachedAt: null,
        recordedAt: now,
      });
  });
  return { accept };
});
