/* Bind both server interfaces to the same scoped billing operations. */
import { Effect } from "effect";
import type { Scope } from "effect";

import { failure, toSynzaError } from "#api/error.ts";
import { errorResponse, handleRequest } from "#api/http.ts";
import type { FinancialPage } from "#api/pagination.ts";
import type { SynzaError } from "#api/publicError.ts";
import { FeatureConflict, InvalidCatalog } from "#catalog/declarations.ts";
import { publishCatalog } from "#catalog/publication.ts";
import type { PublicationApproval } from "#catalog/publication.ts";
import type { CustomerIdInput } from "#customer/input.ts";
import { deleteCustomer, upsertCustomer } from "#customer/operations.ts";
import type { CustomerInput } from "#customer/operations.ts";
import { getCustomer, listCustomers } from "#customer/read.ts";
import type { CustomerQuery } from "#customer/read.ts";
import { check, report } from "#entitlement/usage.ts";
import { listInvoices } from "#invoice/list.ts";
import type { InvoiceList } from "#invoice/list.ts";
import { listPaymentMethods } from "#payment-method/list.ts";
import type { PaymentMethodList } from "#payment-method/list.ts";
import type { PurchaseKey } from "#purchase/input.ts";
import { getPurchase, listPurchases, purchase } from "#purchase/operations.ts";
import type { PurchaseInput, PurchaseSummary, PurchaseList } from "#purchase/operations.ts";
import type { PurchaseResult } from "#purchase/response.ts";
import type { RenewalInput, SubscribeInput, SubscribeResult } from "#subscription/api.ts";
import { cancel, resume, subscribe } from "#subscription/operations.ts";

import type { BillingContext } from "./context.ts";
import { InvalidConfiguration, resolveOptions } from "./options.ts";
import type { ActionOf, ResolvedOptions, SynzaOptions } from "./options.ts";
import { createRuntime } from "./runtime.ts";

// @lat: [[billingApi#Execution surfaces]]
export function createSynza<const O extends SynzaOptions>(options: O): Billing<O> {
  return promises(application(options));
}

export interface Billing<O extends SynzaOptions = SynzaOptions> extends ReturnType<
  typeof promises<O>
> {
  readonly options: ResolvedOptions<O>;
}

// @lat: [[runtime#Runtime lifetime]]
export function createScopedSynza<const O extends SynzaOptions>(
  options: O,
): Effect.Effect<EffectBilling<O>, SynzaError, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => application(options)).pipe(
      Effect.catchDefect((cause) =>
        cause instanceof InvalidConfiguration ||
        cause instanceof InvalidCatalog ||
        cause instanceof FeatureConflict
          ? Effect.fail(failure("INVALID_INPUT", cause))
          : Effect.die(cause),
      ),
    ),
    (billing) => Effect.orDie(billing.close()),
  );
}

export interface EffectBilling<O extends SynzaOptions = SynzaOptions> extends ReturnType<
  typeof application<O>
> {
  readonly options: ResolvedOptions<O>;
}

function application<const O extends SynzaOptions>(input: O) {
  type Plan = O["plans"][number];
  type PlanId = CatalogId<Plan["id"]>;
  type FeatureId = CatalogId<Plan["includes"][number]["id"]>;
  const options = resolveOptions(input);
  const runtime = createRuntime(options);
  function run<A, E>(body: (ctx: BillingContext<O>) => Effect.Effect<A, E>) {
    return runtime.run(body).pipe(
      Effect.mapError((error) => toSynzaError(error, options.provider.errorCode)),
      Effect.catchDefect((cause) => Effect.fail(failure("INTERNAL_ERROR", cause))),
    );
  }
  return {
    options,
    ready: () => runtime.ready,
    close: () => runtime.close,
    publishCatalog: (approval: PublicationApproval) => run((ctx) => publishCatalog(ctx, approval)),
    upsertCustomer: (input: CustomerInput) => run((ctx) => upsertCustomer(ctx, input)),
    getCustomer: (input: CustomerIdInput) => run((ctx) => getCustomer(ctx, input)),
    listCustomers: (input?: CustomerQuery) => run((ctx) => listCustomers(ctx, input)),
    deleteCustomer: (input: CustomerIdInput) => run((ctx) => deleteCustomer(ctx, input)),
    subscribe: (
      input: SubscribeInput<PlanId>,
    ): Effect.Effect<SubscribeResult<ActionOf<O>>, SynzaError> =>
      run((ctx) => subscribe(ctx, input)),
    cancel: (input: RenewalInput<PlanId>) => run((ctx) => cancel(ctx, input)),
    resume: (input: RenewalInput<PlanId>) => run((ctx) => resume(ctx, input)),
    purchase: (
      input: PurchaseInput<PlanId>,
    ): Effect.Effect<PurchaseResult<ActionOf<O>>, SynzaError> => run((ctx) => purchase(ctx, input)),
    getPurchase: (input: PurchaseKey): Effect.Effect<PurchaseSummary | null, SynzaError> =>
      run((ctx) => getPurchase(ctx, input)),
    listInvoices: (input: FinancialPage): Effect.Effect<InvoiceList, SynzaError> =>
      run((ctx) => listInvoices(ctx, input)),
    listPaymentMethods: (input: FinancialPage): Effect.Effect<PaymentMethodList, SynzaError> =>
      run((ctx) => listPaymentMethods(ctx, input)),
    listPurchases: (input: FinancialPage): Effect.Effect<PurchaseList, SynzaError> =>
      run((ctx) => listPurchases(ctx, input)),
    check: (input: Usage<FeatureId> & { readonly required?: number }) =>
      run((ctx) => check(ctx, input)),
    report: (input: Usage<FeatureId> & { readonly amount?: number }) =>
      run((ctx) => report(ctx, input)),
    handler: (request: Request) =>
      run((ctx) => handleRequest(ctx, request)).pipe(
        Effect.catch((error) => Effect.succeed(errorResponse(error))),
      ),
  };
}

function promises<O extends SynzaOptions>(billing: EffectBilling<O>) {
  return {
    options: billing.options,
    ready: promise(billing.ready),
    close: promise(billing.close),
    publishCatalog: promise(billing.publishCatalog),
    upsertCustomer: promise(billing.upsertCustomer),
    getCustomer: promise(billing.getCustomer),
    listCustomers: promise(billing.listCustomers),
    deleteCustomer: promise(billing.deleteCustomer),
    subscribe: promise(billing.subscribe),
    cancel: promise(billing.cancel),
    resume: promise(billing.resume),
    purchase: promise(billing.purchase),
    getPurchase: promise(billing.getPurchase),
    listPurchases: promise(billing.listPurchases),
    listInvoices: promise(billing.listInvoices),
    listPaymentMethods: promise(billing.listPaymentMethods),
    check: promise(billing.check),
    report: promise(billing.report),
    handler: (request: Request) =>
      Effect.runPromise(billing.handler(request), { signal: request.signal }),
  };
}

function promise<Args extends unknown[], A>(
  operation: (...args: Args) => Effect.Effect<A, SynzaError>,
) {
  return (...args: Args) => Effect.runPromise(operation(...args));
}

// @lat: [[billingApi#Shared representations]]
// Keep literal completions without excluding historical IDs.
type CatalogId<Id extends string> = Id | (string & {});

interface Usage<FeatureId> {
  readonly customerId: string;
  readonly featureId: FeatureId;
}
