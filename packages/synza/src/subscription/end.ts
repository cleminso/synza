/* Bind End and Resume to the authorized paid assignment, never a replacement. */
import { Data, DateTime, Effect, Option } from "effect";
import type { Redacted } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { ClassifiedFailure } from "#api/failure.ts";
import { notifyCustomer } from "#api/notifications.ts";
import { isFreeVersion } from "#catalog/offers.ts";
import type { Catalog } from "#catalog/versions.ts";
import { MissingCustomer } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { app, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import type { ActivationTables } from "./activation.ts";
import { applyAgreement, assignments } from "./agreement.ts";
import type { AgreementFacts } from "./agreement.ts";
import { SubscriptionConflict } from "./start.ts";

export interface EndRequest {
  readonly action: "cancel" | "resume";
  readonly customerId: string;
  readonly assignmentId: string;
  readonly freeVersionId?: string | undefined;
  readonly scheduledChangeId?: string | undefined;
}

export type EndProvider<E> = (
  tx: JazzTransaction,
  request: EndRequest,
) => Effect.Effect<
  {
    readonly execute: (notify: (customerId: string) => Effect.Effect<void>) => Effect.Effect<
      {
        changed?: string | undefined;
        outcome: "scheduled" | "accepted" | "terminated" | "unknown" | "refused";
      },
      E
    >;
  },
  E
>;

export class SubscriptionUnknown extends Data.TaggedError("SubscriptionUnknown")<{
  readonly cause?: Redacted.Redacted<unknown>;
}> {
  constructor(fields: { readonly cause?: Redacted.Redacted<unknown> } = {}) {
    super(fields);
  }
}
class MissingSubscription extends Data.TaggedError("MissingSubscription")<{}> {}

// @lat: [[subscription#Subscription command decisions]]
export function changeEnd<A extends EndRequest["action"]>(
  ctx: BillingContext,
  input: { customerId: string; planId: string },
  action: A,
  nativeId?: string,
): Effect.Effect<
  { readonly status: A extends "cancel" ? "scheduled" : "accepted" },
  ClassifiedFailure
>;
export function changeEnd(
  ctx: BillingContext,
  { customerId, planId }: { customerId: string; planId: string },
  action: EndRequest["action"],
  nativeId?: string,
) {
  return Effect.gen(function* () {
    let assignmentId: string | undefined;
    const work = yield* billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const owner = Option.getOrUndefined(
          yield* tx.one(
            ctx.tables.synza_customer
              .where({ customerId })
              .select("id")
              .include({
                subscriptions: ctx.tables.synza_subscription
                  .where({ phase: { in: ["accepted", "scheduled"] }, endedAt: null })
                  .include({
                    planVersion: ctx.tables.synza_plan_version.select(
                      "planId",
                      "prices",
                      "priceCurrency",
                    ),
                  }),
              }),
          ),
        );
        if (!owner) return yield* new MissingCustomer({ customerId });
        nativeId ??= owner.id;
        const matches = owner.subscriptions.filter(
          (s) => s.phase === "accepted" && s.planVersion?.planId === planId,
        );
        const source = matches[0];
        if (!source) return yield* new MissingSubscription();
        assignmentId ??= source.id;
        const end = ctx.provider.subscription.end;
        if (
          nativeId !== owner.id ||
          assignmentId !== source.id ||
          matches.length !== 1 ||
          !source.planVersion ||
          isFreeVersion(source.planVersion) ||
          !end
        )
          return yield* new SubscriptionConflict({ planId });
        const scheduled = owner.subscriptions.find(
          (s) => s.phase === "scheduled" && s.billingInterval && s.sourceAssignmentId === source.id,
        );
        return yield* end(tx, {
          action,
          customerId: owner.id,
          assignmentId: source.id,
          scheduledChangeId: scheduled?.id,
        });
      }),
    );
    const result = yield* work.execute((id) => notifyCustomer(ctx, id));
    if (result.changed) yield* notifyCustomer(ctx, result.changed);
    if (result.outcome === "terminated") return yield* new MissingSubscription();
    if (result.outcome === "refused") return yield* new SubscriptionConflict({ planId });
    if (result.outcome !== (action === "cancel" ? "scheduled" : "accepted"))
      return yield* new SubscriptionUnknown();
    return { status: result.outcome };
  });
}

