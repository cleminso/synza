/* Read one page of retained commercial occurrences without consulting a provider. */
import { Effect, Schema } from "effect";

import { defineOperation, decode } from "#api/operation.ts";
import { paginationFields } from "#api/pagination.ts";
import { BillingCycle } from "#catalog/prices.ts";
import { requireSynzaCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaActivityLog, SynzaActivityLogDetails } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import { Eligibility } from "#subscription/contracts.ts";

const kinds = [
  "customer.created",
  "customer.deleted",
  "purchase.accepted",
  "subscription.activated",
  "subscription.replaced",
  "subscription.ended",
  "subscription.change_scheduled",
  "subscription.end_scheduled",
  "subscription.intent_cleared",
  "subscription.cycle_changed",
  "subscription.eligibility_changed",
] as const;

const uuid = Schema.String.check(Schema.isUUID());
const cursor = Schema.Struct({ recordedAt: Schema.Date, occurrenceId: uuid });
const filters = Schema.Struct({
  kind: Schema.optional(Schema.Literals(kinds)),
  recordedFrom: Schema.optional(Schema.Date),
  recordedBefore: Schema.optional(Schema.Date),
  limit: paginationFields.limit.check(Schema.isLessThanOrEqualTo(100)),
  after: Schema.optional(cursor),
});
const input = Schema.Union([
  Schema.Struct({ customerId: Schema.NonEmptyString, ...filters.fields }),
  Schema.Struct({ synzaCustomerId: uuid, ...filters.fields }),
  Schema.Struct({ scope: Schema.Literal("all"), ...filters.fields }),
]).check(
  Schema.makeFilter(
    ({ recordedFrom, recordedBefore }) =>
      !recordedFrom || !recordedBefore || recordedFrom < recordedBefore,
  ),
);

export type ActivityKind = (typeof kinds)[number];
export type Activity = ReturnType<typeof occurrence>;
export type ActivityCursor = typeof cursor.Type;
export type ActivityScope =
  | { readonly customerId: string; readonly synzaCustomerId?: never; readonly scope?: never }
  | { readonly synzaCustomerId: string; readonly customerId?: never; readonly scope?: never }
  | { readonly scope: "all"; readonly customerId?: never; readonly synzaCustomerId?: never };
export type ActivityInput = ActivityScope & typeof filters.Encoded;
export interface ActivityPage {
  readonly data: readonly Activity[];
  readonly nextCursor: ActivityCursor | null;
}

// @lat: [[activity#Activity inspection]]
export const listActivity = defineOperation(decode(input))(
  (
    { db, tables }: Pick<BillingContext, "db" | "tables">,
    request: ActivityScope & typeof filters.Type,
  ) =>
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const { customerId, kind, recordedFrom, recordedBefore, after, limit } = request;
        const synzaCustomerId = customerId
          ? yield* requireSynzaCustomerId(tx, tables, customerId)
          : request.synzaCustomerId;

        // Jazz timestamps cannot precede the Unix epoch.
        if (
          (recordedBefore && recordedBefore.getTime() <= 0) ||
          (after && after.recordedAt.getTime() < 0)
        ) {
          return { data: [], nextCursor: null };
        }
        let query = tables.synza_activity_log.where({
          ...(synzaCustomerId && { synzaCustomerId }),
          kind: kind ?? { in: [...kinds] },
        });
        if (recordedFrom && recordedFrom.getTime() > 0) {
          query = query.where({ recordedAt: { gte: recordedFrom } });
        }
        if (recordedBefore) query = query.where({ recordedAt: { lt: recordedBefore } });
        query = query.orderBy("recordedAt", "desc").orderBy("id", "desc");
        if (after) {
          const boundary = { id: after.occurrenceId, recordedAt: after.recordedAt };
          query = query.after(boundary);
        }
        const matches = yield* tx.all(query.limit(limit + 1));
        const rows = matches.slice(0, limit);

        const customers = new Map<string, string>();
        if (customerId && synzaCustomerId) {
          customers.set(synzaCustomerId, customerId);
        } else {
          const ids = [
            ...new Set(rows.map((row) => row.synzaCustomerId).filter((id) => id !== null)),
          ];
          if (ids.length) {
            const owners = yield* tx.all(
              tables.synza_customer.where({ id: { in: ids } }).select("id", "customerId"),
            );
            for (const owner of owners) customers.set(owner.id, owner.customerId);
          }
        }
        const planVersionIds = [...new Set(rows.flatMap(versionIds))];
        const versions = planVersionIds.length
          ? yield* tx.all(
              tables.synza_plan_version
                .where({ id: { in: planVersionIds } })
                .select("id", "planId"),
            )
          : [];
        const plans = new Map(versions.map((version) => [version.id, version.planId]));
        const last = rows[limit - 1];
        return {
          data: rows.map((row) => occurrence(row, customers, plans)),
          nextCursor:
            matches.length > limit ? { recordedAt: last.recordedAt, occurrenceId: last.id } : null,
        };
      }),
    ),
);

