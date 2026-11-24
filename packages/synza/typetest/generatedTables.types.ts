import type { JazzDb } from "jazz-tools/effect";
import { check, report } from "synza";
import { check as checkEffect, report as reportEffect } from "synza/effect";
import { app } from "../test/fixtures/generatedHost/jazz.generated.ts";

// @lat: [[billingApi#Allowance checks and reporting]]
// Compile consumer calls against generated handles, without executing billing work.
export function acceptsGeneratedTables(db: JazzDb) {
  const input = { customerId: "customer", featureId: "requests" };
  return {
    check: check(db, app, input),
    report: report(db, app, { ...input, attemptId: "attempt" }),
    checkEffect: checkEffect(db, app, input),
    reportEffect: reportEffect(db, app, { ...input, attemptId: "attempt" }),
  };
}
