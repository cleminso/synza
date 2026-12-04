import type { QueryBuilder } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";

import type { CheckInput, ReportInput } from "#allowances/accounting.ts";
import { check as checkEffect } from "#allowances/check.ts";
import type { AllowanceTables, Assignment } from "#allowances/evaluate.ts";
import { report as reportEffect } from "#allowances/report.ts";
import { executePromise } from "#runtime/promise.ts";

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
