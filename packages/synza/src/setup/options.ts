/* Validate the host configuration and apply Synza defaults. */
import { Predicate, Result, Schema, SchemaIssue } from "effect";
import type { BackendCredential, Jazz } from "jazz-tools/backend";

import { destinationOrigin } from "#api/destinations.ts";
import type { Identify } from "#api/http.ts";
import { decodePlans } from "#catalog/declarations.ts";
import type { DecodedPlans, Plan } from "#catalog/declarations.ts";
import type { CustomerHandlers } from "#customer/notifications.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import type { PaymentProvider } from "#provider.ts";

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
    throw new Error(
      path ? `Invalid Synza configuration at ${path}` : "Invalid Synza configuration",
    );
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
      throw new Error("Invalid Synza configuration at returnUrlBase");
  }
  // Public options and the lazy runtime share these decoded declarations.
  const catalog = decodePlans(plans);
  for (const plan of catalog) {
    for (const price of plan.prices ?? []) options.provider.validatePrice(plan.id, price);
    plan.includes.forEach(Object.freeze);
    Object.freeze(plan.includes);
    if (plan.prices) {
      plan.prices.forEach(Object.freeze);
      Object.freeze(plan.prices);
    }
    Object.freeze(plan);
  }
  return Object.freeze({
    ...options,
    approvedReturnOrigins,
    approvedRequestOrigins,
    plans: Object.freeze(catalog),
    currency,
    basePath: basePath.replace(/\/+$/, "") || "/",
  });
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
  Schema.Struct({
    ...remote,
    secret: nonBlank,
    backendCredential: Schema.optional(Schema.Never),
  }),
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
  provider: Schema.declare(
    (value): value is PaymentProvider =>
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
  on: Schema.optional(
    Schema.Struct({
      "customer.updated": Schema.optional(
        Schema.declare(
          (value): value is NonNullable<CustomerHandlers["customer.updated"]> =>
            typeof value === "function",
        ),
      ),
      "*": Schema.optional(
        Schema.declare(
          (value): value is NonNullable<CustomerHandlers["*"]> => typeof value === "function",
        ),
      ),
    }),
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
