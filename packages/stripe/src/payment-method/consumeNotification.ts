import { Effect } from "effect";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { webhookCompletionError } from "#webhook/acceptance.ts";
import { sameWebhookProcessingInput } from "#webhook/processing.schema.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
  type WebhookTables,
} from "#webhook/webhook.storage.ts";

import { preparePaymentMethodObservation } from "./observation.service.ts";

type Options = Parameters<typeof preparePaymentMethodObservation>[0] & {
  readonly tables: WebhookTables;
};
type Claim = { readonly eventRowId: string; readonly claimId: string };

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Observation and receipt completion share one authority verdict. These events
// never accept assignments, payment settlement, or outbound profile checkpoints.
export const consumePaymentMethodObservation = Effect.fnUntraced(function* (
  options: Options,
  claim: Claim,
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const initial = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, claim),
  ).pipe(Effect.mapError(webhookStorageError));
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (input.kind !== "paymentMethod")
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Payment observation input is unavailable.",
      }),
    );
  const { accept } = yield* preparePaymentMethodObservation(options, input);
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, claim);
      if (current.status === "processed") return { changed: false };
      if (!sameWebhookProcessingInput(input, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Stored webhook input changed.",
          }),
        );
      yield* accept(tx);
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return { changed: false };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
});
