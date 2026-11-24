import type { JazzDb } from "jazz-tools/effect";
import { executePromise } from "../error/executePromise.ts";
import type { CheckInput, ReportInput } from "./allowance.ts";
import type { AllowanceTables } from "./allowance.storage.ts";
import { check as checkEffect } from "./check.query.ts";
import { report as reportEffect } from "./report.command.ts";

export function check(db: JazzDb, tables: AllowanceTables, input: CheckInput) {
  return executePromise(checkEffect(db, tables, input), "The allowance operation failed.");
}

export function report(db: JazzDb, tables: AllowanceTables, input: ReportInput) {
  return executePromise(reportEffect(db, tables, input), "The allowance operation failed.");
}
