import { DateTime, Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeDestination } from "#internal/stripeDestination.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  type WebhookTables,
} from "#webhook/webhook.storage.ts";

import {
  paymentObservationUnknown,
  readPaymentObservationCustomer,
  samePaymentObservationCustomer,
  type PaymentObservationCustomerTables,
} from "./customerOwnership.storage.ts";
import { CardSummarySchema } from "./paymentMethod.model.ts";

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
export type PaymentMethodObservationTables = PaymentObservationCustomerTables & {
  synza_stripe_payment_method: TableProxy<PaymentMethodRow, PaymentMethodInsert> & {
    where(filter: { paymentMethodId: string }): QueryBuilder<PaymentMethodRow>;
  };
  synza_stripe_webhook_event: WebhookTables["synza_stripe_webhook_event"];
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
    if (
      receipt.kind !== "paymentMethod" ||
      receipt.paymentMethodId !== paymentMethodId ||
      receipt.type !== "payment_method.detached" ||
      !hasValidWebhookState(receipt)
    )
      return yield* Effect.fail(paymentObservationUnknown());
    if (receipt.status !== "processed") yield* decodeWebhookEventInput(receipt);
    if (receipt.accountId === identities.accountId && receipt.livemode === identities.livemode)
      return true;
  }
  return false;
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
    readonly type: string;
  } & Identities,
) {
  const initial = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const row = yield* readPaymentMethod(tx, options.tables, input.paymentMethodId);
      const receipt = yield* hasDetachReceipt(tx, options.tables, input.paymentMethodId, input);
      const terminal =
        input.type === "payment_method.detached" || receipt || row?.detachedAt != null;
      const owner =
        !terminal && input.stripeCustomerId !== null
          ? yield* readPaymentObservationCustomer(tx, options.tables, input.stripeCustomerId)
          : undefined;
      return { row, terminal, owner };
    }),
  ).pipe(Effect.mapError(billingOperationError));
  const prepared = yield* Effect.gen(function* () {
    if (initial.terminal) return { terminal: true as const };
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(paymentObservationUnknown),
    );
    if (destination.accountId !== input.accountId || destination.livemode !== input.livemode)
      return yield* Effect.fail(paymentObservationUnknown());
    const method = yield* Effect.tryPromise({
      try: () => stripe.paymentMethods.retrieve(input.paymentMethodId, {}, stripeRequestOptions),
      catch: paymentObservationUnknown,
    });
    const currentCustomerId = resourceId(method.customer);
    if (
      method.id !== input.paymentMethodId ||
      method.livemode !== destination.livemode ||
      typeof currentCustomerId !== "string" ||
      currentCustomerId.length === 0 ||
      (input.stripeCustomerId !== null && input.stripeCustomerId !== currentCustomerId) ||
      typeof method.type !== "string" ||
      method.type.length === 0 ||
      (method.type === "card" && !method.card)
    )
      return yield* Effect.fail(paymentObservationUnknown());
    const owner =
      initial.owner ??
      (yield* billingTransaction(options.db, (tx) =>
        readPaymentObservationCustomer(tx, options.tables, currentCustomerId),
      ).pipe(Effect.mapError(billingOperationError)));
    if (initial.row && initial.row.customerId !== owner.customerId)
      return yield* Effect.fail(paymentObservationUnknown());
    const projection = yield* Schema.decodeUnknownEffect(CardSummarySchema)({
      type: method.type,
      cardBrand: method.type === "card" ? method.card?.brand : null,
      cardLast4: method.type === "card" ? method.card?.last4 : null,
      cardExpMonth: method.type === "card" ? method.card?.exp_month : null,
      cardExpYear: method.type === "card" ? method.card?.exp_year : null,
    }).pipe(Effect.mapError(paymentObservationUnknown));
    if (projection.type === "card" && projection.cardBrand === null)
      return yield* Effect.fail(paymentObservationUnknown());
    return { terminal: false as const, owner, stripeCustomerId: currentCustomerId, projection };
  });
  const now = yield* DateTime.nowAsDate;
  const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const current = yield* readPaymentMethod(tx, options.tables, input.paymentMethodId);
    const terminal = yield* hasDetachReceipt(tx, options.tables, input.paymentMethodId, input);
    if (prepared.terminal || terminal || current?.detachedAt != null) {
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
    const currentOwner = yield* readPaymentObservationCustomer(
      tx,
      options.tables,
      prepared.stripeCustomerId,
    );
    if (!samePaymentObservationCustomer(prepared.owner, currentOwner))
      return yield* Effect.fail(paymentObservationUnknown());
    const values = {
      ...prepared.projection,
      customerId: prepared.owner.customerId,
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
