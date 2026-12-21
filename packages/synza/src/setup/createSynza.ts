/* Bind both server interfaces to the same scoped billing operations. */
import { Effect, Struct } from "effect";
import type { Scope } from "effect";

import type { SynzaError } from "#api/error.ts";
import { failure, toSynzaError } from "#api/failure.ts";
import type { ClassifiedFailure } from "#api/failure.ts";
import { errorResponse, handleRequest } from "#api/http.ts";
import type { FinancialPage } from "#api/pagination.ts";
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
import { purchaseCommand } from "#purchase/http.ts";
import type { PurchaseKey } from "#purchase/input.ts";
import { getPurchase, listPurchases, purchase } from "#purchase/operations.ts";
import type { PurchaseInput, PurchaseSummary, PurchaseList } from "#purchase/operations.ts";
import type { PurchaseResult } from "#purchase/response.ts";
import type { RenewalInput, SubscribeInput, SubscribeResult } from "#subscription/api.ts";
import { subscriptionCommands } from "#subscription/http.ts";
import { cancel, resume } from "#subscription/renewal.ts";
import { subscribe } from "#subscription/subscribe.ts";

import type { BillingContext } from "./context.ts";
import { InvalidConfiguration, resolveOptions } from "./options.ts";
import type { ActionOf, ResolvedOptions, SynzaOptions } from "./options.ts";
import { createRuntime } from "./runtime.ts";

// @lat: [[billingApi#Client commands]]
const clientCommands = [...subscriptionCommands, purchaseCommand];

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
  function run<A>(body: (ctx: BillingContext<O>) => Effect.Effect<A, ClassifiedFailure>) {
    return runtime.run(body).pipe(
      Effect.mapError((error) => toSynzaError(error, options.provider.errorCode)),
      Effect.catchDefect((cause) => Effect.fail(failure("INTERNAL_ERROR", cause))),
    );
  }

  // @lat: [[billingApi#Execution surfaces]]
  // Only this list exposes operations to the host. HTTP has its own allowlist.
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
      run((ctx) => handleRequest(ctx, request, clientCommands)).pipe(
        Effect.catch((error) => Effect.succeed(errorResponse(error))),
      ),
  };
}

function promises<O extends SynzaOptions>(billing: EffectBilling<O>) {
  const { options, handler, ...operations } = billing;
  return {
    options,
    ...Struct.map(operations, promise),
    handler: (request: Request) => Effect.runPromise(handler(request), { signal: request.signal }),
  };
}

interface PromiseMethod extends Struct.Lambda {
  <Args extends unknown[], A>(
    operation: (...args: Args) => Effect.Effect<A, SynzaError>,
  ): (...args: Args) => Promise<A>;
  readonly "~lambda.out": this["~lambda.in"] extends (
    ...args: infer Args
  ) => Effect.Effect<infer A, SynzaError>
    ? (...args: Args) => Promise<A>
    : never;
}
const promise = Struct.lambda<PromiseMethod>(
  (operation) =>
    (...args) =>
      Effect.runPromise(operation(...args)),
);

// @lat: [[billingApi#Shared representations]]
// Keep literal completions without excluding historical IDs.
type CatalogId<Id extends string> = Id | (string & {});

interface Usage<FeatureId> {
  readonly customerId: string;
  readonly featureId: FeatureId;
}
