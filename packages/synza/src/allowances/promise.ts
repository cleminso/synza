import type { JazzDb } from "jazz-tools/effect";
import type { QueryBuilder } from "jazz-tools";
import { executePromise } from "../error/executePromise.ts";
import type { CheckInput, ReportInput } from "./allowance.ts";
import type { AllowanceTables, Assignment } from "./allowance.storage.ts";
import { check as checkEffect } from "./check.query.ts";
import { report as reportEffect } from "./report.command.ts";

export function check<SubscriptionQuery extends QueryBuilder<Assignment>>(
  db: JazzDb,
  tables: AllowanceTables<SubscriptionQuery>,
  input: CheckInput,
) {
  return executePromise(checkEffect(db, tables, input), "The allowance operation failed.");
}

export function report<SubscriptionQuery extends QueryBuilder<Assignment>>(
  db: JazzDb,
  tables: AllowanceTables<SubscriptionQuery>,
  input: ReportInput,
) {
  return executePromise(reportEffect(db, tables, input), "The allowance operation failed.");
}
