import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import { SynzaError } from "../error/synzaError.ts";
import type { CheckInput, ReportInput } from "./allowance.ts";
import type { AllowanceTables } from "./allowance.storage.ts";
import { check as checkEffect } from "./check.query.ts";
import { report as reportEffect } from "./report.command.ts";

// @lat: [[billingApi#Execution surfaces]]
// Native execution preserves typed errors. Keep unexpected defects safe for callers.
async function execute<A>(operation: Effect.Effect<A, SynzaError>): Promise<A> {
  return Effect.runPromise(operation).catch((error: unknown) => {
    throw error instanceof SynzaError
      ? error
      : new SynzaError({ code: "INTERNAL_ERROR", message: "The allowance operation failed." });
  });
}

export function check(db: JazzDb, tables: AllowanceTables, input: CheckInput) {
  return execute(checkEffect(db, tables, input));
}

export function report(db: JazzDb, tables: AllowanceTables, input: ReportInput) {
  return execute(reportEffect(db, tables, input));
}
