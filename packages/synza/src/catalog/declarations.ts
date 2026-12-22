/* Validate catalog declarations and normalize prices for publication and selection. */
import { Array, BigDecimal, Cause, Data, Exit, Result, Schema } from "effect";
import type { Types } from "effect";

import { Price } from "./prices.ts";
import type { PriceInput } from "./prices.ts";

export function feature<const F extends BooleanFeature>(value: F): () => BooleanFeature<F["id"]>;
export function feature<const F extends MeteredFeatureInput>(
  value: F,
): (terms: Allowance) => MeteredInclusion<F["id"], F["unit"]>;
export function feature(input: BooleanFeature | MeteredFeature) {
  const value = validateFeature(input);
  if (value.kind === "boolean") {
    return (...args: unknown[]) => {
      if (args.length) throw new Error(`Boolean Feature "${value.id}" accepts no allowance`);
      return { ...value };
    };
  }
  if ("limit" in input || "reset" in input) {
    throw new Error(`Feature "${value.id}": Allowances belong to Plan inclusions`);
  }
  return (terms: Allowance) => ({
    ...withValidationContext(`Feature "${value.id}"`, () => validateAllowance(terms)),
    ...value,
  });
}

// @lat: [[catalog#Register Plans]]
export function plan<const Id extends string, const Includes extends readonly Inclusion[]>(
  input: PlanInput & { readonly id: Id; readonly includes: Includes },
): DeclaredPlan<Id, Includes>;
export function plan<
  const Id extends string,
  const Includes extends readonly Inclusion[] = readonly [],
>(
  input: PlanInput & { readonly id: Id; readonly includes?: Includes },
): DeclaredPlan<Id, NoInfer<Includes> | readonly []>;
export function plan(input: PlanInput): Plan {
  const { prices, includes = [], id } = input;

  // Read inherited fields once without invoking unrelated host getters.
  const declaration: Types.Mutable<Plan> = { id, includes };
  if ("name" in input) declaration.name = input.name;
  if ("group" in input) declaration.group = input.group;
  if ("default" in input) declaration.default = input.default;
  if ("allowQuantity" in input) declaration.allowQuantity = input.allowQuantity;

  if (prices !== undefined)
    declaration.prices = prices.map((price, index) => normalizePrice(price, id, index));

  return validatePlan(declaration, input);
}

export function validatePlans<const Plans extends readonly Plan[]>(
  plans: Plans,
): DecodedPlans<Plans>;
export function validatePlans(plans: readonly Plan[]): readonly Plan[] {
  return decodePlans(plans);
}

// Public options and the lazy runtime share these decoded declarations.
export function preparePlans(
  inputs: readonly unknown[],
  validatePrice: (planId: string, price: Price) => void,
) {
  const plans = decodePlans(inputs);
  for (const plan of plans) {
    plan.includes.forEach(Object.freeze);
    Object.freeze(plan.includes);
    if (plan.prices) {
      for (const price of plan.prices) {
        validatePrice(plan.id, price);
        Object.freeze(price);
      }
      Object.freeze(plan.prices);
    }
    Object.freeze(plan);
  }
  return Object.freeze(plans);
}

export function declaredFeature(plans: readonly Plan[], featureId: string) {
  return Array.findFirst(plans, (plan) =>
    Array.findFirst(plan.includes, (item) => item.id === featureId),
  );
}

// @lat: [[catalog#Validate declarations]]
function decodePlans(plans: readonly unknown[]): readonly Plan[] {
  const validated: Plan[] = [];
  const ids = new Set<string>();
  const freePlans = new Map<string, string>();
  const features = new Map<string, Inclusion>();

  for (const input of plans) {
    const plan = validatePlan(input, input, validated.length);
    const { id, group, includes } = plan;

    if (ids.has(id))
      throw new InvalidCatalog({ message: `Duplicate Plan: ${id}. Use a unique Plan ID.` });
    ids.add(id);

    // @lat: [[catalog#Choose default Plans]]
    if (!plan.prices && group !== undefined) {
      const previous = freePlans.get(group);
      if (previous !== undefined) {
        throw new InvalidCatalog({
          message: `Duplicate Free Plans for Group ${JSON.stringify(group)}: "${previous}" and "${id}". Declare at most one Free Plan.`,
        });
      }
      freePlans.set(group, id);
    }

    for (const inclusion of includes) {
      const conflict = featureConflict(inclusion, features.get(inclusion.id), id);
      if (conflict) throw conflict;
      features.set(inclusion.id, inclusion);
    }
    validated.push(plan);
  }
  return validated;
}

