import { BigDecimal, Data, Schema } from "effect";

const inclusionTag = Symbol("Synza Plan inclusion");
const planTag = Symbol("Synza Plan");
const declaredInclusions = new WeakSet<FeatureInclusion>();
const declaredPlans = new WeakSet<PlanDeclaration>();
const isCatalogId = Schema.is(Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/)));
const resetIntervals = ["day", "week", "month", "year"] as const;
const isMeteredUnit = Schema.is(Schema.String.check(Schema.isPattern(/\S/)));
const isAllowanceTerms = Schema.is(
  Schema.Struct({
    limit: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
    reset: Schema.Literals(resetIntervals),
    replacementPolicy: Schema.Literals(["fresh", "continue"]),
  }),
);
const isPlanMetadata = Schema.is(
  Schema.Struct({
    name: Schema.UndefinedOr(Schema.String),
    group: Schema.UndefinedOr(Schema.NonEmptyString),
    isDefault: Schema.Boolean,
  }),
);
const isPrice = Schema.is(
  Schema.Struct({
    amount: Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(999_999.99)),
    interval: Schema.Literals(["month", "year"]),
  }),
);

export type ResetInterval = (typeof resetIntervals)[number];
export type ReplacementPolicy = "fresh" | "continue";
export type BillingInterval = "month" | "year";

export class CatalogValidationError extends Error {
  override readonly name = "CatalogValidationError";
}

export type FeatureInclusion<Id extends string = string> =
  | {
      readonly [inclusionTag]: true;
      readonly id: Id;
      readonly kind: "boolean";
    }
  | {
      readonly [inclusionTag]: true;
      readonly id: Id;
      readonly kind: "metered";
      readonly unit: string;
      readonly limit: number;
      readonly reset: ResetInterval;
      readonly replacementPolicy: ReplacementPolicy;
    };

function declareInclusion<T extends FeatureInclusion>(inclusion: T): Readonly<T> {
  declaredInclusions.add(inclusion);
  return Object.freeze(inclusion);
}

type BooleanFeature<Id extends string> = {
  (): Extract<FeatureInclusion<Id>, { kind: "boolean" }>;
  readonly id: Id;
  readonly kind: "boolean";
};

type AllowanceTerms = {
  readonly limit: number;
  readonly reset: ResetInterval;
  readonly replacementPolicy?: ReplacementPolicy | undefined;
};

type MeteredFeature<Id extends string> = {
  (terms: AllowanceTerms): Extract<FeatureInclusion<Id>, { kind: "metered" }>;
  readonly id: Id;
  readonly kind: "metered";
  readonly unit: string;
};

// @lat: [[declarations#Feature and Plan declarations]]
export function feature<const Id extends string>(options: {
  readonly id: Id;
  readonly kind: "boolean";
  readonly unit?: never;
}): BooleanFeature<Id>;

export function feature<const Id extends string>(options: {
  readonly id: Id;
  readonly kind: "metered";
  readonly unit: string;
}): MeteredFeature<Id>;

export function feature(options: {
  readonly id: string;
  readonly kind: "boolean" | "metered";
  readonly unit?: string | undefined;
}): BooleanFeature<string> | MeteredFeature<string> {
  const { id, kind, unit } = options;
  if (!isCatalogId(id)) {
    throw new CatalogValidationError("Invalid Feature ID.");
  }

  if (kind === "boolean") {
    if (unit !== undefined) {
      throw new CatalogValidationError(`Boolean Feature "${id}" cannot define a unit.`);
    }
    const include = (...args: []) => {
      if (args.length !== 0) {
        throw new CatalogValidationError(`Boolean Feature "${id}" cannot define allowance terms.`);
      }
      return declareInclusion({ [inclusionTag]: true, id, kind } as const);
    };
    return Object.freeze(Object.assign(include, { id, kind }));
  }

  if (kind !== "metered" || !isMeteredUnit(unit)) {
    throw new CatalogValidationError(
      `Feature "${id}" must be Boolean or metered with an explicit unit.`,
    );
  }

  // @lat: [[catalog#Plan feature terms]]
  // Resolve Fresh before version comparison.
  const include = (terms: AllowanceTerms) => {
    if (
      !terms ||
      typeof terms !== "object" ||
      Object.keys(terms).some(
        (key) => key !== "limit" && key !== "reset" && key !== "replacementPolicy",
      )
    ) {
      throw new CatalogValidationError(`Invalid allowance terms for Feature "${id}".`);
    }
    const { limit, reset, replacementPolicy = "fresh" } = terms;
    // Validate captured fields: the input may be an array or inherit its terms.
    if (!isAllowanceTerms({ limit, reset, replacementPolicy })) {
      throw new CatalogValidationError(`Invalid allowance terms for Feature "${id}".`);
    }
    return declareInclusion({
      [inclusionTag]: true,
      id,
      kind,
      unit,
      limit,
      reset,
      replacementPolicy,
    } as const);
  };
  return Object.freeze(Object.assign(include, { id, kind, unit }));
}

