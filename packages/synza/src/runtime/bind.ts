import { Effect } from "effect";
import type { QueryBuilder } from "jazz-tools";

import type { CheckInput, ReportInput } from "#allowances/accounting.ts";
import { check } from "#allowances/check.ts";
import type { Assignment } from "#allowances/evaluate.ts";
import { report } from "#allowances/report.ts";
import { listInvoices, listPaymentMethods } from "#billing/read.ts";
import type { ListFinancialInput } from "#billing/read.ts";
import type { DeclaredFeatureId, DeclaredPlanId, PlanDeclaration } from "#catalog/declarations.ts";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "#customers/notify.ts";
import {
  customerPortal,
  openPreparedCustomerPortal,
  type CustomerPortalInput,
} from "#customers/portal.ts";
import { getCustomer, listCustomers } from "#customers/read.ts";
import type { GetCustomerInput, ListCustomersInput } from "#customers/read.ts";
import { deleteCustomer } from "#customers/remove.ts";
import { upsertCustomerWithNotification, type UpsertCustomerInput } from "#customers/setup.ts";
import { setupHttpCustomer } from "#customers/setup.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { subscribe, subscribePrepared } from "#subscriptions/select.ts";
import type { PurchaseInput } from "#subscriptions/selection.ts";
import {
  makeBillingHandler,
  type BillingHttpHandler,
  type BillingHttpOptions,
} from "#transport/handler.ts";

import type { SynzaRuntime } from "./admission.ts";
import type { SynzaContext } from "./create.ts";
import { executePromise } from "./promise.ts";

// @lat: [[boundaries#Execution layers]]
// Internal composition only; storage initialization and worker ownership stay outside.
// Both host surfaces execute the same guarded operations.
export const bindSynzaOperations = <
  Plans extends readonly PlanDeclaration[] = readonly PlanDeclaration[],
  SubscriptionQuery extends QueryBuilder<Assignment> = QueryBuilder<Assignment>,
>(
  options: BillingHttpOptions & {
    readonly context: SynzaContext<SubscriptionQuery>;
    readonly handler: BillingHttpHandler;
    readonly runtime: SynzaRuntime;
    readonly on?: SubscriptionCallbacks | undefined;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
) => {
  type ConfiguredPurchaseInput = PurchaseInput & { readonly planId: DeclaredPlanId<Plans> };
  type ConfiguredCheckInput = CheckInput & { readonly featureId: DeclaredFeatureId<Plans> };
  type ConfiguredReportInput = ReportInput & { readonly featureId: DeclaredFeatureId<Plans> };
  type ConfiguredListCustomersInput = Omit<ListCustomersInput, "planIds"> & {
    readonly planIds?: readonly DeclaredPlanId<Plans>[] | undefined;
  };
  const { db, tables, customerProvider, purchaseIntegration, billingReads } = options.context;
  const { guard } = options.runtime;
  const on = options.on ? { ...options.on } : undefined;
  const customerReadOptions = {
    db,
    tables,
    on,
    reads: billingReads,
  };
  const returnOptions = {
    returnUrlBase: options.returnUrlBase,
    approvedReturnOrigins: [...options.approvedReturnOrigins],
  };
  const subscriptionOptions = {
    ...customerReadOptions,
    ...returnOptions,
    integration: purchaseIntegration,
  };
  const portalOptions = {
    db,
    tables,
    createSession: options.context.createCustomerPortalSession,
    ...returnOptions,
  };
  const executeHttp = Effect.fnUntraced(function* (
    identity: Parameters<Parameters<typeof makeBillingHandler>[0]["execute"]>[0],
    command: Parameters<Parameters<typeof makeBillingHandler>[0]["execute"]>[1],
  ) {
    const prepared = yield* setupHttpCustomer(
      {
        ...customerReadOptions,
        ...returnOptions,
        customerProvider,
        purchaseIntegration,
      },
      identity,
      command,
    );
    return yield* prepared.action === "subscribe"
      ? subscribePrepared(subscriptionOptions, prepared.input)
      : openPreparedCustomerPortal(portalOptions, prepared.input);
  });
  const handler = makeBillingHandler({
    basePath: options.basePath,
    identify: options.identify,
    approvedRequestOrigins: options.approvedRequestOrigins,
    runtime: options.runtime,
    webhook: options.handler,
    execute: executeHttp,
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
          notifySubscriptionChange(customerReadOptions, customerId),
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
};
