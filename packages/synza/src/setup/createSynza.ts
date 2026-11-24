import { Effect } from "effect";
import type { Scope } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type { QueryBuilder } from "jazz-tools";
import { check } from "../allowances/check.query.ts";
import { report } from "../allowances/report.command.ts";
import type { AllowanceTables, Assignment } from "../allowances/allowance.storage.ts";
import type { CustomerProvider, CustomerTables } from "../customers/customer.ts";
import { upsertCustomer } from "../customers/upsertCustomer.command.ts";
import { deleteCustomer } from "../customers/deleteCustomer.command.ts";
import type { BillingHttpHandler } from "../http/billing.handler.ts";
import { SynzaError } from "../error/synzaError.ts";
import { executePromise } from "../error/executePromise.ts";
import type { PurchaseInput, SubscribeResult } from "../subscriptions/purchase.ts";

export type SynzaContext<
  SubscriptionQuery extends QueryBuilder<Assignment> = QueryBuilder<Assignment>,
> = {
  readonly db: JazzDb;
  readonly tables: CustomerTables & AllowanceTables<SubscriptionQuery>;
};

// @lat: [[provider#Dedicated integrations]]
// Bind provider operations without importing Stripe or interpreting its facts.
export type SynzaIntegration = {
  readonly customerProvider: CustomerProvider;
  readonly subscribe: (input: PurchaseInput) => Effect.Effect<SubscribeResult, SynzaError>;
};

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
// Contract only. Acquire or borrow storage, check schema compatibility, and await
// active discovery/processing. No initializer exists; binding does not imply readiness.
export type SynzaInitialization<
  E,
  R = never,
  SubscriptionQuery extends QueryBuilder<Assignment> = QueryBuilder<Assignment>,
> = Effect.Effect<SynzaContext<SubscriptionQuery>, E, R | Scope.Scope>;

// @lat: [[boundaries#Execution layers]]
// Internal binding. Keep Customer and transaction state invocation-local.
export function bindSynzaOperations<SubscriptionQuery extends QueryBuilder<Assignment>>(options: {
  readonly context: SynzaContext<SubscriptionQuery>;
  readonly integration: SynzaIntegration;
  readonly handler: BillingHttpHandler;
}) {
  const { db, tables } = options.context;
  const { customerProvider, subscribe } = options.integration;
  const handler = options.handler;
  const effects = {
    check: (input: Parameters<typeof check>[2]) => check(db, tables, input),
    report: (input: Parameters<typeof report>[2]) => report(db, tables, input),
    upsertCustomer: (input: Parameters<typeof upsertCustomer>[2]) =>
      upsertCustomer(db, tables, input, customerProvider).pipe(
        Effect.mapError((error) => new SynzaError(error)),
      ),
    deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
      deleteCustomer(db, tables, input, customerProvider).pipe(
        Effect.mapError((error) => new SynzaError(error)),
      ),
    subscribe,
    handler,
  };
  return {
    effects,
    promise: {
      check: (input: Parameters<typeof check>[2]) => executePromise(effects.check(input)),
      report: (input: Parameters<typeof report>[2]) => executePromise(effects.report(input)),
      upsertCustomer: (input: Parameters<typeof upsertCustomer>[2]) =>
        executePromise(effects.upsertCustomer(input)),
      deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
        executePromise(effects.deleteCustomer(input)),
      subscribe: (input: PurchaseInput) => executePromise(effects.subscribe(input)),
      handler: (request: Request) => executePromise(effects.handler(request)),
    },
  };
}
