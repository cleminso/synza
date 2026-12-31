/* Bind both server interfaces to the same scoped billing operations. */
import { Effect, Effectable, Struct } from "effect";
import type { Scope } from "effect";

import { listActivity } from "#activity/read.ts";
import type { ActivityInput, ActivityPage } from "#activity/read.ts";
import type { Inputs, Requests, Results } from "#api/commands.ts";
import type { SynzaError } from "#api/error.ts";
import { failure, toSynzaError } from "#api/failure.ts";
import type { ClassifiedFailure } from "#api/failure.ts";
import { errorResponse, handleRequest } from "#api/http.ts";
import type { FinancialPage } from "#api/pagination.ts";
import { previewCatalog, syncCatalog } from "#catalog/publication.ts";
import type { CustomerIdInput } from "#customer/input.ts";
import { deleteCustomer, upsertCustomer } from "#customer/operations.ts";
import type { CustomerInput } from "#customer/operations.ts";
import { customerPortal } from "#customer/portal.ts";
import { getCustomer, listCustomers } from "#customer/read.ts";
import { check, report } from "#entitlement/usage.ts";
import { listInvoices } from "#invoice/list.ts";
import type { InvoiceList } from "#invoice/list.ts";
import { listPaymentMethods } from "#payment-method/list.ts";
import type { PaymentMethodList } from "#payment-method/list.ts";
import { addPaymentMethod, setDefaultPaymentMethod } from "#payment-method/operations.ts";
import type { PurchaseKey } from "#purchase/contracts.ts";
import { purchase } from "#purchase/operations.ts";
import { getPurchase, listPurchases } from "#purchase/read.ts";
import type { PurchaseSummary, PurchaseList } from "#purchase/read.ts";
import { cancel, resume, subscribe } from "#subscription/operations.ts";

import type { BillingContext } from "./context.ts";
import { configurationFailure, resolveOptions } from "./options.ts";
import type { ActionOf, ResolvedOptions, SynzaOptions } from "./options.ts";
import { createRuntime } from "./runtime.ts";

// @lat: [[billingApi#Client commands]]
const commands = {
  customerPortal,
  purchase,
  subscribe,
  cancel,
  resume,
  addPaymentMethod,
  setDefaultPaymentMethod,
} satisfies {
  [A in keyof Requests]: { path: `/api/${A}` };
};
const clientCommands = Object.values(commands);

// @lat: [[billingApi#Execution surfaces]]
export function createSynza<const O extends SynzaOptions>(options: O): Billing<O> {
  return promises(application(options));
}

export interface Billing<O extends SynzaOptions = SynzaOptions> extends ReturnType<
  typeof promises<O>
> {
  readonly options: ResolvedOptions<O>;
}

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
export function createScopedSynza<const O extends SynzaOptions>(options: O): BillingEffect<O> {
  return new BillingEffect(options);
}

export class BillingEffect<O extends SynzaOptions> extends Effectable.Class<
  EffectBilling<O>,
  SynzaError,
  Scope.Scope
> {
  readonly #options: O;

  constructor(options: O) {
    super();
    this.#options = options;
  }

  // The CLI reads the input without acquiring the server. Keep credentials out of spreads.
  get options() {
    return this.#options;
  }

  asEffect(): Effect.Effect<EffectBilling<O>, SynzaError, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.sync(() => application(this.#options)).pipe(Effect.catchDefect(configurationFailure)),
      (billing) => Effect.orDie(billing.close()),
    );
  }
}

export interface EffectBilling<O extends SynzaOptions = SynzaOptions> extends ReturnType<
  typeof application<O>
> {
  readonly options: ResolvedOptions<O>;
}

function application<const O extends SynzaOptions>(input: O) {
  type Plan = O["plans"][number];
  // @lat: [[catalog#Register Plans]]
  // Type-only IDs exclude the historical strings accepted by server methods.
  const $infer: {
    readonly planId: Plan["id"];
    readonly featureId: Plan["includes"][number]["id"];
  } = undefined as never;
  type PlanId = CatalogId<typeof $infer.planId>;
  type FeatureId = CatalogId<typeof $infer.featureId>;
  const options = resolveOptions(input);
  const runtime = createRuntime(options);
  function run<A>(body: (ctx: BillingContext<O>) => Effect.Effect<A, ClassifiedFailure>) {
    return runtime.run(body).pipe(
      Effect.mapError((error) => toSynzaError(error, options.provider.errorCode)),
      Effect.catchDefect((cause) => Effect.fail(failure("INTERNAL_ERROR", cause))),
    );
  }

  function bind<Args extends unknown[], Result>(
    operation: (ctx: BillingContext<O>, ...args: Args) => Effect.Effect<Result, ClassifiedFailure>,
  ) {
    return (...args: Args) => run((ctx) => operation(ctx, ...args));
  }

  // Server commands accept explicit Customer IDs and provider-specific actions.
  const handlers: {
    [A in keyof Requests]: (
      ctx: BillingContext<O>,
      input: Inputs<PlanId>[A],
    ) => Effect.Effect<Results<ActionOf<O>>[A], ClassifiedFailure>;
  } = commands;
  const methods = Struct.map(handlers, Struct.lambda<BoundMethod<O>>(bind));

  // @lat: [[billingApi#Execution surfaces]]
  return {
    $infer,
    options,
    ready: () => runtime.ready,
    close: () => runtime.close,
    previewCatalog: bind(previewCatalog),
    syncCatalog: bind(syncCatalog),
    upsertCustomer: (input: CustomerInput) => run((ctx) => upsertCustomer(ctx, input)),
    getCustomer: (input: CustomerIdInput) => run((ctx) => getCustomer(ctx, input)),
    listCustomers: bind(listCustomers),
    listActivity: bind<[input: ActivityInput], ActivityPage>(listActivity),
    deleteCustomer: (input: CustomerIdInput) => run((ctx) => deleteCustomer(ctx, input)),
    ...methods,
    getPurchase: bind<[input: PurchaseKey], PurchaseSummary | null>(getPurchase),
    listInvoices: bind<[input: FinancialPage], InvoiceList>(listInvoices),
    listPaymentMethods: bind<[input: FinancialPage], PaymentMethodList>(listPaymentMethods),
    listPurchases: bind<[input: FinancialPage], PurchaseList>(listPurchases),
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

interface BoundMethod<O extends SynzaOptions> extends Struct.Lambda {
  <Input, Result>(
    operation: (ctx: BillingContext<O>, input: Input) => Effect.Effect<Result, ClassifiedFailure>,
  ): (input: Input) => Effect.Effect<Result, SynzaError>;
  readonly "~lambda.out": this["~lambda.in"] extends (
    ctx: BillingContext<O>,
    input: infer Input,
  ) => Effect.Effect<infer Result, ClassifiedFailure>
    ? (input: Input) => Effect.Effect<Result, SynzaError>
    : never;
}

function promises<O extends SynzaOptions>(billing: EffectBilling<O>) {
  const { $infer, options, handler, ...operations } = billing;
  return {
    $infer,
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
