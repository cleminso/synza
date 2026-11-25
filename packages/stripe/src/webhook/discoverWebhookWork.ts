import { DateTime, Effect } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";
import { webhookClaimLeaseMilliseconds } from "./webhookAttempts.ts";
import { webhookStorageError, type WebhookEvent, type WebhookTables } from "./webhook.storage.ts";

type DueWebhookQuery = QueryBuilder<WebhookEvent> & {
  orderBy(column: "nextAttemptAt" | "claimedAt" | "id"): DueWebhookQuery;
  limit(count: number): DueWebhookQuery;
};

export type WebhookDiscoveryTables = WebhookTables & {
  readonly synza_stripe_webhook_event: {
    where(filter:
      | { status: "pending"; nextAttemptAt: { lte: Date } }
      | { status: "processing"; claimedAt: { lte: Date } }
    ): DueWebhookQuery;
  };
};

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Each status uses its scheduling index. Discovery is not ownership: the claim
// transaction rechecks eligibility. Separate batches keep reclaims discoverable.
export const discoverWebhookWork = Effect.fnUntraced(function* (options: {
  readonly db: JazzDb;
  readonly tables: WebhookDiscoveryTables;
}) {
  const now = yield* DateTime.nowAsDate;
  const table = options.tables.synza_stripe_webhook_event;
  const pending = yield* options.db.all(
    table.where({ status: "pending", nextAttemptAt: { lte: now } })
      .orderBy("nextAttemptAt").orderBy("id").limit(32),
  ).pipe(Effect.mapError(webhookStorageError));
  // Jazz timestamps are non-negative. No claim can expire before this cutoff.
  if (now.getTime() < webhookClaimLeaseMilliseconds) return pending;
  const expired = yield* options.db.all(
    table.where({
      status: "processing",
      claimedAt: { lte: new Date(now.getTime() - webhookClaimLeaseMilliseconds) },
    }).orderBy("claimedAt").orderBy("id").limit(32),
  ).pipe(Effect.mapError(webhookStorageError));
  return [...expired, ...pending];
});
