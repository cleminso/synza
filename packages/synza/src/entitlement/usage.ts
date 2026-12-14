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
import { type JazzDb, JazzError, type JazzTransaction } from "jazz-tools/effect";

import type { Plan } from "#catalog/declarations.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import { effectiveAllocations, type MeteredAllocation } from "./summary.ts";

type Tables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_feature"
  | "synza_subscription"
  | "synza_entitlement"
  | "synza_plan_feature"
>;

class InvalidInput extends Data.TaggedError("INVALID_INPUT")<{
  cause: Schema.SchemaError;
  field: string;
  message: string;
}> {}
class UnknownFeature extends Data.TaggedError("INVALID_INPUT")<{ featureId: string }> {
  readonly field = "featureId";
  override readonly message = "Unknown featureId. Use a declared or retained Feature ID.";
}
class MissingCustomer extends Data.TaggedError("NOT_FOUND")<{ customerId: string }> {}
class UncertainAllowance extends Data.TaggedError("OUTCOME_UNKNOWN")<{ cause: JazzError }> {}

const target = { customerId: Schema.NonEmptyString, featureId: Schema.NonEmptyString };
const quantity = Schema.optional(Schema.Int.check(Schema.isGreaterThan(0)));
const strict = { onExcessProperty: "error" } as const;
const decodeCheck = Schema.decodeUnknownEffect(
  Schema.Struct({ ...target, required: quantity }),
  strict,
);
const decodeReport = Schema.decodeUnknownEffect(
  Schema.Struct({ ...target, amount: quantity }),
  strict,
);
const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

function invalid(quantityField: "amount" | "required") {
  return (cause: Schema.SchemaError) => {
    const key = formatIssue(cause.issue).issues[0]?.path?.[0];
    const field = String(typeof key === "object" ? key.key : (key ?? "input"));
    const error = (message: string) => new InvalidInput({ cause, field, message });
    if (key === undefined) return error("Supply an object with customerId and featureId.");
    if (field === quantityField) return error(`Use a positive safe integer for ${field}.`);
    if (Object.hasOwn(target, field)) return error(`Use a non-empty string for ${field}.`);
    return error(`Remove unexpected field ${field}.`);
  };
}

// @lat: [[allowance#Atomic acceptance]]
const allowance = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  plans: readonly Plan[],
  request: { readonly customerId: string; readonly featureId: string },
) {
  const { customerId, featureId } = request;
  const now = yield* DateTime.nowAsDate;
  const customer = yield* tx.one(tables.synza_customer.where({ customerId }));
  if (Option.isNone(customer)) return yield* new MissingCustomer({ customerId });
  const feature = yield* tx.one(tables.synza_feature.where({ featureId }));
  if (Option.isNone(feature)) {
    const declared = Array.findFirst(plans, (plan) =>
      Array.findFirst(plan.includes, (item) => item.id === featureId),
    );
    if (Option.isNone(declared)) return yield* new UnknownFeature({ featureId });
    return { kind: declared.value.kind, hasAllocation: false, units: [], remaining: 0n };
  }
  const id = customer.value.id;
  const subscriptions = yield* tx.all(tables.synza_subscription.where({ customerId: id }));
  const allocations = yield* effectiveAllocations(
    tx,
    tables,
    id,
    subscriptions,
    now,
    feature.value.id,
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

// @lat: [[allowance#Uncertain acceptance]]
function acceptanceError<E>(error: E) {
  if (error instanceof JazzError && error.operation === "serializableTransaction") {
    return new UncertainAllowance({ cause: error });
  }
  return error;
}

// @lat: [[entitlement#Check Feature access]]
export const check = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: Tables,
  plans: readonly Plan[],
  input: unknown,
) {
  const request = yield* decodeCheck(input).pipe(Effect.mapError(invalid("required")));
  const { kind, hasAllocation, remaining } = yield* billingTransaction(db, (tx) =>
    allowance(tx, tables, plans, request),
  ).pipe(Effect.mapError(acceptanceError));
  if (!hasAllocation) return { allowed: false, balance: null };
  if (kind === "boolean") return { allowed: true, balance: null };
  return { allowed: remaining >= BigInt(request.required ?? 1), balance: { remaining } };
});

// @lat: [[allowance#Allocation ordering]]
const recurringOrder = Order.Struct({
  resetAt: Order.Date,
  start: Order.Date,
  id: Order.String,
});

// @lat: [[entitlement#Report access or usage]]
export const report = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: Tables,
  plans: readonly Plan[],
  input: unknown,
) {
  const request = yield* decodeReport(input).pipe(Effect.mapError(invalid("amount")));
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

      units.sort((a, b) => {
        if (a.resetAt && b.resetAt) return recurringOrder(a, b);
        if (a.resetAt) return -1;
        if (b.resetAt) return 1;
        return Order.String(a.id, b.id);
      });
      let outstanding = amount;
      for (const row of units) {
        const deduction = BigIntMath.min(row.remaining, outstanding);
        yield* tx.update(tables.synza_entitlement, row.id, {
          balance: row.remaining - deduction,
          ...("resetAt" in row && { nextResetAt: row.resetAt }),
        });
        outstanding -= deduction;
        if (outstanding === 0n) break;
      }
      return { success: true, consumed: amount } as const;
    }),
  ).pipe(Effect.mapError(acceptanceError));
});
