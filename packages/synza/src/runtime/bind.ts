import { Context, Effect, Layer } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";

import type { CheckInput, ReportInput } from "#allowances/accounting.ts";
import { check } from "#allowances/check.ts";
import type { AllowanceTables, Assignment } from "#allowances/evaluate.ts";
import { report } from "#allowances/report.ts";
import { listInvoices, listPaymentMethods } from "#billing/read.ts";
import type { ListFinancialInput } from "#billing/read.ts";
import type { BillingReads } from "#billing/views.ts";
import type { DeclaredFeatureId, DeclaredPlanId, PlanDeclaration } from "#catalog/declarations.ts";
import type { CustomerProvider } from "#customers/integration.ts";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "#customers/notify.ts";
import {
  customerPortal,
  type CustomerPortalInput,
  type CreateCustomerPortalSession,
} from "#customers/portal.ts";
import type { CustomerTables } from "#customers/profile.ts";
import { getCustomer, listCustomers } from "#customers/read.ts";
import type { GetCustomerInput, ListCustomersInput } from "#customers/read.ts";
import { deleteCustomer } from "#customers/remove.ts";
import { upsertCustomerWithNotification, type UpsertCustomerInput } from "#customers/setup.ts";
import { setupHttpCustomer } from "#customers/setup.ts";
import { SynzaError } from "#errors/synzaError.ts";
import type { PurchaseCoreTables, PurchaseIntegration } from "#subscriptions/integration.ts";
import { subscribe } from "#subscriptions/select.ts";
import type { PurchaseInput } from "#subscriptions/selection.ts";
import {
  makeBillingHandler,
  type BillingHttpHandler,
  type BillingHttpOptions,
} from "#transport/handler.ts";

import type { SynzaRuntime } from "./admission.ts";
import { executePromise } from "./promise.ts";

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

// Provide only the constructed instance context. The caller still owns Clock,
// tracing, interruption, and all unrelated execution services.
export const bindInstanceServices =
  <Services>(context: Context.Context<Services>) =>
  <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    Effect.provideContext(operation, context);

// @lat: [[boundaries#Execution layers]]
// Internal composition only; storage initialization and worker ownership stay outside.
// Both host surfaces execute the same guarded operations.
export const bindSynzaOperations = Effect.fnUntraced(function* <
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
  const executeHttp = Effect.fnUntraced(function* (
    identity: Parameters<Parameters<typeof makeBillingHandler>[0]["execute"]>[0],
    command: Parameters<Parameters<typeof makeBillingHandler>[0]["execute"]>[1],
  ) {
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
      ? Effect.flatMap(Selection, (service) => service.subscribe(prepared.input))
      : Effect.flatMap(Customers, (service) => service.customerPortal(prepared.input));
  });
  const application = {
    getCustomer: (input: GetCustomerInput) => getCustomer(db, tables, billingReads, input),
    listCustomers: (input?: ConfiguredListCustomersInput) =>
      listCustomers(db, tables, billingReads, input),
    listInvoices: (input: ListFinancialInput) => listInvoices(db, tables, billingReads, input),
    listPaymentMethods: (input: ListFinancialInput) =>
      listPaymentMethods(db, tables, billingReads, input),
    check: (input: ConfiguredCheckInput) => check<SubscriptionQuery>(db, tables, input),
    report: (input: ConfiguredReportInput) => report<SubscriptionQuery>(db, tables, input),
    upsertCustomer: (input: UpsertCustomerInput) =>
      upsertCustomerWithNotification(db, tables, input, customerProvider, (customerId) =>
        notifySubscriptionChange({ db, tables, reads: billingReads, on }, customerId),
      ).pipe(Effect.mapError((error) => new SynzaError(error))),
    deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
      deleteCustomer(db, tables, input, customerProvider).pipe(
        Effect.mapError((error) => new SynzaError(error)),
      ),
    subscribe: (input: ConfiguredPurchaseInput) => subscribe(subscriptionOptions, input),
    customerPortal: (input: CustomerPortalInput) => customerPortal(portalOptions, input),
  };
  const Customers =
    Context.Service<
      Pick<typeof application, "upsertCustomer" | "deleteCustomer" | "customerPortal">
    >("synza/runtime/Customers");
  const Selection =
    Context.Service<Pick<typeof application, "subscribe">>("synza/runtime/Selection");
  const Allowances = Context.Service<Pick<typeof application, "check" | "report">>(
    "synza/runtime/Allowances",
  );
  const Queries =
    Context.Service<
      Pick<
        typeof application,
        "getCustomer" | "listCustomers" | "listInvoices" | "listPaymentMethods"
      >
    >("synza/runtime/Queries");
  // Build once in the creation scope, never once per request and never through a
  // second ManagedRuntime. The resulting context contains only instance services.
  const context = yield* Layer.build(
    Layer.mergeAll(
      Layer.succeed(Customers, {
        upsertCustomer: application.upsertCustomer,
        deleteCustomer: application.deleteCustomer,
        customerPortal: application.customerPortal,
      }),
      Layer.succeed(Selection, { subscribe: application.subscribe }),
      Layer.succeed(Allowances, { check: application.check, report: application.report }),
      Layer.succeed(Queries, {
        getCustomer: application.getCustomer,
        listCustomers: application.listCustomers,
        listInvoices: application.listInvoices,
        listPaymentMethods: application.listPaymentMethods,
      }),
    ),
  );
  const bind = bindInstanceServices(context);
  const handler = makeBillingHandler({
    basePath: options.basePath,
    identify: options.identify,
    approvedRequestOrigins: options.approvedRequestOrigins,
    runtime: options.runtime,
    webhook: options.handler,
    execute: (identity, command) => bind(executeHttp(identity, command)),
  });
  const effects = {
    getCustomer: (input: GetCustomerInput) =>
      guard(bind(Effect.flatMap(Queries, (service) => service.getCustomer(input)))),
    listCustomers: (input?: ConfiguredListCustomersInput) =>
      guard(bind(Effect.flatMap(Queries, (service) => service.listCustomers(input)))),
    listInvoices: (input: ListFinancialInput) =>
      guard(bind(Effect.flatMap(Queries, (service) => service.listInvoices(input)))),
    listPaymentMethods: (input: ListFinancialInput) =>
      guard(bind(Effect.flatMap(Queries, (service) => service.listPaymentMethods(input)))),
    check: (input: ConfiguredCheckInput) =>
      guard(bind(Effect.flatMap(Allowances, (service) => service.check(input)))),
    report: (input: ConfiguredReportInput) =>
      guard(bind(Effect.flatMap(Allowances, (service) => service.report(input)))),
    upsertCustomer: (input: UpsertCustomerInput) =>
      guard(bind(Effect.flatMap(Customers, (service) => service.upsertCustomer(input)))),
    deleteCustomer: (input: Parameters<typeof deleteCustomer>[2]) =>
      guard(bind(Effect.flatMap(Customers, (service) => service.deleteCustomer(input)))),
    subscribe: (input: ConfiguredPurchaseInput) =>
      guard(bind(Effect.flatMap(Selection, (service) => service.subscribe(input)))),
    customerPortal: (input: CustomerPortalInput) =>
      guard(bind(Effect.flatMap(Customers, (service) => service.customerPortal(input)))),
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
});
