import { DateTime, Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import { billingTransaction, SynzaError } from "synza/effect";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import { resourceId } from "../internal/stripeResource.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import {
  paymentObservationUnknown,
  readPaymentObservationCustomer,
  samePaymentObservationCustomer,
  type PaymentObservationCustomerTables,
} from "./customerOwnership.storage.ts";

type Operation = {
  id: string;
  customerId: string;
  subscriptionId: string | null;
  paymentDefaultRevision?: string | null | undefined;
};
export type PaymentDefaultTables = PaymentObservationCustomerTables & {
  synza_stripe_subscription: TableProxy<
    Operation,
    {
      defaultPaymentMethodId?: string | null | undefined;
      paymentDefaultRevision?: string | null | undefined;
      updatedAt?: Date | undefined;
      syncedAt?: Date | null | undefined;
    }
  > & {
    where(filter: { subscriptionId: string }): QueryBuilder<Operation>;
  };
};

export class PaymentDefaultObservationChanged extends SynzaError {
  constructor() {
    super({ code: "CONFLICT", message: "Payment default preparation changed." });
  }
}

export const retryPaymentDefaultObservation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      times: 2,
      while: (error) => error instanceof PaymentDefaultObservationChanged,
    }),
  );

const readTargets = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaymentDefaultTables,
  subscriptionId: string | null,
  customerId: string,
) {
  if (subscriptionId === null) return [];
  const rows = yield* tx.all(tables.synza_stripe_subscription.where({ subscriptionId }));
  if (rows.some((row) => row.customerId !== customerId || row.subscriptionId !== subscriptionId))
    return yield* Effect.fail(paymentObservationUnknown());
  return rows;
});

const sameTargets = (left: readonly Operation[], right: readonly Operation[]) =>
  left.length === right.length &&
  left.every((expected) =>
    right.some(
      (actual) =>
        actual.id === expected.id &&
        actual.customerId === expected.customerId &&
        actual.subscriptionId === expected.subscriptionId &&
        (actual.paymentDefaultRevision ?? null) === (expected.paymentDefaultRevision ?? null),
    ),
  );

// @lat: [[stripeSchema#Stripe tables#Saved payment method]]
// Customer invoice defaults and Subscription defaults are distinct provider facts.
export const preparePaymentDefaultObservation = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: PaymentDefaultTables;
    readonly apiKey: string;
    readonly stripeConfig?: Stripe.StripeConfig | undefined;
  },
  input: {
    readonly resource: "customer" | "subscription";
    readonly subscriptionId: string | null;
    readonly webhookIdentities: {
      readonly stripeCustomerId: string;
      readonly accountId: string;
      readonly livemode: boolean;
    };
  },
) {
  if ((input.resource === "subscription") !== (input.subscriptionId !== null))
    return yield* Effect.fail(paymentObservationUnknown());
  // Capture revisions and complete target membership before any provider read.
  const initial = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const owner = yield* readPaymentObservationCustomer(
        tx,
        options.tables,
        input.webhookIdentities.stripeCustomerId,
      );
      const targets = yield* readTargets(
        tx,
        options.tables,
        input.subscriptionId,
        owner.customerId,
      );
      return { owner, targets };
    }),
  ).pipe(Effect.mapError(billingOperationError));
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(paymentObservationUnknown),
  );
  if (
    destination.accountId !== input.webhookIdentities.accountId ||
    destination.livemode !== input.webhookIdentities.livemode
  )
    return yield* Effect.fail(paymentObservationUnknown());
  const value = yield* Effect.gen(function* () {
    if (input.resource === "customer") {
      const customer = yield* Effect.tryPromise({
        try: () =>
          stripe.customers.retrieve(
            input.webhookIdentities.stripeCustomerId,
            {},
            stripeRequestOptions,
          ),
        catch: paymentObservationUnknown,
      });
      if (
        customer.deleted ||
        customer.id !== input.webhookIdentities.stripeCustomerId ||
        customer.livemode !== destination.livemode
      )
        return yield* Effect.fail(paymentObservationUnknown());
      return customer.invoice_settings?.default_payment_method;
    }
    const subscription = yield* Effect.tryPromise({
      try: () => stripe.subscriptions.retrieve(input.subscriptionId!, {}, stripeRequestOptions),
      catch: paymentObservationUnknown,
    });
    if (
      subscription.id !== input.subscriptionId ||
      subscription.livemode !== destination.livemode ||
      resourceId(subscription.customer) !== input.webhookIdentities.stripeCustomerId
    )
      return yield* Effect.fail(paymentObservationUnknown());
    return subscription.default_payment_method;
  });
  const defaultPaymentMethodId = yield* Schema.decodeUnknownEffect(
    Schema.NullOr(Schema.NonEmptyString),
  )(value === null ? null : resourceId(value)).pipe(Effect.mapError(paymentObservationUnknown));
  const now = yield* DateTime.nowAsDate;
  const accept = Effect.fnUntraced(function* <A, E>(
    tx: JazzTransaction,
    business: Effect.Effect<A, E>,
  ) {
    const owner = yield* readPaymentObservationCustomer(
      tx,
      options.tables,
      input.webhookIdentities.stripeCustomerId,
    );
    if (!samePaymentObservationCustomer(initial.owner, owner))
      return yield* Effect.fail(paymentObservationUnknown());
    if (input.resource === "customer") {
      if ((initial.owner.paymentDefaultRevision ?? null) !== (owner.paymentDefaultRevision ?? null))
        return yield* Effect.fail(new PaymentDefaultObservationChanged());
    } else {
      const targets = yield* readTargets(
        tx,
        options.tables,
        input.subscriptionId,
        owner.customerId,
      );
      if (!sameTargets(initial.targets, targets))
        return yield* Effect.fail(new PaymentDefaultObservationChanged());
    }
    const result = yield* business;
    // Removal may delete Customer-owned projections inside the accepted business work.
    if (
      (yield* tx.all(options.tables.synza_customers.where({ id: owner.customerId }))).length === 0
    )
      return result;
    const afterOwner = yield* readPaymentObservationCustomer(
      tx,
      options.tables,
      input.webhookIdentities.stripeCustomerId,
    );
    if (!samePaymentObservationCustomer(owner, afterOwner))
      return yield* Effect.fail(paymentObservationUnknown());
    const values = {
      defaultPaymentMethodId,
      paymentDefaultRevision: crypto.randomUUID(),
      updatedAt: now,
      syncedAt: now,
    };
    if (input.resource === "customer") {
      yield* tx.update(options.tables.synza_stripe_customer, afterOwner.id, values);
      return result;
    }
    // @lat: [[stripeNotifications#Notifications and reconciliation]]
    // Reject external revision or membership changes before business acceptance.
    // Then reread targets to include links added by verified business work.
    const targets = yield* readTargets(
      tx,
      options.tables,
      input.subscriptionId,
      afterOwner.customerId,
    );
    // A provider Subscription with no matching local operation has no projection.
    // Keep its known Customer; never invent an operation or use source-only links.
    for (const target of targets)
      yield* tx.update(options.tables.synza_stripe_subscription, target.id, values);
    return result;
  });
  return { accept };
});
