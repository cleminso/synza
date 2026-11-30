import { Effect } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import {
  readUpgradeNotificationBinding,
  type UpgradeBindingTables,
} from "#subscription/upgradeNotificationBinding.ts";
import { webhookCompletionError } from "#webhook/acceptance.ts";
import {
  sameWebhookProcessingInput,
  type WebhookProcessingInput,
} from "#webhook/processing.schema.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
  type WebhookTables,
} from "#webhook/webhook.storage.ts";

import {
  prepareInvoiceObservation,
  retryInvoiceObservation,
  type InvoiceObservationOptions,
} from "./observation.service.ts";

type Options = Omit<InvoiceObservationOptions, "tables"> & {
  readonly tables: InvoiceObservationOptions["tables"] & WebhookTables & UpgradeBindingTables;
};

// Callers first exclude applicable business reconciliation. An upgrade
// envelope can describe an external invoice without owning a Synza upgrade.
export const completeInvoiceObservation = Effect.fnUntraced(function* (
  options: Options,
  claim: { readonly eventRowId: string; readonly claimId: string },
  input: Extract<WebhookProcessingInput, { kind: "invoice" | "upgrade" }> & {
    readonly invoiceId: string;
  },
  assertObservationOnly?: (tx: JazzTransaction) => Effect.Effect<void, SynzaError | JazzError>,
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const prepared = yield* prepareInvoiceObservation(options, input);
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, claim);
      if (!sameWebhookProcessingInput(input, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
        );
      if (current.status === "processed") return { changed: false };
      if (assertObservationOnly) yield* assertObservationOnly(tx);
      yield* prepared.accept(tx, Effect.void);
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return { changed: false };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// This event has observation work only. No assignment or settlement decision
// can be derived from its invoice status or individual payment allocations.
export const consumeInvoiceObservation = Effect.fnUntraced(function* (
  options: Options,
  claim: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const initial = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, claim),
  ).pipe(Effect.mapError(webhookStorageError));
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (
    input.kind !== "invoice" ||
    (input.webhookIdentities.type === "invoice.deleted") !== (input.deletedInvoice !== null)
  )
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Stored invoice observation input is invalid.",
      }),
    );
  let assertObservationOnly:
    | ((tx: JazzTransaction) => Effect.Effect<void, SynzaError | JazzError>)
    | undefined;
  if (input.possibleUpgrade) {
    const hint = input.possibleUpgrade;
    const stripeCustomerId = input.webhookIdentities.stripeCustomerId;
    if (!stripeCustomerId || input.webhookIdentities.type === "invoice.deleted")
      return yield* Effect.fail(
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Stored invoice correlation is invalid.",
        }),
      );
    assertObservationOnly = (tx) =>
      readUpgradeNotificationBinding(tx, options, {
        webhookIdentities: {
          ...input.webhookIdentities,
          stripeCustomerId,
          subscriptionId: hint.subscriptionId,
        },
        invoiceId: input.invoiceId,
        requestKey: hint.requestKey,
        metadata: hint.metadata,
      }).pipe(Effect.asVoid);
    yield* billingTransaction(options.db, assertObservationOnly).pipe(
      Effect.mapError(webhookStorageError),
    );
  }
  return yield* completeInvoiceObservation(options, claim, input, assertObservationOnly);
}, retryInvoiceObservation);