export type PlanDeclaration<
  Id extends string = string,
  Includes extends readonly FeatureInclusion[] = readonly FeatureInclusion[],
> = {
  readonly [planTag]: true;
  readonly id: Id;
  readonly includes: Readonly<Includes>;
  readonly name: string | undefined;
  readonly group: string | undefined;
  readonly isDefault: boolean;
  readonly price: { readonly amountMinor: bigint; readonly interval: BillingInterval } | undefined;
};

// @lat: [[declarations#Validation]]
export function plan<
  const Id extends string,
  const Includes extends readonly FeatureInclusion[],
>(options: {
  readonly id: Id;
  readonly includes: Includes;
  readonly name?: string | undefined;
  readonly group?: string | undefined;
  readonly isDefault?: boolean | undefined;
  readonly price?: { readonly amount: number; readonly interval: BillingInterval } | undefined;
}): PlanDeclaration<Id, Includes> {
  const { id, includes, name, group, isDefault = false, price } = options;
  if (!isCatalogId(id)) {
    throw new CatalogValidationError("Invalid Plan ID.");
  }
  if (!isPlanMetadata({ name, group, isDefault }) || (isDefault && group === undefined)) {
    throw new CatalogValidationError(`Invalid name, Group, or default for Plan "${id}".`);
  }
  if (!Array.isArray(includes)) {
    throw new CatalogValidationError(`Plan "${id}" must define its Feature inclusions.`);
  }
  const featureIds = new Set<string>();
  for (const inclusion of includes) {
    if (!declaredInclusions.has(inclusion) || featureIds.has(inclusion.id)) {
      throw new CatalogValidationError(
        `Plan "${id}" has an invalid or duplicate Feature inclusion.`,
      );
    }
    featureIds.add(inclusion.id);
  }
  const declaration = Object.freeze({
    [planTag]: true as const,
    id,
    includes: Object.freeze([...includes]) as unknown as Readonly<Includes>,
    name,
    group,
    isDefault,
    price: price === undefined ? undefined : normalizePrice(id, price),
  });
  declaredPlans.add(declaration);
  return declaration;
}

// @lat: [[catalog#Pricing, currency, and amount units]]
// Use the same whole-cent amount for version comparison and provider requests.
function normalizePrice(
  id: string,
  price: { readonly amount: number; readonly interval: BillingInterval },
) {
  if (
    !price ||
    typeof price !== "object" ||
    Object.keys(price).some((key) => key !== "amount" && key !== "interval")
  ) {
    throw new CatalogValidationError(`Invalid price for Plan "${id}".`);
  }
  const { amount, interval } = price;
  if (!isPrice({ amount, interval })) {
    throw new CatalogValidationError(`Invalid price for Plan "${id}".`);
  }
  const roundedAmount = BigDecimal.round(BigDecimal.fromNumberUnsafe(amount), {
    scale: 2,
    mode: "half-ceil",
  });
  const amountMinor = BigDecimal.scale(roundedAmount, 2).value;
  if (amountMinor === 0n) {
    throw new CatalogValidationError(`Price for Plan "${id}" rounds to zero.`);
  }
  return Object.freeze({ amountMinor, interval });
}

// @lat: [[catalog#Catalog validation]]
// Check conflicts across declarations before opening a transaction.
export function validateCatalog(declarations: readonly PlanDeclaration[]): void {
  const planIds = new Set<string>();
  const defaultGroups = new Set<string>();
  const features = new Map<string, FeatureInclusion>();
  for (const declaration of declarations) {
    if (!declaredPlans.has(declaration) || planIds.has(declaration.id)) {
      throw new CatalogValidationError("Catalog has an invalid or duplicate Plan.");
    }
    planIds.add(declaration.id);
    if (declaration.isDefault && declaration.group !== undefined) {
      if (defaultGroups.has(declaration.group)) {
        throw new CatalogValidationError(
          `Group "${declaration.group}" has more than one default Plan.`,
        );
      }
      defaultGroups.add(declaration.group);
    }
    for (const inclusion of declaration.includes) {
      const prior = features.get(inclusion.id);
      if (
        prior &&
        (prior.kind !== inclusion.kind ||
          (prior.kind === "metered" &&
            inclusion.kind === "metered" &&
            prior.unit !== inclusion.unit))
      ) {
        throw new CatalogValidationError(`Conflicting definition for Feature "${inclusion.id}".`);
      }
      features.set(inclusion.id, inclusion);
    }
  }
}