// @lat: [[activity#Activity kinds]]
function occurrence(
  row: SynzaActivityLog,
  customers: ReadonlyMap<string, string>,
  plans: ReadonlyMap<string, string>,
) {
  const {
    kind: name,
    recordedAt,
    effectiveAt,
    synzaCustomerId,
    subscriptionId,
    planVersionId,
    details,
  } = row;
  const identity = {
    occurrenceId: row.id,
    recordedAt,
    effectiveAt,
    synzaCustomerId,
    customerId: synzaCustomerId ? (customers.get(synzaCustomerId) ?? null) : null,
  } as const;

  if (name === "customer.created") return { name, payload: identity } as const;
  if (name === "customer.deleted") return { name, payload: identity } as const;
  if (name === "purchase.accepted") {
    return {
      name,
      payload: {
        ...identity,
        purchaseId: row.purchaseId,
        planVersionId,
        planId: planVersionId ? (plans.get(planVersionId) ?? null) : null,
        quantity: quantity(details.quantity),
      },
    } as const;
  }

  function selection(
    subscriptionId: string | null,
    planVersionId: string | null,
    cycle?: SynzaActivityLogDetails,
  ) {
    return {
      subscriptionId,
      planVersionId,
      planId: planVersionId ? (plans.get(planVersionId) ?? null) : null,
      interval: interval(cycle?.interval),
      intervalCount: intervalCount(cycle?.intervalCount),
    } as const;
  }

  if (name === "subscription.change_scheduled") {
    return {
      name,
      payload: {
        ...identity,
        source: selection(subscriptionId, planVersionId),
        target: selection(
          readUuid(details.targetAssignmentId),
          readUuid(details.targetPlanVersionId),
          details,
        ),
      },
    } as const;
  }

  const assignment = selection(subscriptionId, planVersionId, details);
  switch (name) {
    case "subscription.activated":
      return { name, payload: { ...identity, assignment } } as const;
    case "subscription.end_scheduled":
      return { name, payload: { ...identity, assignment } } as const;
    case "subscription.replaced":
      return {
        name,
        payload: {
          ...identity,
          source: selection(
            readUuid(details.sourceAssignmentId),
            readUuid(details.sourcePlanVersionId),
          ),
          target: assignment,
        },
      } as const;
    case "subscription.intent_cleared":
      return {
        name,
        payload: {
          ...identity,
          assignment,
          endsAt: cutoff(details.cutoff),
          scheduledFor: null,
          target:
            details.targetAssignmentId || details.targetPlanVersionId
              ? selection(
                  readUuid(details.targetAssignmentId),
                  readUuid(details.targetPlanVersionId),
                )
              : null,
        },
      } as const;
    case "subscription.cycle_changed":
      return {
        name,
        payload: {
          ...identity,
          assignment,
          previousInterval: interval(details.previousInterval),
          previousIntervalCount: intervalCount(details.previousIntervalCount),
        },
      } as const;
    case "subscription.eligibility_changed":
      return {
        name,
        payload: {
          ...identity,
          assignment,
          previousEligibility: eligibility(details.previousEligibility),
          eligibility: eligibility(details.eligibility),
        },
      } as const;
    case "subscription.ended":
      return {
        name,
        payload: {
          ...identity,
          assignment,
          reason: details.reason === "terminated" ? "terminated" : null,
        },
      } as const;
    default:
      throw new Error("Unexpected Activity kind");
  }
}

function versionIds(row: SynzaActivityLog) {
  return [
    row.planVersionId,
    readUuid(row.details.sourcePlanVersionId),
    readUuid(row.details.targetPlanVersionId),
  ].filter((id) => id !== null);
}

const isUUID = Schema.is(uuid);
function readUuid(value: unknown) {
  return isUUID(value) ? value : null;
}

const isInterval = Schema.is(BillingCycle.fields.interval);
const isIntervalCount = Schema.is(BillingCycle.fields.intervalCount);
const isEligibility = Schema.is(Eligibility);

function interval(value: unknown) {
  return isInterval(value) ? value : null;
}

function intervalCount(value: unknown) {
  return isIntervalCount(value) ? value : null;
}

function eligibility(value: unknown) {
  return isEligibility(value) ? value : null;
}

function cutoff(value: unknown) {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value ? date : null;
}

// @lat: [[storage#Exact quantity representation]]
function quantity(value: unknown) {
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) return BigInt(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? BigInt(value)
    : null;
}
