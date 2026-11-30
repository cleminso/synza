import type { JazzDb } from "jazz-tools/effect";

import { check, report, type AllowanceTables } from "synza";
import { check as checkEffect, report as reportEffect } from "synza/effect";

import type { BillingHttpHandler } from "#http/billing.handler.ts";
import {
  bindSynzaOperations,
  type SynzaContext,
  type SynzaIntegration,
} from "#setup/synza.binding.ts";
import type { SynzaRuntime } from "#setup/synza.runtime.ts";

import { app } from "../test/fixtures/generatedHost/jazz.generated.ts";

type SubscriptionQuery = ReturnType<typeof app.synza_subscriptions.where>;
type EntitlementQuery = ReturnType<typeof app.synza_entitlements.where>;

type WithSubscriptionQuery<Query> = Omit<typeof app, "synza_subscriptions"> & {
  readonly synza_subscriptions: Omit<typeof app.synza_subscriptions, "where"> & {
    where(filter: Parameters<typeof app.synza_subscriptions.where>[0]): Query;
  };
};

type WithoutEntitlementIncludes = Omit<typeof app, "synza_entitlements"> & {
  readonly synza_entitlements: Omit<typeof app.synza_entitlements, "where"> & {
    where(
      filter: Parameters<typeof app.synza_entitlements.where>[0],
    ): Omit<EntitlementQuery, "include">;
  };
};

type WrongTableQuery = Omit<SubscriptionQuery, "_table"> & {
  readonly _table: "unrelated_subscriptions";
};

type IncompatibleInsertQuery = Omit<SubscriptionQuery, "_initType"> & {
  readonly _initType: { readonly unrelatedRequiredColumn: string };
};

const input = { customerId: "customer", featureId: "requests", attemptId: "attempt" };

// @lat: [[setup#Integration configuration and lifecycle#Host-managed generation]]
export function preservesNativeSetupTypes(
  db: JazzDb,
  integration: SynzaIntegration,
  handler: BillingHttpHandler,
  runtime: SynzaRuntime,
) {
  const tables: AllowanceTables<SubscriptionQuery> = app;
  const context: SynzaContext<SubscriptionQuery> = { db, tables: app };
  const binding = bindSynzaOperations({
    context,
    integration,
    handler,
    runtime,
    approvedReturnOrigins: ["https://app.example"],
  });
  const inferredBinding = bindSynzaOperations({
    context: { db, tables: app },
    integration,
    handler,
    runtime,
    approvedReturnOrigins: ["https://app.example"],
  });
  return {
    tables,
    effect: binding.effects.report(input),
    promise: binding.promise.check(input),
    inferredEffect: inferredBinding.effects.check(input),
    inferredPromise: inferredBinding.promise.report(input),
    subscribe: binding.effects.subscribe({
      customerId: "customer",
      planId: "plan",
      successUrl: "/success",
      cancelUrl: "/cancel",
    }),
  };
}

// Existing structural consumers keep their non-generic annotation.
export function acceptsLegacyTables(db: JazzDb, tables: AllowanceTables) {
  return {
    check: check(db, tables, input),
    report: report(db, tables, input),
    checkEffect: checkEffect(db, tables, input),
    reportEffect: reportEffect(db, tables, input),
  };
}

// @lat: [[schema#Representation status#Accounting query validation]]
export function rejectsIncompatibleTables(
  db: JazzDb,
  missingReceipts: Omit<typeof app, "synza_report_receipts">,
  missingIncludes: WithoutEntitlementIncludes,
  wrongTable: WithSubscriptionQuery<WrongTableQuery>,
  wrongInsertMetadata: WithSubscriptionQuery<IncompatibleInsertQuery>,
) {
  return {
    // @ts-expect-error Report acceptance requires durable receipts.
    missingReceipts: report(db, missingReceipts, input),
    // @ts-expect-error Eligibility evaluation requires filtered relational includes.
    missingIncludes: checkEffect(db, missingIncludes, input),
    // @ts-expect-error The relation query must target the actual subscription table.
    wrongTable: check(db, wrongTable, input),
    // @ts-expect-error Relation-query metadata must match the generated target.
    wrongInsertMetadata: reportEffect(db, wrongInsertMetadata, input),
  };
}
