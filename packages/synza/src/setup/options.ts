/* Validate the host configuration and apply Synza defaults. */
import { Effect, Predicate, Result, Schema, SchemaIssue } from "effect";
import type { BackendCredential, Jazz } from "jazz-tools/backend";

import type { Identify } from "#api/authorization.ts";
import { destinationOrigin } from "#api/destinations.ts";
import { failure } from "#api/failure.ts";
import { handlers } from "#api/notifications.ts";
import { FeatureConflict, InvalidCatalog, preparePlans } from "#catalog/declarations.ts";
import type { DecodedPlans, Plan } from "#catalog/declarations.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import type { PaymentAction, PaymentProvider } from "./provider.ts";

export class InvalidConfiguration extends Error {
  // Jiti can load a separate copy of Synza. Identify the field without sharing class identity.
  readonly _tag = "InvalidSynzaConfiguration";
  readonly field: string | undefined;

  constructor(field?: string) {
    super(field ? `Invalid Synza configuration at ${field}` : "Invalid Synza configuration");
    this.field = field;
  }
}

export function configurationFailure(cause: unknown) {
  return cause instanceof InvalidConfiguration ||
    cause instanceof InvalidCatalog ||
    cause instanceof FeatureConflict
    ? Effect.fail(failure("INVALID_INPUT", cause))
    : Effect.die(cause);
}

// Host imports and the CLI can load separate copies of Synza. A spread copy must
// go through validation again, even when it copies every enumerable property.
const resolved = Symbol.for("synza/ResolvedOptions/v1");

export function isResolvedOptions(value: unknown): value is ResolvedOptions {
  return Predicate.hasProperty(value, resolved) && value[resolved] === value;
}

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
export function resolveOptions<const O extends SynzaOptions>(input: O): ResolvedOptions<O>;
export function resolveOptions(input: unknown): ResolvedOptions;
export function resolveOptions(input: unknown) {
  const result = decode(input);
  if (Result.isFailure(result)) {
    // Schema messages can include credentials. Report the field path only.
    const path = formatIssue(result.failure.issue)
      .issues[0]?.path?.map((part) => String(typeof part === "object" ? part.key : part))
      .join(".");
    throw new InvalidConfiguration(path);
  }
  const {
    plans,
    basePath = "/synza",
    currency = "usd",
    approvedReturnOrigins = [],
    approvedRequestOrigins = [],
    ...options
  } = result.success;
  // @lat: [[billingApi#Return destinations]]
  if (options.returnUrlBase !== undefined) {
    const origin = destinationOrigin(options.returnUrlBase);
    if (!origin || !approvedReturnOrigins.includes(origin))
      throw new InvalidConfiguration("returnUrlBase");
  }
  const catalog = preparePlans(plans, (id, price) => options.provider.validatePrice(id, price));
  const resultOptions = {
    ...options,
    approvedReturnOrigins,
    approvedRequestOrigins,
    plans: catalog,
    currency,
    basePath: basePath.replace(/\/+$/, "") || "/",
  };
  Object.defineProperty(resultOptions, resolved, { value: resultOptions });
  return Object.freeze(resultOptions);
}

const nonBlank = Schema.String.check(Schema.isPattern(/\S/));
const remote = { type: Schema.Literal("remote"), url: nonBlank, appId: nonBlank };
// Jazz query types are invariant in extra columns. Check the generated definitions on load.
export type HostApp = Pick<typeof app, "wasmSchema"> & {
  readonly [K in keyof typeof app & `synza_${string}`]: Pick<(typeof app)[K], "_table"> & {
    readonly where: unknown;
  };
};
type HostStorage = { readonly jazz: Jazz; readonly app: HostApp };
type LoadStorage = () => HostStorage | Promise<HostStorage>;

// @lat: [[runtime#Integration configuration and lifecycle#Store examples]]
const Storage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("host"),
    load: Schema.declare((value): value is LoadStorage => typeof value === "function"),
  }),
  Schema.Struct({ type: Schema.Literal("memory") }),
  Schema.Struct({ type: Schema.Literal("sqlite"), path: nonBlank }),
  Schema.Struct({ ...remote, secret: nonBlank, backendCredential: Schema.optional(Schema.Never) }),
  Schema.Struct({
    ...remote,
    secret: Schema.optional(Schema.Never),
    backendCredential: Schema.declare(
      (value): value is BackendCredential => typeof value === "function",
    ),
  }),
]);

const origins = Schema.Array(
  Schema.String.check(Schema.makeFilter((origin) => destinationOrigin(origin) === origin)),
);

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
const Configuration = Schema.Struct({
  plans: Schema.Array(Schema.Unknown),
  on: Schema.optional(handlers),
  provider: Schema.declare(
    (value): value is PaymentProvider<PaymentAction> =>
      Predicate.hasProperty(value, "actionSchema") &&
      Schema.isSchema(value.actionSchema) &&
      Predicate.hasProperty(value, "connect") &&
      typeof value.connect === "function" &&
      Predicate.hasProperty(value, "validatePrice") &&
      typeof value.validatePrice === "function" &&
      Predicate.hasProperty(value, "app") &&
      Predicate.hasProperty(value.app, "wasmSchema") &&
      Predicate.hasProperty(value, "permissions") &&
      Predicate.isObject(value.permissions) &&
      Predicate.hasProperty(value, "destination") &&
      typeof value.destination === "string" &&
      value.destination.trim() !== "" &&
      Predicate.hasProperty(value, "errorCode") &&
      typeof value.errorCode === "function",
  ),
  identify: Schema.optional(
    Schema.declare((value): value is Identify => typeof value === "function"),
  ),
  approvedRequestOrigins: Schema.optional(origins),
  storage: Storage,
  // @lat: [[billingApi#Return destinations]]
  returnUrlBase: Schema.optional(Schema.String),
  approvedReturnOrigins: Schema.optional(origins),
  currency: Schema.optional(Schema.Literals(["usd", "eur"])),
  basePath: Schema.optional(
    Schema.String.check(
      Schema.isPattern(/^\/(?!\/)[^?#%\\\s]*$/),
      Schema.makeFilter((path) => !path.split("/").some((part) => part === "." || part === "..")),
    ),
  ),
});

export interface SynzaOptions extends Schema.Struct.Type<typeof Configuration.fields> {
  readonly plans: readonly Plan[];
}

type Currency<C> = C extends undefined ? "usd" : C;
export type ActionOf<O extends SynzaOptions> =
  O["provider"] extends PaymentProvider<infer Action> ? Action : never;

export interface ResolvedOptions<Options extends SynzaOptions = SynzaOptions> extends SynzaOptions {
  readonly provider: PaymentProvider<ActionOf<Options>>;
  readonly plans: DecodedPlans<Options["plans"]>;
  readonly approvedRequestOrigins: readonly string[];
  readonly approvedReturnOrigins: readonly string[];
  readonly storage: Extract<typeof Storage.Type, { type: Options["storage"]["type"] }>;
  readonly currency: Options extends { readonly currency?: SynzaOptions["currency"] }
    ? Currency<Options["currency"]>
    : "usd";
  readonly basePath: string;
}

const decode = Schema.decodeUnknownResult(Configuration, { onExcessProperty: "error" });
const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();
