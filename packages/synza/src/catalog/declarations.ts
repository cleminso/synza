/* Decode Plan declarations and validate the host's commercial rules without storage. */
import { Array, Cause, Data, Exit, Schema } from "effect";

import { normalizePrice, Price } from "./prices.ts";
import type { PriceInput } from "./prices.ts";

const id = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const forbidden = Schema.optionalKey(Schema.Never);

const flag = Schema.Struct({
  id,
  kind: Schema.Literal("boolean"),
  unit: forbidden,
  limit: forbidden,
  reset: forbidden,
});
const meter = {
  id,
  kind: Schema.Literal("metered"),
  unit: Schema.String.check(Schema.isPattern(/\S/)),
};

const allowance = {
  limit: Schema.Int.check(Schema.isGreaterThan(0)),
  reset: Schema.optional(Schema.Literals(["day", "week", "month", "year"])),
};
const decodeFeature = Schema.decodeSync(
  Schema.Union([flag, Schema.Struct({ ...meter, limit: forbidden, reset: forbidden })]),
);
const decodeAllowance = Schema.decodeSync(Schema.Struct(allowance));

const inclusion = Schema.Union([flag, Schema.Struct({ ...meter, ...allowance })]);
export type Inclusion = typeof inclusion.Type;
type Allowance = Parameters<typeof decodeAllowance>[0];
type Feature = ReturnType<typeof decodeFeature>;
type Included<I extends readonly Inclusion[]> = {
  readonly [K in keyof I]: DecodedInclusion<I[K]>;
};
type DecodedInclusion<F extends Inclusion> = F extends typeof flag.Type
  ? { readonly id: F["id"]; readonly kind: "boolean" }
  : Allowance & {
      readonly id: F["id"];
      readonly kind: "metered";
      readonly unit: F["unit"] & string;
    };

// @lat: [[catalog#Include Features in Plans]]
export function feature<const F extends typeof flag.Type>(
  input: F,
): () => { readonly id: F["id"]; readonly kind: "boolean" };
export function feature<const F extends Extract<Feature, { kind: "metered" }>>(
  input: F,
): (
  terms: Allowance,
) => Allowance & { readonly id: F["id"]; readonly kind: "metered"; readonly unit: F["unit"] };
export function feature(input: Feature) {
  if ("limit" in input || "reset" in input) throw new Error("Allowances belong to inclusions");
  const value = decodeFeature(input);

  if (value.kind === "boolean")
    return (...args: unknown[]) => {
      if (args.length) throw new Error(`${value.id} accepts no allowance`);
      return { ...value };
    };

  return (terms: Allowance) => ({
    ...value,
    ...validated(value.id, () => decodeAllowance({ limit: terms.limit, reset: terms.reset })),
  });
}

const planSchema = Schema.Struct({
  id,
  name: Schema.optional(Schema.NonEmptyString),
  group: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  default: Schema.optional(Schema.Boolean),
  allowQuantity: Schema.optional(Schema.Boolean),
  includes: Schema.Array(inclusion),
  prices: Schema.optional(Schema.NonEmptyArray(Price)),
});
const decodePlan = Schema.decodeUnknownExit(planSchema);
export type Plan = Omit<typeof planSchema.Type, "prices"> & { readonly prices?: readonly Price[] };
type Input = Omit<Plan, "prices" | "includes"> & {
  readonly includes?: readonly Inclusion[] | undefined;
  readonly prices?: readonly PriceInput[];
};
type Declared<Id extends string, I extends readonly Inclusion[]> = Omit<Plan, "id" | "includes"> & {
  readonly id: Id;
  readonly includes: Included<I>;
};
export type DecodedPlans<P extends readonly Plan[]> = {
  readonly [K in keyof P]: Declared<P[K]["id"], P[K]["includes"]>;
};

export function plan<const Id extends string>(
  input: Omit<Input, "includes"> & { id: Id; includes?: undefined },
): Declared<Id, readonly []>;
export function plan<const Id extends string, const I extends readonly Inclusion[]>(
  input: Omit<Input, "includes"> & { id: Id; includes: I },
): Declared<Id, I>;
export function plan<const Id extends string, const I extends readonly Inclusion[] = readonly []>(
  input: Omit<Input, "includes"> & { id: Id; includes?: I | undefined },
): Declared<Id, I | readonly []>;
export function plan(input: Input): Plan {
  const { id, includes = [], prices, name, group, default: isDefault, allowQuantity } = input;

  return validatePlan(input, {
    id,
    includes,
    ...(name !== undefined && { name }),
    ...(group !== undefined && { group }),
    ...(isDefault !== undefined && { default: isDefault }),
    ...(allowQuantity !== undefined && { allowQuantity }),
    ...(prices !== undefined && {
      prices: prices.map((p, i) => validated(`${id} prices[${i}].amount`, () => normalizePrice(p))),
    }),
  });
}

