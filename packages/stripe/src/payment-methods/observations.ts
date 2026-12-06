import { DateTime, Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { CustomerRow } from "synza/customer";
import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { financialOperationError } from "#billing/error.ts";
import type {
  SynzaStripePaymentMethod,
  SynzaStripePaymentMethodInsert,
  SynzaStripeCustomer,
} from "#jazz/managed-app/jazz.generated.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  acceptWebhookClaim,
  webhookCompletionError,
  type WebhookProcessingFailure,
  type WebhookTables,
} from "#webhooks/inbox.ts";
import type { WebhookProcessingInput } from "#webhooks/input.ts";

import { CardSummarySchema } from "./card.ts";

type Customer = Pick<CustomerRow, "id" | "removalId">;
type Association = Pick<
  SynzaStripeCustomer,
  "id" | "customerId" | "stripeCustomerId" | "accountId" | "livemode"
>;
type PaymentObservationCustomerTables = {
  synza_customers: TableProxy<Customer, unknown> & {
    where(filter: { id: string }): QueryBuilder<Customer>;
  };
  synza_stripe_customer: TableProxy<Association, unknown> & {
    where(filter: { stripeCustomerId: string }): QueryBuilder<Association>;
  };
};

const paymentObservationUnknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Payment observation ownership or provider evidence is unavailable.",
  });

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Observations cannot create Customers or restore Customer-owned rows during removal.
const readPaymentObservationCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaymentObservationCustomerTables,
  stripeCustomerId: string,
  scope: { readonly accountId: string; readonly livemode: boolean },
) {
  const associations = yield* tx.all(tables.synza_stripe_customer.where({ stripeCustomerId }));
  const association = associations[0];
  if (
    associations.length !== 1 ||
    !association ||
    association.accountId !== scope.accountId ||
    association.livemode !== scope.livemode
  )
    return yield* Effect.fail(paymentObservationUnknown());
  const customers = yield* tx.all(tables.synza_customers.where({ id: association.customerId }));
  if (customers.length !== 1 || customers[0]?.removalId !== null)
    return yield* Effect.fail(paymentObservationUnknown());
  return association;
});

const samePaymentObservationCustomer = (left: Association, right: Association) =>
  left.id === right.id &&
  left.customerId === right.customerId &&
  left.stripeCustomerId === right.stripeCustomerId &&
  left.accountId === right.accountId &&
  left.livemode === right.livemode;

type PaymentMethodRow = Pick<
  SynzaStripePaymentMethod,
  "id" | "customerId" | "detachedAt" | "observationRevision"
>;
export type PaymentMethodObservationTables = PaymentObservationCustomerTables & {
  synza_stripe_payment_method: TableProxy<PaymentMethodRow, SynzaStripePaymentMethodInsert> & {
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
          ? yield* readPaymentObservationCustomer(tx, options.tables, input.stripeCustomerId, input)
          : undefined;
      return { row, terminal, owner };
    }),
  ).pipe(Effect.mapError(financialOperationError));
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
        readPaymentObservationCustomer(tx, options.tables, currentCustomerId, input),
      ).pipe(Effect.mapError(financialOperationError)));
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
        });
      return;
    }
    if (!sameRevision(initial.row, current))
      return yield* Effect.fail(new PaymentMethodObservationChanged());
    const currentOwner = yield* readPaymentObservationCustomer(
      tx,
      options.tables,
      prepared.stripeCustomerId,
      input,
    );
    if (!samePaymentObservationCustomer(prepared.owner, currentOwner))
      return yield* Effect.fail(paymentObservationUnknown());
    const values = {
      ...prepared.projection,
      customerId: prepared.owner.customerId,
      paymentMethodId: input.paymentMethodId,
      observationRevision: crypto.randomUUID(),
    };
    if (current) yield* tx.update(options.tables.synza_stripe_payment_method, current.id, values);
    else
      yield* tx.insert(options.tables.synza_stripe_payment_method, {
        ...values,
        detachedAt: null,
      });
  });
  return { accept };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Financial observation and receipt completion share the same authority verdict.
export const consumePaymentMethodObservation = Effect.fnUntraced(function* (
  options: Parameters<typeof preparePaymentMethodObservation>[0] & {
    readonly tables: WebhookTables;
  },
  claim: { readonly eventRowId: string; readonly claimId: string },
  input: Extract<WebhookProcessingInput, { kind: "paymentMethod" }>,
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const { accept } = yield* preparePaymentMethodObservation(options, input);
  return yield* billingTransaction(options.db, (tx) =>
    acceptWebhookClaim(tx, options.tables, claim, input, accept),
  ).pipe(Effect.as({ changed: false }), Effect.mapError(webhookCompletionError));
});