export type PlanFields = {
  planId: string;
  version: bigint;
  name: string | null;
  groupId: string | null;
  isDefault: boolean;
  amountMinor: bigint | null;
  currency: "usd" | "eur" | null;
  billingInterval: BillingInterval | null;
  taxTreatment: "inclusive" | "exclusive" | null;
  publishedAt: Date | null;
};

export type InclusionFields = {
  planVersionId: string;
  featureId: string;
  limit: bigint | null;
  resetInterval: ResetInterval | null;
  replacementPolicy: ReplacementPolicy | null;
};

export type RetainedPlanVersion = {
  readonly id: string;
  readonly planId: string;
  readonly version: bigint;
};

export type CatalogEvaluation = {
  readonly planId: string;
  readonly version: bigint;
  readonly versionId: string | null;
  readonly action: "createVersion" | "rename" | "keep";
  readonly publishedAt: Date | null;
  readonly paid: boolean;
};

type CommercialTerms = Pick<
  PlanFields,
  "groupId" | "isDefault" | "amountMinor" | "currency" | "billingInterval" | "taxTreatment"
>;
type InclusionTerms = Omit<InclusionFields, "planVersionId" | "featureId">;

export class CatalogReadinessError extends Data.TaggedError("CatalogReadinessError")<{
  readonly code: "CONFLICT" | "INVALID_EVIDENCE";
  readonly message: string;
}> {}

/** Return the highest accepted ready version for each logical Plan. */
export function selectReadyVersions<A extends RetainedPlanVersion & { publishedAt: Date | null }>(
  rows: readonly A[],
) {
  return [...highestVersionByPlan(rows.filter((row) => row.publishedAt !== null)).values()];
}

// @lat: [[catalog#Purchase version selection]]
// Check the resulting current versions, not historical or unfinished defaults.
export function validateReadyVersionSelection(
  rows: readonly (PlanFields & { id: string })[],
  requestedVersionIds: ReadonlySet<string>,
): CatalogReadinessError | undefined {
  const resulting = highestVersionByPlan(
    rows.filter((row) => row.publishedAt !== null || requestedVersionIds.has(row.id)),
  );
  const defaults = new Set<string>();
  for (const row of resulting.values()) {
    if (!row.isDefault) continue;
    if (row.groupId === null || defaults.has(row.groupId)) {
      return new CatalogReadinessError({
        code: "CONFLICT",
        message: "Ready Plans would have conflicting Group defaults.",
      });
    }
    defaults.add(row.groupId);
  }
}

// @lat: [[catalog#Version publication]]
// Exact terms remain fixed for assignments. Display names may change in place.
export function decideVersion(
  latest: (PlanFields & { id: string }) | null,
  desired: {
    readonly name: string | null;
    readonly terms: CommercialTerms;
    readonly inclusions: ReadonlyMap<string, InclusionTerms>;
  },
  stored: readonly InclusionFields[] | null,
) {
  if (
    !latest ||
    !sameCommercialTerms(latest, desired.terms) ||
    !stored ||
    !sameInclusions(stored, desired.inclusions)
  ) {
    return { type: "createVersion", version: (latest?.version ?? 0n) + 1n } as const;
  }
  const version = { id: latest.id, planId: latest.planId, version: latest.version };
  return { type: latest.name === desired.name ? "keep" : "rename", version } as const;
}

export function sameCommercialTerms(left: CommercialTerms, right: CommercialTerms) {
  return (
    left.groupId === right.groupId &&
    left.isDefault === right.isDefault &&
    left.amountMinor === right.amountMinor &&
    left.currency === right.currency &&
    left.billingInterval === right.billingInterval &&
    left.taxTreatment === right.taxTreatment
  );
}

function sameInclusions(
  stored: readonly InclusionFields[],
  desired: ReadonlyMap<string, InclusionTerms>,
) {
  if (stored.length !== desired.size) return false;
  const seen = new Set<string>();
  for (const { featureId, limit, resetInterval, replacementPolicy } of stored) {
    if (seen.has(featureId)) return false;
    const inclusion = desired.get(featureId);
    if (!inclusion) return false;
    // @lat: [[catalog#Plan feature terms]]
    // Historical omission still means Fresh, not a changed inclusion.
    const policy = limit === null ? replacementPolicy : (replacementPolicy ?? "fresh");
    if (
      limit !== inclusion.limit ||
      resetInterval !== inclusion.resetInterval ||
      policy !== inclusion.replacementPolicy
    )
      return false;
    seen.add(featureId);
  }
  return true;
}

function highestVersionByPlan<A extends RetainedPlanVersion>(rows: readonly A[]) {
  const highest = new Map<string, A>();
  for (const row of rows) {
    const previous = highest.get(row.planId);
    if (!previous || row.version > previous.version) highest.set(row.planId, row);
  }
  return highest;
}