type Tables = Pick<typeof app, "synza_subscription" | "synza_plan_version">;

// @lat: [[subscription#Subscription command decisions]]
export const admitEnd = Effect.fnUntraced(function* (
  request: EndRequest,
  source: SynzaSubscription | undefined,
  unresolved: EndRequest["action"] | undefined,
) {
  if (
    !source ||
    source.id !== request.assignmentId ||
    source.customerId !== request.customerId ||
    source.phase !== "accepted" ||
    source.endedAt ||
    !source.billingInterval ||
    (request.action === "resume" && request.freeVersionId)
  )
    return yield* new SubscriptionConflict({ selectionId: request.assignmentId });
  if (unresolved && unresolved !== request.action) return yield* new SubscriptionUnknown();
  if (
    request.action === "resume" &&
    !source.accessEndsAt &&
    !request.scheduledChangeId &&
    !unresolved
  )
    return "noop" as const;
  return "verify" as const;
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
// The provider has already read this assignment in the reservation transaction.
export const reserveBoundEnd = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  request: EndRequest,
  source: SynzaSubscription | undefined,
) {
  if ((yield* admitEnd(request, source, undefined)) === "noop")
    return yield* new SubscriptionUnknown();
  if (!request.freeVersionId) return;
  const { rows, current } = yield* endAssignments(tx, tables, request);
  if (current.accessEndsAt && current.accessEndsAt <= (yield* DateTime.nowAsDate))
    return yield* new SubscriptionConflict({ selectionId: request.assignmentId });
  const selections = rows.filter(
    (row) => row.sourceAssignmentId === current.id && row.id !== request.scheduledChangeId,
  );
  const target = yield* selectFree(tx, tables, current, selections, request.freeVersionId);
  // A refusal releases only a selection created for this dispatch.
  const withdrawOnRefusal: AgreementFacts | undefined =
    target.phase === "pending"
      ? {
          customerId: request.customerId,
          assignmentId: request.assignmentId,
          withdrawFreeId: target.id,
        }
      : undefined;
  return { selectionId: target.id, withdrawOnRefusal };
});

// @lat: [[subscription#Cancel and move to Free]]
export const reserveEnd = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  { assignmentId, customerId, freeVersionId }: EndRequest,
) {
  const source = Option.getOrUndefined(
    yield* tx.one(
      tables.synza_subscription
        .where({ id: assignmentId, customerId, phase: "accepted", endedAt: null })
        .include({ planVersion: tables.synza_plan_version.select("groupId") }),
    ),
  );
  if (!source?.billingInterval)
    return yield* new SubscriptionConflict({ selectionId: assignmentId });
  if (!freeVersionId) return;
  if (source.accessEndsAt && source.accessEndsAt <= (yield* DateTime.nowAsDate))
    return yield* new SubscriptionConflict({ selectionId: assignmentId });
  const selections = yield* tx.all(
    tables.synza_subscription
      .where({
        sourceAssignmentId: assignmentId,
        phase: { in: ["pending", "scheduled"] },
      })
      .include({
        planVersion: tables.synza_plan_version.select(
          "id",
          "planId",
          "groupId",
          "prices",
          "priceCurrency",
        ),
      }),
  );
  const target = yield* selectFree(tx, tables, source, selections, freeVersionId);
  return target.id;
});

type Assignments = NonNullable<Effect.Success<ReturnType<typeof assignments>>>;

