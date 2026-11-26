import type { JazzDb } from "jazz-tools/effect";
import type { QueryBuilder } from "jazz-tools";
import { executePromise } from "../error/executePromise.ts";
import type { CheckInput, ReportInput } from "./entitlement.model.ts";
import type { AllowanceTables, Assignment } from "./entitlement.tables.ts";
import { check as checkEffect, report as reportEffect } from "./entitlement.service.ts";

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
