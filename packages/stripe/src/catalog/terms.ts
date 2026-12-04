import { Data, Effect } from "effect";
import type Stripe from "stripe";

import { stripeRequestOptions } from "#provider/requestPolicy.ts";

type Currency = "usd" | "eur";
type TaxTreatment = "inclusive" | "exclusive";

export class StripeTaxSettingsError extends Data.TaggedError("StripeTaxSettingsError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export class UnresolvedStripeTaxTreatment extends Data.TaggedError("UnresolvedStripeTaxTreatment")<{
  readonly message: string;
}> {}

export type PriceTerms = {
  readonly productId: string;
  readonly amountMinor: bigint;
  readonly currency: Currency;
  readonly interval: "month" | "year";
  readonly taxTreatment: TaxTreatment;
};

function readTaxDefault(stripe: Stripe, currency: Currency) {
  return Effect.tryPromise({
    try: () => stripe.tax.settings.retrieve({}, stripeRequestOptions),
    catch: (cause) =>
      new StripeTaxSettingsError({ message: "Could not read Stripe Tax Settings.", cause }),
  }).pipe(
    Effect.map((settings) => {
      const behavior = settings.defaults?.tax_behavior;
      if (behavior === "inferred_by_currency")
        return currency === "usd" ? "exclusive" : "inclusive";
      return behavior === "inclusive" || behavior === "exclusive" ? behavior : undefined;
    }),
  );
}

// @lat: [[stripe#Catalog publication]]
// Merchant intent takes precedence over the account default. This does not enable tax collection.
export function resolveStripeTaxTreatment(
  stripe: Stripe,
  currency: Currency,
  explicitTaxTreatment?: TaxTreatment,
) {
  if (explicitTaxTreatment === "inclusive" || explicitTaxTreatment === "exclusive") {
    return Effect.succeed(explicitTaxTreatment);
  }
  if (explicitTaxTreatment !== undefined) {
    return Effect.fail(
      new UnresolvedStripeTaxTreatment({ message: "Invalid explicit Stripe tax treatment." }),
    );
  }
  return readTaxDefault(stripe, currency).pipe(
    Effect.filterOrFail(
      (treatment): treatment is TaxTreatment => treatment !== undefined,
      () => new UnresolvedStripeTaxTreatment({ message: "Stripe tax treatment is unresolved." }),
    ),
  );
}

// @lat: [[stripe#Catalog publication]]
/** Price sharing requires matching base-currency billing terms, not only amount. */
export function matchesStripePrice(stripe: Stripe, candidate: Stripe.Price, terms: PriceTerms) {
  // An account lookup cannot make incompatible billing terms reusable.
  if (!matchesBaseBillingTerms(candidate, terms)) return Effect.succeed(false);

  const behavior = candidate.tax_behavior;
  if (behavior === "inclusive" || behavior === "exclusive") {
    return Effect.succeed(behavior === terms.taxTreatment);
  }
  if (behavior !== null && behavior !== "unspecified") return Effect.succeed(false);

  // An unspecified Price uses Stripe's account default, not the explicit Synza declaration.
  return readTaxDefault(stripe, terms.currency).pipe(
    Effect.map((treatment) => treatment === terms.taxTreatment),
  );
}

function matchesBaseBillingTerms(candidate: Stripe.Price, terms: PriceTerms): boolean {
  const productId =
    typeof candidate.product === "string" ? candidate.product : candidate.product?.id;
  if (
    candidate.active !== true ||
    productId !== terms.productId ||
    (typeof candidate.product !== "string" && candidate.product?.deleted === true) ||
    candidate.currency !== terms.currency ||
    candidate.type !== "recurring" ||
    candidate.billing_scheme !== "per_unit" ||
    candidate.custom_unit_amount !== null ||
    candidate.transform_quantity !== null ||
    candidate.recurring?.interval !== terms.interval ||
    candidate.recurring.interval_count !== 1 ||
    candidate.recurring.usage_type !== "licensed" ||
    candidate.recurring.meter != null ||
    candidate.recurring.trial_period_days != null ||
    !Number.isSafeInteger(candidate.unit_amount) ||
    candidate.unit_amount === null ||
    BigInt(candidate.unit_amount) !== terms.amountMinor
  ) {
    return false;
  }
  // The SDK can expose a Decimal object; the pinned wire response can contain a string.
  return (
    candidate.unit_amount_decimal == null ||
    candidate.unit_amount_decimal.toString().replace(/\.0+$/, "") === terms.amountMinor.toString()
  );
}