// @lat: [[catalog#Validate declarations]]
function validatePlan(input: unknown, source: unknown, index?: number): Plan {
  const decoded = decodePlan(input);
  if (Exit.isFailure(decoded)) {
    // A host getter can throw a SchemaError. Only decoder failures are invalid declarations.
    const cause = Result.getOrThrowWith(Cause.findError(decoded.cause), Cause.squash);
    throw new InvalidCatalog({
      cause,
      message: `${index === undefined ? "Plan" : `plans[${index}]`}: ${cause.message}`,
    });
  }

  const plan = decoded.value;
  const { id, group, prices } = plan;
  if (typeof source === "object" && source !== null) {
    for (const field of ["price", "replacementPolicy", "currency"]) {
      if (field in source)
        throw new InvalidCatalog({ message: `Unsupported Plan field on ${id}: remove ${field}.` });
    }
  }

  // @lat: [[catalog#Choose default Plans]]
  if (plan.default && !group)
    throw new InvalidCatalog({ message: `Default Plan ${id} requires a Group` });
  if (plan.default && prices)
    throw new InvalidCatalog({ message: `Plan ${id}: only a Free Plan can be a default.` });

  if (prices !== undefined) validatePriceChoices(id, prices);
  const isOneTime = prices?.[0].interval === "once";
  if (plan.allowQuantity && !isOneTime)
    throw new InvalidCatalog({ message: `Plan ${id}: allowQuantity requires a one-time price.` });

  validateInclusions(plan, isOneTime);
  return plan;
}

// @lat: [[catalog#Include Features in Plans]]
function validateInclusions({ id, includes }: Plan, isOneTime: boolean) {
  const included = new Set<string>();
  for (const inclusion of includes) {
    if (inclusion.kind === "metered") {
      if (isOneTime && inclusion.reset !== undefined) {
        throw new InvalidCatalog({ message: `Plan ${id} forbids a reset for ${inclusion.id}` });
      }
      if (!isOneTime && inclusion.reset === undefined) {
        throw new InvalidCatalog({ message: `Plan ${id} requires a reset for ${inclusion.id}` });
      }
    }

    if (included.has(inclusion.id))
      throw new InvalidCatalog({
        message: `Repeated Feature ${inclusion.id} in ${id}. Keep one inclusion.`,
      });
    included.add(inclusion.id);
  }
}

// @lat: [[catalog#Define Features]]
export function featureConflict(
  item: Inclusion,
  feature:
    | { readonly kind: Inclusion["kind"]; readonly unit?: string | null | undefined }
    | undefined,
  planId: string,
) {
  if (!feature) return;
  for (const field of ["kind", "unit"] as const) {
    const retainedValue = feature[field] ?? null;
    if (retainedValue !== (item[field] ?? null))
      return new FeatureConflict({ planId, featureId: item.id, field, retainedValue });
  }
}

// @lat: [[catalog#Set prices and billing cycles]]
function validatePriceChoices(id: string, prices: readonly Price[]): void {
  const cycles = new Set<string>();
  for (const { interval, intervalCount } of prices) {
    if (interval === "once") {
      if (prices.length !== 1)
        throw new InvalidCatalog({ message: `Plan "${id}": Expected a single one-time price.` });
      continue;
    }
    const cycle = `${interval}/${intervalCount}`;
    if (cycles.has(cycle))
      throw new InvalidCatalog({
        message: `Plan "${id}": Duplicate billing cycle: ${cycle}. Keep one price per cycle.`,
      });
    cycles.add(cycle);
  }
}

function normalizePrice(
  { amount, interval = "once", intervalCount }: PriceInput,
  id: string,
  index: number,
): Price {
  const plan = typeof id === "string" ? `Plan ${JSON.stringify(id)}` : "Plan";
  withValidationContext(`${plan} at prices[${index}].amount`, () => validateAmount(amount));
  const rounded = BigDecimal.round(BigDecimal.fromNumberUnsafe(amount), {
    scale: 2,
    mode: "half-ceil",
  });
  const amountCents = BigDecimal.scale(rounded, 2).value.toString();
  if (interval === "once") {
    if (intervalCount !== undefined) throw new Error("One-time prices cannot have intervalCount");
    return { amountCents, interval };
  }
  return { amountCents, interval, intervalCount: intervalCount === undefined ? 1 : intervalCount };
}

function withValidationContext<A>(context: string, decode: () => A): A {
  try {
    return decode();
  } catch (cause) {
    if (!Schema.isSchemaError(cause)) throw cause;
    throw new Error(`${context}: ${cause.message}`, { cause });
  }
}

