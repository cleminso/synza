import { Cause, Effect, Schema } from "effect";

import type { CustomerPortalResult } from "#customers/portal.ts";
import type { CustomerProfile } from "#customers/profile.ts";
import { CustomerIdSchema, validateCustomerInput } from "#customers/profile.ts";
import { observePublicCause } from "#errors/public.ts";
import { SynzaError } from "#errors/synzaError.ts";
import type { SynzaRuntime } from "#runtime/admission.ts";
import type { SubscribeResult } from "#subscriptions/selection.ts";

import {
  billingCommands,
  billingDefaultBasePath,
  billingHttpMethod,
  type CustomerPortalInput,
  type SubscribeInput,
} from "./protocol.ts";

// @lat: [[billingApi#Customer resolution]]
// Host identify authenticates, resolves the Customer, and authorizes the action.
// Parse input once; trusted calls and webhooks bypass identify.
export type IdentifyContext = { readonly request: Request } & BillingCommand;

export type CustomerIdentity = CustomerProfile & { readonly customerId: string };

export type Identify = (
  context: IdentifyContext,
) => CustomerIdentity | null | Promise<CustomerIdentity | null>;

// @lat: [[billingApi#Client commands]]
// Preserve the original Request for provider ingress. Core owns command transport.
export type BillingHttpHandler<E = SynzaError, R = never> = (
  request: Request,
) => Effect.Effect<Response, E, R>;

export type BillingCommand =
  | { readonly action: "subscribe"; readonly input: SubscribeInput }
  | { readonly action: "customerPortal"; readonly input: CustomerPortalInput };

export type BillingHttpOptions = {
  readonly basePath?: string | undefined;
  readonly identify?: Identify | undefined;
  readonly approvedRequestOrigins?: readonly string[] | undefined;
};

export const subscribeSchema = Schema.Struct({
  planId: Schema.String.check(Schema.isMinLength(1)),
  requestKey: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
  customerId: Schema.optional(CustomerIdSchema),
});
export const portalSchema = Schema.Struct({
  returnUrl: Schema.String,
  customerId: Schema.optional(CustomerIdSchema),
});

const statuses: Readonly<Record<string, number>> = {
  INVALID_INPUT: 400,
  UNAUTHENTICATED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  UNSUPPORTED_MEDIA_TYPE: 415,
  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
  OUTCOME_UNKNOWN: 503,
};
const failure = (code: string, message: string) => new SynzaError({ code, message });
const invalidInput = () => failure("INVALID_INPUT", "Invalid billing input.");
const internalError = () => failure("INTERNAL_ERROR", "Billing execution failed.");

function commandError(error: unknown) {
  const known = error instanceof SynzaError && Object.hasOwn(statuses, error.code);
  const safe = known && error.code !== "INTERNAL_ERROR" ? error : internalError();
  return Response.json(
    { code: safe.code, message: safe.message },
    {
      status: statuses[safe.code],
      ...(safe.code === "METHOD_NOT_ALLOWED" ? { headers: { Allow: billingHttpMethod } } : {}),
    },
  );
}

export function normalizeBillingBasePath(value = billingDefaultBasePath) {
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\p{Cc}\s\\?#%]/u.test(value) ||
    value.includes("//") ||
    value.split("/").some((part) => part === "." || part === "..")
  )
    throw failure("INVALID_INPUT", "Invalid billing base path.");
  return value.replace(/\/$/, "");
}

export function validateBillingHttpOptions(options: BillingHttpOptions) {
  normalizeBillingBasePath(options.basePath);
  if (options.identify !== undefined && typeof options.identify !== "function")
    throw failure("INVALID_INPUT", "Invalid Customer identification configuration.");
  if (options.approvedRequestOrigins !== undefined) {
    if (!Array.isArray(options.approvedRequestOrigins))
      throw failure("INVALID_INPUT", "Invalid approved request origins.");
    for (const value of options.approvedRequestOrigins) {
      if (typeof value !== "string" || !isOrigin(value))
        throw failure("INVALID_INPUT", "Invalid approved request origin.");
    }
  }
}

function isOrigin(value: string) {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin === value;
  } catch {
    return false;
  }
}

// @lat: [[authorization#Host boundary#HTTP controls]]
function checkRequestOrigin(request: Request, approved: readonly string[]) {
  if (!request.headers.has("cookie")) return;
  const origin = request.headers.get("origin");
  if (
    origin === null ||
    !isOrigin(origin) ||
    (origin !== new URL(request.url).origin && !approved.includes(origin))
  )
    throw failure("FORBIDDEN", "Request origin is not approved.");
}

