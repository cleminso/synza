/* Check access and deduct usage against the same effective allowances. */
import {
  Array,
  BigInt as BigIntMath,
  Data,
  DateTime,
  Effect,
  Option,
  Order,
  Schema,
  SchemaIssue,
} from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { defineOperation } from "#api/operation.ts";
import type { Plan } from "#catalog/declarations.ts";
import { requireCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { effectiveAllocations } from "./allocations.ts";
import type { MeteredAllocation } from "./allocations.ts";

const target = { customerId: Schema.NonEmptyString, featureId: Schema.NonEmptyString };
const quantity = Schema.optional(Schema.Int.check(Schema.isGreaterThan(0)));

// @lat: [[entitlement#Check Feature access]]
export const check = defineOperation(usageInput({ ...target, required: quantity }))(
  Effect.fnUntraced(function* (
    { db, tables, plans }: Pick<BillingContext, "db" | "tables" | "plans">,
    request,
  ) {
    const { kind, hasAllocation, remaining } = yield* billingTransaction(db, (tx) =>
      allowance(tx, tables, plans, request),
    );
    if (!hasAllocation || kind === "boolean") return { allowed: hasAllocation, balance: null };
    return { allowed: remaining >= BigInt(request.required ?? 1), balance: { remaining } };
  }),
);

// @lat: [[entitlement#Report access or usage]]
export const report = defineOperation(usageInput({ ...target, amount: quantity }))(
  Effect.fnUntraced(function* (
    { db, tables, plans }: Pick<BillingContext, "db" | "tables" | "plans">,
    request,
  ) {
    const amount = BigInt(request.amount ?? 1);
    return yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const { kind, hasAllocation, units, remaining } = yield* allowance(
          tx,
          tables,
          plans,
          request,
        );
        if (kind === "boolean") return { success: hasAllocation, consumed: null };
        if (remaining < amount) return { success: false, consumed: 0n } as const;

        for (const { id, changes } of deductions(units, amount)) {
          yield* tx.update(tables.synza_entitlement, id, changes);
        }
        return { success: true, consumed: amount } as const;
      }),
    );
  }),
);

// @lat: [[allowance#Atomic acceptance]]
const allowance = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  plans: readonly Plan[],
  request: { readonly customerId: string; readonly featureId: string },
) {
  const { customerId, featureId } = request;
  const now = yield* DateTime.nowAsDate;
  const ownerId = yield* requireCustomerId(tx, tables, customerId);

  const feature = yield* tx.one(tables.synza_feature.where({ featureId }));
  if (Option.isNone(feature)) {
    const declared = Array.findFirst(plans, (plan) =>
      Array.findFirst(plan.includes, (item) => item.id === featureId),
    );
    if (Option.isNone(declared)) return yield* new UnknownFeature({ featureId });
    return { kind: declared.value.kind, hasAllocation: false, units: [], remaining: 0n };
  }

  const assignments = yield* tx.all(
    tables.synza_subscription
      .where({ customerId: ownerId, phase: "accepted", endedAt: null })
      .include({ allocations: tables.synza_entitlement.where({ featureId: feature.value.id }) }),
  );
  const allocations = yield* effectiveAllocations(
    tx,
    tables,
    [ownerId],
    assignments,
    now,
    feature.value,
  );

  const units: MeteredAllocation[] = [];
  let remaining = 0n;
  for (const row of allocations) {
    if (row.kind !== "metered" || row.remaining === 0n) continue;
    units.push(row);
    remaining += row.remaining;
  }
  return { kind: feature.value.kind, hasAllocation: allocations.length > 0, units, remaining };
});

// @lat: [[allowance#Allocation ordering]]
function* deductions(units: MeteredAllocation[], amount: bigint) {
  units.sort((a, b) => {
    if (a.resetAt && b.resetAt) return recurringOrder(a, b);
    if (a.resetAt) return -1;
    if (b.resetAt) return 1;
    return Order.String(a.id, b.id);
  });
  let outstanding = amount;
  for (const row of units) {
    const spent = BigIntMath.min(row.remaining, outstanding);
    yield {
      id: row.id,
      changes: {
        balance: row.remaining - spent,
        ...("resetAt" in row && { nextResetAt: row.resetAt }),
      },
    };
    outstanding -= spent;
    if (outstanding === 0n) return;
  }
}

const recurringOrder = Order.Struct({ resetAt: Order.Date, start: Order.Date, id: Order.String });

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

function usageInput<Fields extends Schema.Struct.Fields>(fields: Fields) {
  const decode = Schema.decodeUnknownEffect(Schema.Struct(fields), { onExcessProperty: "error" });
  function invalid(cause: Schema.SchemaError) {
    const key = formatIssue(cause.issue).issues[0]?.path?.[0];
    const field = String(typeof key === "object" ? key.key : (key ?? "input"));
    const error = (message: string) => new InvalidUsageInput({ cause, field, message });
    if (key === undefined) return error("Supply an object with customerId and featureId.");
    if (Object.hasOwn(target, field)) return error(`Use a non-empty string for ${field}.`);
    if (Object.hasOwn(fields, field)) return error(`Use a positive safe integer for ${field}.`);
    return error(`Remove unexpected field ${field}.`);
  }
  return (input: unknown) => decode(input).pipe(Effect.mapError(invalid));
}

type Tables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_subscription"
  | "synza_feature"
  | "synza_entitlement"
  | "synza_plan_feature"
  | "synza_plan_version"
>;

class InvalidUsageInput extends Data.TaggedError("InvalidUsageInput")<{
  cause: Schema.SchemaError;
  field: string;
  message: string;
}> {}
class UnknownFeature extends Data.TaggedError("UnknownFeature")<{ featureId: string }> {
  readonly field = "featureId";
  override readonly message = "Unknown featureId. Use a declared or retained Feature ID.";
}