// @lat: [[catalog#Define Features]]
const CatalogId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const BooleanFeatureSchema = Schema.Struct({
  id: CatalogId,
  kind: Schema.Literal("boolean"),
  unit: Schema.optionalKey(Schema.Never),
  limit: Schema.optionalKey(Schema.Never),
  reset: Schema.optionalKey(Schema.Never),
});
interface BooleanFeature<Id extends string = string> extends Schema.Struct.Type<
  typeof BooleanFeatureSchema.fields
> {
  readonly id: Id;
}

const MeteredFeatureSchema = Schema.Struct({
  id: CatalogId,
  kind: Schema.Literal("metered"),
  unit: Schema.String.check(
    Schema.isPattern(/\S/, { message: "Expected a non-blank accounting unit" }),
  ),
});
type MeteredFeature = typeof MeteredFeatureSchema.Type;

interface MeteredFeatureInput extends MeteredFeature {
  readonly limit?: never;
  readonly reset?: never;
}

// @lat: [[catalog#Include Features in Plans]]
const AllowanceSchema = Schema.Struct({
  limit: Schema.Int.check(Schema.isGreaterThan(0)),
  reset: Schema.optional(Schema.Literals(["day", "week", "month", "year"])),
});
interface Allowance extends Schema.Struct.Type<typeof AllowanceSchema.fields> {}

const MeteredInclusionSchema = Schema.Struct({
  ...MeteredFeatureSchema.fields,
  ...AllowanceSchema.fields,
});
type MeteredInclusion<
  Id extends string = string,
  Unit extends string = string,
> = typeof MeteredInclusionSchema.Type & { readonly id: Id; readonly unit: Unit };

const InclusionSchema = Schema.Union([BooleanFeatureSchema, MeteredInclusionSchema]);
export type Inclusion = BooleanFeature | MeteredInclusion;

const validateFeature = Schema.decodeSync(
  Schema.Union([BooleanFeatureSchema, MeteredFeatureSchema]),
);
const validateAllowance = Schema.decodeSync(AllowanceSchema);

// @lat: [[catalog#Set prices and billing cycles]]
const validateAmount = Schema.decodeSync(
  Schema.Finite.check(Schema.isBetween({ minimum: 0.005, maximum: 999999.99 })),
);

const PlanSchema = Schema.Struct({
  id: CatalogId,
  name: Schema.optional(Schema.String),
  group: Schema.optional(Schema.String.check(Schema.isBetweenCodePoints(1, 64))),
  default: Schema.optional(Schema.Boolean),
  allowQuantity: Schema.optional(Schema.Boolean),
  includes: Schema.Array(InclusionSchema),
  prices: Schema.optional(Schema.Array(Price).check(Schema.isNonEmpty())),
});
export interface Plan extends Schema.Struct.Type<typeof PlanSchema.fields> {}
const decodePlan = Schema.decodeUnknownExit(PlanSchema);

interface PlanInput extends Omit<Plan, "prices" | "includes"> {
  readonly includes?: readonly Inclusion[];
  readonly prices?: readonly PriceInput[];
}

type DeclaredPlan<Id extends string, Includes extends readonly Inclusion[]> = Omit<
  Plan,
  "id" | "includes"
> & { readonly id: Id; readonly includes: DecodedInclusions<Includes> };

type DecodedInclusion<F extends Inclusion> = F extends MeteredInclusion
  ? MeteredInclusion<F["id"], F["unit"]>
  : BooleanFeature<F["id"]>;

type DecodedInclusions<Includes extends readonly Inclusion[]> = {
  readonly [I in keyof Includes]: DecodedInclusion<Includes[I]>;
};

// Schema strips host fields. Keep identifier literals, not the input object types.
export type DecodedPlans<Plans extends readonly Plan[]> = {
  readonly [I in keyof Plans]: DeclaredPlan<Plans[I]["id"], Plans[I]["includes"]>;
};

export class InvalidCatalog extends Data.TaggedError("InvalidCatalog")<{
  message: string;
  cause?: unknown;
}> {}

export class FeatureConflict extends Data.TaggedError("FeatureConflict")<{
  planId: string;
  featureId: string;
  field: "kind" | "unit";
  retainedValue: string | null;
}> {
  override get message() {
    return `Plan "${this.planId}": Conflicting Feature "${this.featureId}": set ${this.field} to ${JSON.stringify(this.retainedValue)} or use a new Feature ID.`;
  }
}