export function validatePlans<const P extends readonly Plan[]>(plans: P): DecodedPlans<P>;
export function validatePlans(plans: readonly Plan[]): readonly Plan[] {
  return preparePlans(plans);
}

// @lat: [[catalog#Validate declarations]]
export function preparePlans(
  inputs: readonly unknown[],
  validatePrice?: (id: string, price: Price) => void,
) {
  const ids = new Set<string>();
  const free = new Map<string, string>();
  const features = new Map<string, Inclusion>();

  return Object.freeze(
    inputs.map((input, i) => {
      const plan = validatePlan(input, input, i);
      if (ids.has(plan.id)) throw new InvalidCatalog(`Duplicate Plan: ${plan.id}`);
      ids.add(plan.id);

      if (plan.group && !plan.prices) {
        const other = free.get(plan.group);
        if (other)
          throw new InvalidCatalog(`Free Plan conflict in ${plan.group}: ${other}, ${plan.id}`);
        free.set(plan.group, plan.id);
      }

      for (const item of plan.includes) {
        const conflict = featureConflict(item, features.get(item.id), plan.id);
        if (conflict) throw conflict;
        features.set(item.id, item);
        Object.freeze(item);
      }
      Object.freeze(plan.includes);

      if (plan.prices) {
        for (const price of plan.prices) {
          validatePrice?.(plan.id, price);
          Object.freeze(price);
        }
        Object.freeze(plan.prices);
      }

      return Object.freeze(plan);
    }),
  );
}

function validatePlan(source: unknown, data: unknown, index?: number): Plan {
  if (typeof source === "object" && source !== null) {
    for (const field of ["price", "replacementPolicy"])
      if (field in source) throw new InvalidCatalog(`Unsupported Plan field: ${field}`);
  }

  const decoded = decodePlan(data);
  if (Exit.isFailure(decoded)) {
    const cause = Cause.squash(decoded.cause);
    if (Cause.hasDies(decoded.cause) || !Schema.isSchemaError(cause)) throw cause;
    throw new InvalidCatalog(
      `${index === undefined ? "Plan" : `plans[${index}]`}: ${cause.message}`,
      { cause },
    );
  }

  const plan = decoded.value;
  const { id, prices, includes } = plan;

  if (plan.default && !plan.group) throw new InvalidCatalog(`${id} requires a Group`);
  if (plan.default && prices) throw new InvalidCatalog(`${id}: only a Free Plan can be default`);

  const once = prices?.[0].interval === "once";
  if (plan.allowQuantity && !once)
    throw new InvalidCatalog(`${id}: allowQuantity requires a one-time Plan`);

  const cycles = new Set<string>();
  for (const price of prices ?? []) {
    if (price.interval === "once" && prices?.length !== 1)
      throw new InvalidCatalog(`${id}: one-time price must be the only choice`);
    const key = `${price.interval}/${price.intervalCount}`;
    if (cycles.has(key)) throw new InvalidCatalog(`Duplicate billing cycle: ${id} ${key}`);
    cycles.add(key);
  }

  const seen = new Set<string>();
  for (const item of includes) {
    if (seen.has(item.id)) throw new InvalidCatalog(`Repeated Feature: ${item.id}`);
    seen.add(item.id);
    if (item.kind === "boolean") continue;

    if (once && item.reset) throw new InvalidCatalog(`${id} forbids a reset`);
    if (!once && !item.reset) throw new InvalidCatalog(`${id} requires a reset`);
  }

  return plan;
}

export function featureConflict(
  item: Inclusion,
  existing: { kind: string; unit?: string | null | undefined } | undefined,
  planId: string,
) {
  if (!existing) return;

  for (const field of ["kind", "unit"] as const) {
    const retainedValue = existing[field] ?? null;
    if (retainedValue !== (item[field] ?? null))
      return new FeatureConflict({
        message: `Plan ${planId}: Conflicting Feature ${item.id}, retained ${field}: ${retainedValue}. Use a new Feature ID.`,
        planId,
        featureId: item.id,
        field,
        retainedValue,
      });
  }
}

export function declaredFeature(plans: readonly Plan[], featureId: string) {
  return Array.findFirst(plans, (plan) =>
    Array.findFirst(plan.includes, (item) => item.id === featureId),
  );
}

function validated<A>(label: string, decode: () => A) {
  try {
    return decode();
  } catch (cause) {
    if (!Schema.isSchemaError(cause)) throw cause;
    throw new InvalidCatalog(`${label}: ${cause.message}`, { cause });
  }
}

export class InvalidCatalog extends Error {}

export class FeatureConflict extends Data.TaggedError("FeatureConflict")<{
  message: string;
  planId: string;
  featureId: string;
  field: string;
  retainedValue: string | null;
}> {}
