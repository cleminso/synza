import { Effect } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";

import type { BillingReads } from "#billing/billingRead.model.ts";
import { listInvoices, listPaymentMethods } from "#billing/financial.query.ts";
import type { ListFinancialInput } from "#billing/financial.query.ts";
import type { DeclaredFeatureId, DeclaredPlanId, PlanDeclaration } from "#catalog/catalog.model.ts";
import { getCustomer, listCustomers } from "#customer/customer.query.ts";
import type { GetCustomerInput, ListCustomersInput } from "#customer/customer.query.ts";
import type { CustomerProvider, CustomerTables } from "#customer/customer.ts";
import {
  customerPortal,
  type CustomerPortalInput,
  type CreateCustomerPortalSession,
} from "#customer/customerPortal.command.ts";
import { deleteCustomer } from "#customer/deleteCustomer.command.ts";
import {
  upsertCustomerWithNotification,
  type UpsertCustomerInput,
} from "#customer/upsertCustomer.command.ts";
import type { CheckInput, ReportInput } from "#entitlement/entitlement.model.ts";
import { check, report } from "#entitlement/entitlement.service.ts";
import type { AllowanceTables, Assignment } from "#entitlement/entitlement.tables.ts";
import { executePromise } from "#error/executePromise.ts";
import { SynzaError } from "#error/synzaError.ts";
import {
  makeBillingHandler,
  type BillingHttpHandler,
  type BillingHttpOptions,
} from "#http/billing.handler.ts";
import { setupHttpCustomer } from "#http/setupCustomer.service.ts";
import {
  notifySubscriptionChange,
  type SubscriptionCallbacks,
} from "#subscription/callbacks.service.ts";
import type { PurchaseInput } from "#subscription/purchase.model.ts";
import type {
  PurchaseCoreTables,
  PurchaseIntegration,
} from "#subscription/purchaseIntegration.model.ts";
import { subscribe } from "#subscription/subscribe.service.ts";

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
  readonly billingReads: BillingReads;
  readonly createCustomerPortalSession: CreateCustomerPortalSession;
};

// @lat: [[boundaries#Execution layers]]
// Internal composition only; storage initialization and worker ownership stay outside.
// Both host surfaces execute the same guarded operations.
export function bindSynzaOperations<
  Plans extends readonly PlanDeclaration[] = readonly PlanDeclaration[],
  SubscriptionQuery extends QueryBuilder<Assignment> = QueryBuilder<Assignment>,
>(
  options: BillingHttpOptions & {
    readonly context: SynzaContext<SubscriptionQuery>;
    readonly integration: SynzaIntegration;
    readonly handler: BillingHttpHandler;
    readonly runtime: SynzaRuntime;
    readonly on?: SubscriptionCallbacks | undefined;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
) {
  type ConfiguredPurchaseInput = PurchaseInput & { readonly planId: DeclaredPlanId<Plans> };
  type ConfiguredCheckInput = CheckInput & { readonly featureId: DeclaredFeatureId<Plans> };
  type ConfiguredReportInput = ReportInput & { readonly featureId: DeclaredFeatureId<Plans> };
  type ConfiguredListCustomersInput = Omit<ListCustomersInput, "planIds"> & {
    readonly planIds?: readonly DeclaredPlanId<Plans>[] | undefined;
  };
  const { db, tables } = options.context;
  const { customerProvider, purchaseIntegration, billingReads } = options.integration;
  const { guard } = options.runtime;
  const on = options.on ? { ...options.on } : undefined;
  const subscriptionOptions = {
    db,
    tables,
    integration: purchaseIntegration,
    on,
    reads: billingReads,
    returnUrlBase: options.returnUrlBase,
    approvedReturnOrigins: [...options.approvedReturnOrigins],
  };
  const portalOptions = {
    db,
    tables,
    createSession: options.integration.createCustomerPortalSession,
    returnUrlBase: options.returnUrlBase,
    approvedReturnOrigins: subscriptionOptions.approvedReturnOrigins,
  };
  const handler = makeBillingHandler({
    basePath: options.basePath,
    identify: options.identify,
    approvedRequestOrigins: options.approvedRequestOrigins,
    runtime: options.runtime,
    webhook: options.handler,
    execute: Effect.fnUntraced(function* (identity, command) {
      const prepared = yield* setupHttpCustomer(
        {
          db,
          tables,
          customerProvider,
          purchaseIntegration,
          on,
          reads: billingReads,
          returnUrlBase: options.returnUrlBase,
          approvedReturnOrigins: subscriptionOptions.approvedReturnOrigins,
        },
        identity,
        command,
      );
      return yield* prepared.action === "subscribe"
        ? subscribe(subscriptionOptions, prepared.input)
        : customerPortal(portalOptions, prepared.input);
    }),
  });
  const effects = {
    getCustomer: (input: GetCustomerInput) => guard(getCustomer(db, tables, billingReads, input)),
    listCustomers: (input?: ConfiguredListCustomersInput) =>
      guard(listCustomers(db, tables, billingReads, input)),
    listInvoices: (input: ListFinancialInput) =>
      guard(listInvoices(db, tables, billingReads, input)),
    listPaymentMethods: (input: ListFinancialInput) =>
      guard(listPaymentMethods(db, tables, billingReads, input)),
    check: (input: ConfiguredCheckInput) => guard(check<SubscriptionQuery>(db, tables, input)),
    report: (input: ConfiguredReportInput) => guard(report<SubscriptionQuery>(db, tables, input)),
    upsertCustomer: (input: UpsertCustomerInput) =>
      guard(
        upsertCustomerWithNotification(db, tables, input, customerProvider, (customerId) =>
          notifySubscriptionChange({ db, tables, reads: billingReads, on }, customerId),
        ).pipe(Effect.mapError((error) => new SynzaError(error))),
      ),
    deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
      guard(
        deleteCustomer(db, tables, input, customerProvider).pipe(
          Effect.mapError((error) => new SynzaError(error)),
        ),
      ),
    subscribe: (input: ConfiguredPurchaseInput) => guard(subscribe(subscriptionOptions, input)),
    customerPortal: (input: CustomerPortalInput) => guard(customerPortal(portalOptions, input)),
    handler,
  };
  return {
    effects,
    promise: {
      getCustomer: (input: GetCustomerInput) => executePromise(effects.getCustomer(input)),
      listCustomers: (input?: ConfiguredListCustomersInput) =>
        executePromise(effects.listCustomers(input)),
      listInvoices: (input: ListFinancialInput) => executePromise(effects.listInvoices(input)),
      listPaymentMethods: (input: ListFinancialInput) =>
        executePromise(effects.listPaymentMethods(input)),
      check: (input: ConfiguredCheckInput) => executePromise(effects.check(input)),
      report: (input: ConfiguredReportInput) => executePromise(effects.report(input)),
      upsertCustomer: (input: UpsertCustomerInput) => executePromise(effects.upsertCustomer(input)),
      deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
        executePromise(effects.deleteCustomer(input)),
      subscribe: (input: ConfiguredPurchaseInput) => executePromise(effects.subscribe(input)),
      customerPortal: (input: CustomerPortalInput) => executePromise(effects.customerPortal(input)),
      handler: (request: Request) => executePromise(effects.handler(request)),
    },
  };
}
