/* Validate the host configuration and apply Synza defaults. */
import { Result, Schema, SchemaIssue } from "effect";
import type { schema as s } from "jazz-tools";
import type { BackendCredential } from "jazz-tools/backend";

import { destinationOrigin } from "#api/destinations.ts";
import type { Destinations } from "#api/destinations.ts";
import { decodePlans } from "#catalog/declarations.ts";
import type { DecodedPlans, Plan } from "#catalog/declarations.ts";

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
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
    ...options
  } = result.success;
  // @lat: [[billingApi#Return destinations]]
  if (options.returnUrlBase !== undefined) {
    const origin = destinationOrigin(options.returnUrlBase);
    if (!origin || !approvedReturnOrigins.includes(origin))
      throw new Error("Invalid Synza configuration at returnUrlBase");
  }
  return {
    ...options,
    approvedReturnOrigins,
    plans: decodePlans(plans),
    currency,
    basePath: basePath.replace(/\/+$/, "") || "/",
  };
}

const nonBlank = Schema.String.check(Schema.isPattern(/\S/));
const remote = { type: Schema.Literal("remote"), url: nonBlank, appId: nonBlank };

// @lat: [[runtime#Integration configuration and lifecycle#Store examples]]
const Storage = Schema.Union([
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

const Table = Schema.declare(
  (value): value is s.SchemaTables[string] =>
    typeof value === "object" &&
    value !== null &&
    "__jazzTableDefinition" in value &&
    value.__jazzTableDefinition === true,
);
const Plugin = Schema.Struct({
  id: nonBlank,
  payment: Schema.optional(Schema.Literal(true)),
  tables: Schema.Record(nonBlank, Table),
});
export interface SynzaPlugin extends Schema.Struct.Type<typeof Plugin.fields> {}

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
const Configuration = Schema.Struct({
  plans: Schema.Array(Schema.Unknown),
  plugins: Schema.Array(Plugin),
  storage: Storage,
  // @lat: [[billingApi#Return destinations]]
  returnUrlBase: Schema.optional(Schema.String),
  approvedReturnOrigins: Schema.optional(
    Schema.Array(
      Schema.String.check(Schema.makeFilter((origin) => destinationOrigin(origin) === origin)),
    ),
  ),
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
  readonly plugins: readonly SynzaPlugin[];
}

type DecodedPlugins<Plugins extends readonly SynzaPlugin[]> = {
  readonly [I in keyof Plugins]: SynzaPlugin &
    Pick<Plugins[I], keyof Plugins[I] & ("id" | "payment")>;
};

type Currency<C> = C extends undefined ? "usd" : C;

export interface ResolvedOptions<Options extends SynzaOptions = SynzaOptions> extends Destinations {
  readonly plans: DecodedPlans<Options["plans"]>;
  readonly plugins: DecodedPlugins<Options["plugins"]>;
  readonly storage: Extract<typeof Storage.Type, { type: Options["storage"]["type"] }>;
  readonly currency: Options extends { readonly currency?: SynzaOptions["currency"] }
    ? Currency<Options["currency"]>
    : "usd";
  readonly basePath: string;
}

const decode = Schema.decodeUnknownResult(Configuration, { onExcessProperty: "error" });
const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();
