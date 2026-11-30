import { Effect } from "effect";
import type { Jazz } from "jazz-tools/backend";
import type Stripe from "stripe";

import { validateCatalog, validateRetainedFeatures, type PlanDeclaration } from "synza/catalog";

import {
  CatalogPublicationError,
  catalogDestination,
  publicationDatabase,
  type PublicationTables,
} from "./publication.storage.ts";
import { resolveStripeTaxTreatment } from "./stripePriceTerms.provider.ts";

export type CatalogInputs = {
  readonly jazz: Jazz;
  readonly app: PublicationTables;
  readonly stripe: Stripe;
  readonly plans: readonly PlanDeclaration[];
  readonly currency?: "usd" | "eur" | undefined;
  readonly taxTreatment?: "inclusive" | "exclusive" | undefined;
};

export const prepareCatalog = Effect.fnUntraced(function* (options: CatalogInputs) {
  const { jazz, app, stripe, currency = "usd" } = options;
  const plans = [...options.plans];
  yield* Effect.try({
    try: () => {
      validateCatalog(plans);
      if (currency !== "usd" && currency !== "eur") throw new Error("Invalid catalog currency.");
    },
    catch: (cause) =>
      new CatalogPublicationError({
        code: "SETUP",
        message: "Invalid catalog declarations.",
        cause,
      }),
  });
  const db = yield* publicationDatabase(jazz);
  const paid = plans.some((plan) => plan.price !== undefined);
  // @lat: [[catalog#Catalog validation]]
  // Reject existing conflicts before Stripe reads. Retention rechecks under its own transaction.
  if (paid) yield* validateRetainedFeatures(db, app, plans);
  const destination = paid ? yield* catalogDestination(stripe) : undefined;
  const taxTreatment = destination
    ? yield* resolveStripeTaxTreatment(stripe, currency, options.taxTreatment)
    : undefined;
  return { db, plans, currency, destination, taxTreatment };
});
