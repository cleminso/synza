import { BigDecimal, Data, Effect, Schema } from "effect";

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
> = typeof MeteredInclusionSchema.Type & {
  readonly id: Id;
  readonly unit: Unit;
};

const InclusionSchema = Schema.Union([BooleanFeatureSchema, MeteredInclusionSchema]);
export type Inclusion = BooleanFeature | MeteredInclusion;

const validateFeature = Schema.decodeSync(
  Schema.Union([BooleanFeatureSchema, MeteredFeatureSchema]),
);
const validateAllowance = Schema.decodeSync(AllowanceSchema);

function withContext<A>(context: string, decode: () => A): A {
  try {
    return decode();
  } catch (cause) {
    if (!Schema.isSchemaError(cause)) throw cause;
    throw new Error(`${context}: ${cause.message}`, { cause });
  }
}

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
    ...withContext(`Feature "${value.id}"`, () => validateAllowance(terms)),
    ...value,
  });
}

// @lat: [[catalog#Set prices and billing cycles]]
const validateAmount = Schema.decodeSync(
  Schema.Finite.check(Schema.isBetween({ minimum: 0.005, maximum: 999999.99 })),
);
const AmountCents = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,7}$/));
const RecurringInterval = Schema.Literals(["month", "year"]);
const Price = Schema.Union([
  Schema.Struct({
    amountCents: AmountCents,
    interval: Schema.Literal("once"),
    intervalCount: Schema.optional(Schema.Never),
  }),
  Schema.Struct({
    amountCents: AmountCents,
    interval: RecurringInterval,
    intervalCount: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);
type Price = typeof Price.Type;
export const isPriceList = Schema.is(Schema.Array(Price));
type PriceInput = { readonly amount: number } & (
  | { readonly interval?: "once"; readonly intervalCount?: never }
  | { readonly interval: typeof RecurringInterval.Type; readonly intervalCount?: number }
);

function normalizePrice(
  { amount, interval = "once", intervalCount }: PriceInput,
  id: string,
  index: number,
): Price {
  const plan = typeof id === "string" ? `Plan ${JSON.stringify(id)}` : "Plan";
  withContext(`${plan} at prices[${index}].amount`, () => validateAmount(amount));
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

// @lat: [[stripe#Catalog publication]]
function validatePrices(prices: readonly Price[]): void {
  const cycles = new Set<string>();
  for (const { interval, intervalCount } of prices) {
    if (interval === "once") {
      if (prices.length !== 1) throw new Error("Expected a single one-time price");
      continue;
    }
    if (intervalCount > (interval === "month" ? 36 : 3)) {
      throw new Error(`Invalid billing cycle: ${interval}/${intervalCount}`);
    }
    const cycle = `${interval}/${intervalCount}`;
    if (cycles.has(cycle)) throw new Error(`Duplicate billing cycle: ${cycle}`);
    cycles.add(cycle);
  }
}

const PlanSchema = Schema.Struct({
  id: CatalogId,
  name: Schema.optional(Schema.String),
  group: Schema.optional(Schema.String.check(Schema.isBetweenCodePoints(1, 64))),
  default: Schema.optional(Schema.Boolean),
  includes: Schema.Array(InclusionSchema),
  prices: Schema.optional(Schema.Array(Price).check(Schema.isNonEmpty())),
});
export interface Plan extends Schema.Struct.Type<typeof PlanSchema.fields> {}
const validatePlanShape = Schema.decodeUnknownSync(PlanSchema);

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
  return validatePlan(
    {
      id,
      ...("name" in input && { name: input.name }),
      ...("group" in input && { group: input.group }),
      ...("default" in input && { default: input.default }),
      includes,
      ...(prices === undefined
        ? {}
        : { prices: prices.map((price, index) => normalizePrice(price, id, index)) }),
    },
    input,
  );
}

// @lat: [[catalog#Validate declarations]]
function validatePlan(input: unknown, source = input): Plan {
  const plan = validatePlanShape(input);
  const { id, group, includes, prices } = plan;
  if (
    typeof source === "object" &&
    source !== null &&
    ("price" in source || "replacementPolicy" in source || "currency" in source)
  ) {
    throw new Error(`Unsupported Plan field on ${id}: price, replacementPolicy or currency`);
  }
  // @lat: [[catalog#Choose default Plans]]
  if (plan.default && !group) throw new Error(`Default Plan ${id} requires a Group`);
  if (prices !== undefined) validatePrices(prices);
  const isOneTime = prices?.[0].interval === "once";
  const included = new Set<string>();
  for (const inclusion of includes) {
    if (inclusion.kind === "metered") {
      if (isOneTime && inclusion.reset !== undefined) {
        throw new Error(`Plan ${id} forbids a reset for ${inclusion.id}`);
      }
      if (!isOneTime && inclusion.reset === undefined) {
        throw new Error(`Plan ${id} requires a reset for ${inclusion.id}`);
      }
    }
    if (included.has(inclusion.id)) throw new Error(`Repeated Feature ${inclusion.id} in ${id}`);
    included.add(inclusion.id);
  }
  return plan;
}

export function validatePlans<const Plans extends readonly Plan[]>(
  plans: Plans,
): DecodedPlans<Plans>;
export function validatePlans(plans: readonly Plan[]): readonly Plan[] {
  return decodePlans(plans);
}

class InvalidCatalog extends Data.TaggedError("InvalidCatalog")<{ cause: unknown }> {}

export function decodePlansEffect(declarations: readonly Plan[]) {
  return Effect.try({
    try: () => decodePlans(declarations),
    catch: (cause) => new InvalidCatalog({ cause }),
  });
}

// @lat: [[catalog#Validate declarations]]
export function decodePlans(plans: readonly unknown[]): readonly Plan[] {
  const validated: Plan[] = [];
  const ids = new Set<string>();
  const defaults = new Map<string, string>();
  const features = new Map<string, Inclusion>();
  for (const input of plans) {
    const plan = validatePlan(input);
    validated.push(plan);
    const { id, group, includes } = plan;
    if (ids.has(id)) throw new Error(`Duplicate Plan: ${id}`);
    ids.add(id);
    // @lat: [[catalog#Choose default Plans]]
    if (plan.default && group !== undefined) {
      const previous = defaults.get(group);
      if (previous !== undefined) {
        throw new Error(
          `Duplicate default for Group ${JSON.stringify(group)}: "${previous}" and "${id}"`,
        );
      }
      defaults.set(group, id);
    }
    for (const inclusion of includes) {
      const previous = features.get(inclusion.id);
      if (previous && (previous.kind !== inclusion.kind || previous.unit !== inclusion.unit)) {
        throw new Error(`Conflicting Feature: ${inclusion.id}`);
      }
      features.set(inclusion.id, inclusion);
    }
  }
  return validated;
}