const endAssignments = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  { customerId, assignmentId }: EndRequest,
) {
  const rows = yield* assignments(tx, tables, customerId);
  const current = rows?.find((row) => row.id === assignmentId);
  if (!rows || !current?.billingInterval || current.phase !== "accepted")
    return yield* new SubscriptionUnknown();
  return { rows, current };
});

// @lat: [[subscription#Cancel and move to Free]]
const selectFree = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  source: SynzaSubscription & { planVersion: { groupId: string | null } | null },
  selections: Assignments,
  freeVersionId: string,
) {
  const conflict = new SubscriptionConflict({ selectionId: source.id });
  if (selections.some((s) => s.billingInterval || s.phase === "pending")) return yield* conflict;
  const same = selections.find((s) => s.planVersionId === freeVersionId);
  const version =
    same?.planVersion ??
    Option.getOrUndefined(yield* tx.one(tables.synza_plan_version.where({ id: freeVersionId })));
  if (
    !version?.groupId ||
    !isFreeVersion(version) ||
    version.groupId !== source.planVersion?.groupId
  )
    return yield* conflict;
  if (same) return same;
  const target = yield* tx.insert(tables.synza_subscription, {
    customerId: source.customerId,
    sourceAssignmentId: source.id,
    planVersionId: freeVersionId,
    phase: "pending",
    timing: "periodEnd",
  });
  return { ...target, planVersion: version };
});

// @lat: [[subscription#Cancel and move to Free]]
export const acceptEnd = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  catalog: Catalog,
  request: EndRequest,
  evidence: {
    readonly cutoff: Date | null | undefined;
    readonly terminated?: boolean;
    readonly eligibility?: "ineligible" | undefined;
    readonly confirmFreeId?: string | undefined;
  },
) {
  const { rows, current } = yield* endAssignments(tx, tables, request);
  const decision = yield* decideEnd(tx, tables, request, evidence, rows, current);
  // @lat: [[subscription#Resume]]
  // Clearance alone is not evidence of restored eligibility.
  const facts: AgreementFacts = {
    customerId: request.customerId,
    assignmentId: request.assignmentId,
    cutoff: evidence.cutoff,
    terminated: evidence.terminated,
    eligibility: evidence.eligibility,
    confirmFreeId: decision.target?.id ?? evidence.confirmFreeId,
    clearChangeId:
      decision.outcome === "scheduled" || decision.outcome === "accepted"
        ? request.scheduledChangeId
        : undefined,
  };
  const accepted = yield* applyAgreement(
    tx,
    tables,
    catalog,
    facts,
    decision.target?.phase === "pending" ? [...rows, decision.target] : rows,
    current,
  );
  return { ...accepted, outcome: decision.outcome };
});

const decideEnd = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  { action, assignmentId, freeVersionId, scheduledChangeId }: EndRequest,
  {
    cutoff,
    terminated,
    confirmFreeId,
  }: Pick<AgreementFacts, "cutoff" | "terminated" | "confirmFreeId">,
  rows: Assignments,
  source: Assignments[number],
) {
  if (terminated) return { outcome: "terminated" } as const;
  if (cutoff === undefined || (action === "cancel") !== (cutoff !== null))
    return { outcome: "unknown" } as const;
  if (!cutoff) return { outcome: "accepted" } as const;
  if (!freeVersionId) return { outcome: "scheduled" } as const;
  if (confirmFreeId) {
    const reserved = rows.find((row) => row.id === confirmFreeId);
    if (reserved?.planVersionId !== freeVersionId) return yield* new SubscriptionUnknown();
    return { outcome: "scheduled" } as const;
  }
  const now = yield* DateTime.nowAsDate;
  if (cutoff <= now || (source.accessEndsAt && source.accessEndsAt <= now))
    return { outcome: "refused" } as const;
  const selections = rows.filter(
    (row) => row.sourceAssignmentId === assignmentId && row.id !== scheduledChangeId,
  );
  const target = yield* selectFree(tx, tables, source, selections, freeVersionId);
  return { outcome: "scheduled", target } as const;
});
