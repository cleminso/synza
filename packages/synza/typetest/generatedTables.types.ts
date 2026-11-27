import type { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import { check, report } from "synza";
import {
  check as checkEffect,
  report as reportEffect,
  upsertCustomer,
  type CustomerError,
} from "synza/effect";
import type { CustomerProvider } from "../src/customer/customer.ts";
import { app } from "../test/fixtures/generatedHost/jazz.generated.ts";

// @lat: [[billingApi#Allowance checks and reporting]]
// Compile consumer calls against generated handles, without executing billing work.
export function acceptsGeneratedTables(db: JazzDb, provider: CustomerProvider) {
  const input = { customerId: "customer", featureId: "requests" };
  // @lat: [[billingApi#Server-only Customer methods]]
  // Public setup needs no callback argument or additional Effect service.
  const customer: Effect.Effect<
    {
      readonly id: string;
      readonly email?: string | undefined;
      readonly name?: string | undefined;
      readonly metadata?: Readonly<Record<string, string>> | undefined;
    },
    CustomerError
  > = upsertCustomer(db, app, { id: "customer" }, provider);
  return {
    customer,
    check: check(db, app, input),
    report: report(db, app, { ...input, attemptId: "attempt" }),
    checkEffect: checkEffect(db, app, input),
    reportEffect: reportEffect(db, app, { ...input, attemptId: "attempt" }),
  };
}
