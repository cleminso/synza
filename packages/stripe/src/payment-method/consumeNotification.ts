import { Effect } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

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

import {
  preparePaymentDefaultObservation,
  retryPaymentDefaultObservation,
} from "./defaultObservation.service.ts";
import {
  preparePaymentMethodObservation,
  retryPaymentMethodObservation,
} from "./observation.service.ts";

type Options = Parameters<typeof preparePaymentMethodObservation>[0] &
  Parameters<typeof preparePaymentDefaultObservation>[0] & {
    readonly tables: WebhookTables;
  };
type Claim = { readonly eventRowId: string; readonly claimId: string };

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Observation and receipt completion share one authority verdict. These events
// never accept assignments, payment settlement, or outbound profile checkpoints.
const consumePaymentObservation = Effect.fnUntraced(function* (
  options: Options,
  claim: Claim,
  kind: "paymentMethod" | "paymentDefault",
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const initial = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, claim),
  ).pipe(Effect.mapError(webhookStorageError));
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (input.kind !== kind || (input.kind !== "paymentMethod" && input.kind !== "paymentDefault"))
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Payment observation input is unavailable.",
      }),
    );
  let accept: (tx: JazzTransaction) => Effect.Effect<void, SynzaError | JazzError>;
  if (input.kind === "paymentMethod") {
    accept = (yield* preparePaymentMethodObservation(options, input)).accept;
  } else {
    const prepared = yield* preparePaymentDefaultObservation(options, input);
    accept = (tx) => prepared.accept(tx, Effect.void);
  }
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

export const consumePaymentMethodObservation = (options: Options, claim: Claim) =>
  consumePaymentObservation(options, claim, "paymentMethod").pipe(retryPaymentMethodObservation);

export const consumePaymentDefaultObservation = (options: Options, claim: Claim) =>
  consumePaymentObservation(options, claim, "paymentDefault").pipe(retryPaymentDefaultObservation);
