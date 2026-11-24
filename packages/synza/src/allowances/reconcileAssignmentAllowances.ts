import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { accountingError, mapAllowanceError } from "./allowance.ts";
import type { AssignmentAllowanceTables } from "./allowance.storage.ts";
import { SynzaError } from "../error/synzaError.ts";
import { validateActivationCoverage } from "./accounting.ts";
import { reconcileEntitlements } from "./evaluation.ts";
import { nonnegativeCounter } from "../jazz/quantity.ts";

// @lat: [[storage#Allowance evaluation]]
// Subscriptions stages verified acceptance first, then calls this in the same
// serializable transaction. This seam neither verifies payment nor accepts writes.
export const reconcileAssignmentAllowances = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentAllowanceTables,
  options: { readonly assignmentId: string; readonly asOf: Date },
) {
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({
      id: options.assignmentId,
    }),
  );
  const assignment = assignments[0];
  if (
    assignments.length !== 1 ||
    assignment === undefined ||
    assignment.activationSequence === null ||
    assignment.effectiveAt === null ||
    assignment.activationAcceptedAt === null ||
    assignment.phase === "scheduled"
  ) {
    return yield* Effect.fail(accountingError());
  }
  const customers = yield* tx.all(
    tables.synza_customers.where({
      id: assignment.customerId,
    }),
  );
  const customer = customers[0];
  if (customers.length !== 1 || customer === undefined) {
    return yield* Effect.fail(accountingError());
  }
  if (customer.removalId !== null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
  }
  const sequence = yield* Effect.try({
    try: () => {
      validateActivationCoverage(assignment);
      nonnegativeCounter(assignment.activationSequence!);
      return nonnegativeCounter(customer.billingSequence);
    },
    catch: () => accountingError(),
  });
  if (sequence < assignment.activationSequence) return yield* Effect.fail(accountingError());
  const terms = yield* tx.all(
    tables.synza_product_features.where({
      planVersionId: assignment.planVersionId,
    }),
  );
  const entitlements = [
    ...(yield* tx.all(
      tables.synza_entitlements.where({
        subscriptionId: assignment.id,
      }),
    )),
  ];
  const features = new Set<string>();
  let inserted = false;
  for (const inclusion of terms) {
    if (features.has(inclusion.featureId)) return yield* Effect.fail(accountingError());
    features.add(inclusion.featureId);
    const matches = entitlements.filter((row) => row.featureId === inclusion.featureId);
    if (matches.length > 1) return yield* Effect.fail(accountingError());
    if (matches.length === 0) {
      entitlements.push(
        yield* tx.insert(tables.synza_entitlements, {
          customerId: assignment.customerId,
          subscriptionId: assignment.id,
          productFeatureId: inclusion.id,
          featureId: inclusion.featureId,
          recordedAt: options.asOf,
          updatedAt: options.asOf,
        }),
      );
      inserted = true;
    }
  }
  if (entitlements.some((row) => !features.has(row.featureId)))
    return yield* Effect.fail(accountingError());
  const reconciled = yield* reconcileEntitlements(tx, tables, {
    entitlements,
    asOf: options.asOf,
    sequence,
  });
  return { changed: inserted || reconciled.changed };
}, Effect.mapError(mapAllowanceError));
