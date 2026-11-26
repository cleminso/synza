import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type { QueryBuilder } from "jazz-tools";
import { check, report } from "../entitlement/entitlement.service.ts";
import type { AllowanceTables, Assignment } from "../entitlement/entitlement.tables.ts";
import type { CustomerProvider, CustomerTables } from "../customer/customer.ts";
import { upsertCustomer } from "../customer/upsertCustomer.command.ts";
import { deleteCustomer } from "../customer/deleteCustomer.command.ts";
import type { BillingHttpHandler } from "../http/billing.handler.ts";
import { SynzaError } from "../error/synzaError.ts";
import { executePromise } from "../error/executePromise.ts";
import type { PurchaseInput, SubscribeResult } from "../subscription/purchase.model.ts";
import type { SynzaRuntime } from "./synza.runtime.ts";

export type SynzaContext<
  SubscriptionQuery extends QueryBuilder<Assignment> = QueryBuilder<Assignment>,
> = {
  readonly db: JazzDb;
  readonly tables: CustomerTables & AllowanceTables<SubscriptionQuery>;
};

// @lat: [[provider#Dedicated integrations]]
export type SynzaIntegration = {
  readonly customerProvider: CustomerProvider;
  readonly subscribe: (input: PurchaseInput) => Effect.Effect<SubscribeResult, SynzaError>;
};

// @lat: [[boundaries#Execution layers]]
// Internal composition only; storage initialization and worker ownership stay outside.
// Both host surfaces execute the same guarded operations.
export function bindSynzaOperations<SubscriptionQuery extends QueryBuilder<Assignment>>(options: {
  readonly context: SynzaContext<SubscriptionQuery>;
  readonly integration: SynzaIntegration;
  readonly handler: BillingHttpHandler;
  readonly runtime: SynzaRuntime;
}) {
  const { db, tables } = options.context;
  const { customerProvider, subscribe } = options.integration;
  const { guard, guardHandler } = options.runtime;
  const effects = {
    check: (input: Parameters<typeof check>[2]) => guard(check(db, tables, input)),
    report: (input: Parameters<typeof report>[2]) => guard(report(db, tables, input)),
    upsertCustomer: (input: Parameters<typeof upsertCustomer>[2]) =>
      guard(
        upsertCustomer(db, tables, input, customerProvider).pipe(
          Effect.mapError((error) => new SynzaError(error)),
        ),
      ),
    deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
      guard(
        deleteCustomer(db, tables, input, customerProvider).pipe(
          Effect.mapError((error) => new SynzaError(error)),
        ),
      ),
    subscribe: (input: PurchaseInput) => guard(subscribe(input)),
    handler: guardHandler(options.handler),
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
