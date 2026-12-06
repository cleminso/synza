import { Effect } from "effect";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { financialOperationError } from "#billing/error.ts";
import type { StripeCustomerTables } from "#customers/association.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import {
  webhookCompletionError,
  acceptWebhookClaim,
  type WebhookTables,
  type WebhookProcessingFailure,
} from "#webhooks/inbox.ts";
import type { WebhookProcessingInput } from "#webhooks/input.ts";

import {
  assertInvoiceRevision,
  invoiceRevision,
  InvoiceObservationChanged,
  readInvoiceProjection,
  readWritableInvoiceProjection,
  writeInvoiceProjection,
  deleteDraftInvoiceProjection,
  hasCompletedInvoiceDeletion,
  type InvoiceProjection,
  type InvoiceRevision,
  type InvoiceProjectionTables,
} from "./projection.ts";
import { readInvoiceResource, verifyInvoiceObservation } from "./provider.ts";

export type InvoiceObservationOptions = {
  readonly db: JazzDb;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly tables: InvoiceProjectionTables &
    Pick<StripeCustomerTables, "synza_customers" | "synza_stripe_customer">;
};
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Invoice observation ownership cannot be established.",
  });

// Refetch changed local observations, not uncertain authority verdicts or
// provider mutations. Keep the original webhook claim and bounded retry count.
export const retryInvoiceObservation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      times: 2,
      while: (error) => error instanceof InvoiceObservationChanged,
    }),
  );

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Only callbacks without a strong invoice write use this financial fallback.
// Stage it before business acceptance so failure or removal cannot leave an orphan.
export const prepareInvoiceObservation = Effect.fnUntraced(function* (
  options: InvoiceObservationOptions,
  input: {
    readonly invoiceId: string;
    readonly stripeCustomerId: string;
    readonly accountId: string;
    readonly livemode: boolean;
    readonly type: string;
  },
) {
  const stripeCustomerId = input.stripeCustomerId;
  const deletion = input.type === "invoice.deleted";
  const initial = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const terminal = yield* hasCompletedInvoiceDeletion(
        tx,
        options.tables,
        input.invoiceId,
        input,
      );
      const invoice = yield* readInvoiceProjection(tx, options.tables, input.invoiceId);
      const customerId = yield* readInvoiceCustomer(tx, options.tables, input);
      if (invoice && invoice.customerId !== customerId) return yield* Effect.fail(unknown());
      return { terminal, invoice, customerId };
    }),
  ).pipe(Effect.mapError(financialOperationError));
  const expectedRevision = invoiceRevision(initial.invoice);
  const projection = yield* Effect.gen(function* (): Effect.fn.Return<
    InvoiceProjection | undefined,
    SynzaError
  > {
    if (initial.terminal || initial.invoice?.$deletedAt || deletion) return undefined;
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(unknown),
    );
    if (destination.accountId !== input.accountId || destination.livemode !== input.livemode)
      return yield* Effect.fail(unknown());
    const invoice = yield* readInvoiceResource(stripe, input.invoiceId);
    return yield* Effect.try({
      try: () =>
        verifyInvoiceObservation({
          invoice,
          invoiceId: input.invoiceId,
          stripeCustomerId,
          livemode: input.livemode,
        }),
      catch: financialOperationError,
    });
  });
  const accept = Effect.fnUntraced(function* <A, E>(
    tx: JazzTransaction,
    business: Effect.Effect<A, E>,
  ) {
    if ((yield* readInvoiceCustomer(tx, options.tables, input)) !== initial.customerId)
      return yield* Effect.fail(unknown());
    yield* assertInvoiceRevision(tx, options.tables, input.invoiceId, expectedRevision);
    const terminal = yield* hasCompletedInvoiceDeletion(tx, options.tables, input.invoiceId, input);
    if (terminal !== initial.terminal) return yield* Effect.fail(new InvoiceObservationChanged());
    if (deletion)
      yield* deleteDraftInvoiceProjection(tx, options.tables, {
        invoiceId: input.invoiceId,
        customerRowId: initial.customerId,
        expectedRevision,
      });
    if (projection)
      yield* writeInvoiceProjection(tx, options.tables, {
        customerRowId: initial.customerId,
        expectedRevision,
        invoice: projection,
        scope: input,
      });
    return yield* business;
  });
  return { accept };
});

const readInvoiceCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceObservationOptions["tables"],
  input: {
    readonly stripeCustomerId: string;
    readonly accountId: string;
    readonly livemode: boolean;
  },
) {
  const associations = yield* tx.all(
    tables.synza_stripe_customer.where({ stripeCustomerId: input.stripeCustomerId }),
  );
  const association = associations[0];
  if (
    associations.length !== 1 ||
    !association ||
    association.accountId !== input.accountId ||
    association.livemode !== input.livemode
  )
    return yield* Effect.fail(unknown());
  const customers = yield* tx.all(tables.synza_customers.where({ id: association.customerId }));
  if (customers.length !== 1 || customers[0]?.removalId !== null)
    return yield* Effect.fail(unknown());
  return association.customerId;
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Successful business acceptance without a strong projection can reuse its
// acquired invoice. The caller owns atomic business and receipt acceptance.
export const acceptAcquiredInvoiceObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceObservationOptions["tables"],
  input: {
    readonly invoiceId: string;
    readonly stripeCustomerId: string;
    readonly accountId: string;
    readonly livemode: boolean;
    readonly type: string;
  },
  acquired: {
    readonly invoice: Stripe.Invoice;
    readonly expectedRevision: InvoiceRevision;
  },
  purpose: "subscriptionAcceptance" | "invoiceObservation" = "invoiceObservation",
) {
  const customerRowId = yield* readInvoiceCustomer(tx, tables, input);
  if (
    acquired.invoice.id !== input.invoiceId ||
    resourceId(acquired.invoice.customer) !== input.stripeCustomerId ||
    acquired.invoice.livemode !== input.livemode
  )
    return yield* Effect.fail(unknown());
  const observation = yield* Effect.result(
    Effect.try({
      try: () => verifyInvoiceObservation({ ...input, invoice: acquired.invoice }),
      catch: financialOperationError,
    }),
  );
  if (observation._tag === "Failure") {
    if (purpose === "invoiceObservation") return yield* Effect.fail(observation.failure);
    yield* readWritableInvoiceProjection(tx, tables, input.invoiceId, customerRowId, input);
    return false;
  }
  return yield* writeInvoiceProjection(tx, tables, {
    customerRowId,
    invoice: observation.success,
    expectedRevision: acquired.expectedRevision,
    scope: input,
    purpose,
  });
});

type InvoiceNotificationOptions = Omit<InvoiceObservationOptions, "tables"> & {
  readonly tables: InvoiceObservationOptions["tables"] & WebhookTables;
};

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Business consumers must first exclude an applicable retained upgrade.
export const completeInvoiceObservation = Effect.fnUntraced(function* (
  options: InvoiceNotificationOptions,
  claim: { readonly eventRowId: string; readonly claimId: string },
  input: Extract<WebhookProcessingInput, { kind: "invoice" | "upgrade" }> & {
    readonly invoiceId: string;
  },
  assertObservationOnly?: (tx: JazzTransaction) => Effect.Effect<void, SynzaError | JazzError>,
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const prepared = yield* prepareInvoiceObservation(options, input);
  return yield* billingTransaction(options.db, (tx) =>
    acceptWebhookClaim(tx, options.tables, claim, input, (domainTx) =>
      Effect.gen(function* () {
        if (assertObservationOnly) yield* assertObservationOnly(domainTx);
        yield* prepared.accept(domainTx, Effect.void);
      }),
    ),
  ).pipe(Effect.as({ changed: false }), Effect.mapError(webhookCompletionError));
});

export const consumeInvoiceObservation = Effect.fnUntraced(function* (
  options: InvoiceNotificationOptions,
  claim: { readonly eventRowId: string; readonly claimId: string },
  input: Extract<WebhookProcessingInput, { kind: "invoice" }>,
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  return yield* completeInvoiceObservation(options, claim, input);
}, retryInvoiceObservation);
