import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type { QueryBuilder } from "jazz-tools";
import { check, report } from "../entitlement/entitlement.service.ts";
import type { CheckInput, ReportInput } from "../entitlement/entitlement.model.ts";
import type { AllowanceTables, Assignment } from "../entitlement/entitlement.tables.ts";
import type { CustomerProvider, CustomerTables } from "../customer/customer.ts";
import {
  upsertCustomerWithNotification,
  type UpsertCustomerInput,
} from "../customer/upsertCustomer.command.ts";
import { deleteCustomer } from "../customer/deleteCustomer.command.ts";
import type { BillingHttpHandler } from "../http/billing.handler.ts";
import { SynzaError } from "../error/synzaError.ts";
import { executePromise } from "../error/executePromise.ts";
import type { PurchaseInput } from "../subscription/purchase.model.ts";
import type {
  PurchaseCoreTables,
  PurchaseIntegration,
} from "../subscription/purchaseIntegration.model.ts";
import { subscribe } from "../subscription/subscribe.service.ts";
import {
  notifySubscriptionChange,
  type SubscriptionCallbacks,
} from "../subscription/callbacks.service.ts";
import type { SynzaRuntime } from "./synza.runtime.ts";

export type SynzaContext<
  SubscriptionQuery extends QueryBuilder<Assignment> = QueryBuilder<Assignment>,
> = {
  readonly db: JazzDb;
  readonly tables: CustomerTables & AllowanceTables<SubscriptionQuery> & PurchaseCoreTables;
};

// @lat: [[provider#Dedicated integrations]]
export type SynzaIntegration = {
  readonly customerProvider: CustomerProvider;
  readonly purchaseIntegration: PurchaseIntegration<SynzaError>;
};

// @lat: [[boundaries#Execution layers]]
// Internal composition only; storage initialization and worker ownership stay outside.
// Both host surfaces execute the same guarded operations.
export function bindSynzaOperations<SubscriptionQuery extends QueryBuilder<Assignment>>(options: {
  readonly context: SynzaContext<SubscriptionQuery>;
  readonly integration: SynzaIntegration;
  readonly handler: BillingHttpHandler;
  readonly runtime: SynzaRuntime;
  readonly on?: SubscriptionCallbacks | undefined;
  readonly returnUrlBase?: string | undefined;
  readonly approvedReturnOrigins: readonly string[];
}) {
  const { db, tables } = options.context;
  const { customerProvider, purchaseIntegration } = options.integration;
  const { guard, guardHandler } = options.runtime;
  const on = options.on ? { ...options.on } : undefined;
  const subscriptionOptions = {
    db,
    tables,
    integration: purchaseIntegration,
    on,
    returnUrlBase: options.returnUrlBase,
    approvedReturnOrigins: [...options.approvedReturnOrigins],
  };
  const effects = {
    check: (input: CheckInput) => guard(check<SubscriptionQuery>(db, tables, input)),
    report: (input: ReportInput) => guard(report<SubscriptionQuery>(db, tables, input)),
    upsertCustomer: (input: UpsertCustomerInput) =>
      guard(
        upsertCustomerWithNotification(db, tables, input, customerProvider, (customerId) =>
          notifySubscriptionChange(on, customerId),
        ).pipe(Effect.mapError((error) => new SynzaError(error))),
      ),
    deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
      guard(
        deleteCustomer(db, tables, input, customerProvider).pipe(
          Effect.mapError((error) => new SynzaError(error)),
        ),
      ),
    subscribe: (input: PurchaseInput) => guard(subscribe(subscriptionOptions, input)),
    handler: guardHandler(options.handler),
  };
  return {
    effects,
    promise: {
      check: (input: CheckInput) => executePromise(effects.check(input)),
      report: (input: ReportInput) => executePromise(effects.report(input)),
      upsertCustomer: (input: UpsertCustomerInput) => executePromise(effects.upsertCustomer(input)),
      deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
        executePromise(effects.deleteCustomer(input)),
      subscribe: (input: PurchaseInput) => executePromise(effects.subscribe(input)),
      handler: (request: Request) => executePromise(effects.handler(request)),
    },
  };
}
