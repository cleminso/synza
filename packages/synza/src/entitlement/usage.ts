/* Check access or accept a full deduction against current allowances. */
import {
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
import { declaredFeature } from "#catalog/declarations.ts";
import { requireSynzaCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";

import { featureAllocations } from "./allocations.ts";
import type { Allocation, UsageDecision } from "./allocations.ts";

type Context = Pick<BillingContext, "db" | "tables" | "plans">;
const target = { customerId: Schema.NonEmptyString, featureId: Schema.NonEmptyString };
const usageUnits = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.withDecodingDefault(Effect.succeed(1)),
);

// @lat: [[entitlement#Check Feature access]]
export const check = defineOperation(input({ ...target, required: usageUnits }))(
  Effect.fnUntraced(function* (ctx: Context, request) {
    const { kind, grants } = yield* billingTransaction(ctx.db, (tx) =>
      allowance(tx, ctx, request, "check"),
    );
    if (!grants.length || kind === "boolean") return { allowed: grants.length > 0, balance: null };
    let remaining = 0n;
    for (const grant of grants) remaining += grant.remaining ?? 0n;
    return { allowed: remaining >= BigInt(request.required), balance: { remaining } };
  }),
);

// @lat: [[entitlement#Report access or usage]]
export const report = defineOperation(input({ ...target, amount: usageUnits }))(
  (ctx: Context, request) =>
    billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const units = BigInt(request.amount);
        const { kind, grants } = yield* allowance(tx, ctx, request, { report: units });
        if (kind === "boolean") return { success: grants.length > 0, consumed: null };
        if (!grants.length) return { success: false, consumed: 0n } as const;
        const spendable = [];
        for (const grant of grants) {
          if (grant.remaining !== null && grant.remaining > 0n) spendable.push(grant);
        }
        let needed = units;
        for (const row of spendable.sort(spendingOrder)) {
          const spend = BigIntMath.min(row.remaining, needed);
          yield* tx.update(ctx.tables.synza_entitlement, row.id, {
            balance: row.remaining - spend,
            ...(row.period && { nextResetAt: row.period.resetAt }),
          });
          needed -= spend;
          if (needed === 0n) break;
        }
        return { success: true, consumed: units } as const;
      }),
    ),
);

// @lat: [[allowance#Atomic acceptance]]
const allowance = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  { tables, plans }: Context,
  request: { customerId: string; featureId: string },
  decision: UsageDecision,
) {
  const now = yield* DateTime.nowAsDate;
  const synzaCustomerId = yield* requireSynzaCustomerId(tx, tables, request.customerId);
  const { featureId } = request;
  const stored = yield* tx.one(tables.synza_feature.where({ featureId }));
  if (Option.isNone(stored)) {
    const declared = declaredFeature(plans, featureId);
    if (Option.isNone(declared)) return yield* new UnknownFeature({ featureId });
    return { kind: declared.value.kind, grants: [] };
  }
  const feature = stored.value;
  const grants = yield* featureAllocations(tx, tables, synzaCustomerId, feature, now, decision);
  return { kind: feature.kind, grants };
});

// @lat: [[allowance#Allocation ordering]]
function spendingOrder(a: Allocation, b: Allocation) {
  if (a.period && b.period)
    return (
      Order.Date(a.period.resetAt, b.period.resetAt) ||
      Order.Date(a.period.start, b.period.start) ||
      Order.String(a.id, b.id)
    );
  if (a.period) return -1;
  if (b.period) return 1;
  return Order.String(a.id, b.id);
}

const format = SchemaIssue.makeFormatterStandardSchemaV1();
function input<Fields extends Schema.Struct.Fields>(fields: Fields) {
  const decode = Schema.decodeUnknownEffect(Schema.Struct(fields), { onExcessProperty: "error" });
  return (value: unknown) =>
    decode(value).pipe(
      Effect.mapError((cause) => {
        const key = format(cause.issue).issues[0]?.path?.[0];
        const field =
          key === undefined ? undefined : String(typeof key === "object" ? key.key : key);
        const message = inputMessage(fields, field);
        return new InvalidUsageInput({ field: field ?? "input", message, cause });
      }),
    );
}
function inputMessage(fields: Schema.Struct.Fields, field: string | undefined) {
  if (field === undefined) return "Supply an object with customerId and featureId.";
  if (Object.hasOwn(target, field)) return `Use a non-empty string for ${field}.`;
  if (Object.hasOwn(fields, field)) return `Use a positive safe integer for ${field}.`;
  return `Remove unexpected field ${field}.`;
}
class InvalidUsageInput extends Data.TaggedError("InvalidUsageInput")<{
  field: string;
  message: string;
  cause: Schema.SchemaError;
}> {}
class UnknownFeature extends Data.TaggedError("UnknownFeature")<{ featureId: string }> {
  readonly field = "featureId";
  override readonly message = "Use a declared or retained Feature ID.";
}
