import { Effect } from "effect";
import { billingTransaction, SynzaError } from "synza/effect";
import {
  prepareScheduleReconciliation,
  type ScheduleReconciliationOptions,
} from "./scheduleReconciliation.service.ts";
import type { SubscriptionCallbacks } from "./subscribe.command.ts";
import { notifySubscriptionChange } from "./callbacks.service.ts";
import { sameWebhookProcessingInput } from "../webhook/processing.schema.ts";
import { webhookCompletionError } from "../webhook/acceptance.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
  type WebhookTables,
} from "../webhook/webhook.storage.ts";

type Options = Omit<ScheduleReconciliationOptions, "tables"> & {
  readonly tables: ScheduleReconciliationOptions["tables"] & WebhookTables;
  readonly on?: SubscriptionCallbacks | undefined;
};
type Claim = { readonly eventRowId: string; readonly claimId: string };

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Domain acceptance and receipt completion share the same atomic boundary.
export const consumeScheduleNotification = Effect.fnUntraced(function* (
  options: Options,
  input: Claim,
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const initial = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, input),
  ).pipe(Effect.mapError(webhookStorageError));
  if (initial.status === "processed") return { changed: false };
  const event = initial.processingInput;
  if (event.kind !== "schedule")
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The schedule claim is unavailable." }),
    );
  const prepared = yield* prepareScheduleReconciliation(options, event);
  const accepted = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const currentClaim = yield* readWebhookClaim(tx, options.tables, input);
      if (!sameWebhookProcessingInput(event, currentClaim.processingInput))
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
        );
      if (currentClaim.status === "processed") return { changed: false };
      const accepted = yield* prepared.accept(tx);
      yield* markWebhookProcessed(tx, options.tables, input.eventRowId);
      return accepted;
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed) yield* notifySubscriptionChange(options.on, prepared.customerId);
  return accepted;
});