// @lat: [[billingApi#Customer resolution]]
const identifyCommand = Effect.fnUntraced(function* (
  request: Request,
  command: BillingCommand,
  suppliedCustomerId: string | undefined,
  identify: Identify | undefined,
) {
  if (!identify)
    return yield* Effect.fail(failure("UNAUTHENTICATED", "Customer identification is required."));
  const identity = yield* Effect.tryPromise({
    try: async () => identify({ request, ...command }),
    catch: (error) =>
      error instanceof SynzaError && error.code === "FORBIDDEN" ? error : internalError(),
  });
  if (identity === null)
    return yield* Effect.fail(failure("UNAUTHENTICATED", "Customer identification failed."));
  const validated = yield* Effect.try({
    try: () =>
      validateCustomerInput({
        id: identity.customerId,
        email: identity.email,
        name: identity.name,
        metadata: identity.metadata,
      }),
    catch: internalError,
  });
  if (suppliedCustomerId !== undefined) {
    if (suppliedCustomerId !== validated.id)
      return yield* Effect.fail(failure("FORBIDDEN", "Customer identity does not match."));
  }
  return {
    customerId: validated.id,
    ...(validated.email === undefined ? {} : { email: validated.email }),
    ...(validated.name === undefined ? {} : { name: validated.name }),
    ...(validated.metadata === undefined ? {} : { metadata: validated.metadata }),
  };
});

const decodeCommand = Effect.fnUntraced(function* (
  action: BillingCommand["action"],
  body: unknown,
) {
  if (action === "subscribe") {
    const { customerId, ...input } = yield* Schema.decodeUnknownEffect(subscribeSchema)(body);
    return { customerId, command: { action, input } satisfies BillingCommand };
  }
  const { customerId, ...input } = yield* Schema.decodeUnknownEffect(portalSchema)(body);
  return { customerId, command: { action, input } satisfies BillingCommand };
}, Effect.mapError(invalidInput));

// @lat: [[billingApi#Client commands]]
// The request owns one admission. Nested domain operations must not reopen admission.
export function makeBillingHandler(
  options: BillingHttpOptions & {
    readonly runtime: SynzaRuntime;
    readonly webhook: BillingHttpHandler;
    readonly execute: (
      identity: CustomerIdentity,
      command: BillingCommand,
    ) => Effect.Effect<SubscribeResult | CustomerPortalResult, SynzaError>;
  },
): BillingHttpHandler {
  validateBillingHttpOptions(options);
  const root = normalizeBillingBasePath(options.basePath);
  const approved = [...(options.approvedRequestOrigins ?? [])];
  const webhook = options.runtime.guardHandler(options.webhook);
  const execute = Effect.fnUntraced(function* (request: Request, path: string) {
    const action =
      path === `${root}${billingCommands.subscribe.path}`
        ? "subscribe"
        : path === `${root}${billingCommands.customerPortal.path}`
          ? "customerPortal"
          : undefined;
    if (!action) return yield* Effect.fail(failure("NOT_FOUND", "Billing route was not found."));
    if (request.method !== billingHttpMethod)
      return yield* Effect.fail(
        failure("METHOD_NOT_ALLOWED", `Billing commands require ${billingHttpMethod}.`),
      );
    if (!/^application\/json\s*(?:;.*)?$/i.test(request.headers.get("content-type") ?? ""))
      return yield* Effect.fail(
        failure("UNSUPPORTED_MEDIA_TYPE", "Billing commands require application/json."),
      );
    yield* Effect.try({
      try: () => checkRequestOrigin(request, approved),
      catch: (error) =>
        error instanceof SynzaError
          ? error
          : failure("FORBIDDEN", "Request origin is not approved."),
    });
    const body: unknown = yield* Effect.tryPromise({
      try: () => request.json(),
      catch: invalidInput,
    });
    const { customerId, command } = yield* decodeCommand(action, body);
    const identity = yield* identifyCommand(request, command, customerId, options.identify);
    const result = yield* options.execute(identity, command);
    return Response.json(result);
  });
  return (request) => {
    const path = new URL(request.url).pathname;
    if (path === `${root}/webhook`) return webhook(request);
    return options.runtime.guard(execute(request, path)).pipe(
      Effect.tapCause(observePublicCause),
      Effect.catch((error) => Effect.succeed(commandError(error))),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () => Effect.succeed(commandError(internalError())),
      ),
    );
  };
}
