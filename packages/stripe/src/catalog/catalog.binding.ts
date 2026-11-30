import { Effect } from "effect";
import type { Jazz } from "jazz-tools/backend";
import type Stripe from "stripe";

import { CatalogReadinessError, CatalogValidationError, type PlanDeclaration } from "synza/catalog";
import { billingStorageErrorCode, SynzaError } from "synza/error";
import type { BillingApp } from "synza/plugin";

import { makeStripeClient } from "#internal/stripeClient.ts";

import { previewCatalog } from "./preview.query.ts";
import { CatalogPublicationError, type PublicationTables } from "./publication.storage.ts";
import { publishCatalog } from "./publish.command.ts";

// @lat: [[setup#Integration configuration and lifecycle#Plugin configuration]]
// Catalog uses captured credentials, not the admission runtime or processor.
export const makeStripeCatalog = Effect.fnUntraced(function* (options: {
  readonly jazz: Jazz;
  readonly app: BillingApp;
  readonly plans: readonly PlanDeclaration[];
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
}) {
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig).pipe(
    Effect.catchDefect(() =>
      Effect.fail(
        new SynzaError({
          code: "INVALID_INPUT",
          message: "Invalid Stripe client configuration.",
        }),
      ),
    ),
  );
  const inputs = {
    jazz: options.jazz,
    // Core validates definitions before exposing generated catalog handles.
    app: options.app as BillingApp & PublicationTables,
    plans: [...options.plans],
    stripe,
  };
  return {
    preview: previewCatalog(inputs).pipe(Effect.mapError(catalogOperationError)),
    publish: publishCatalog(inputs).pipe(Effect.mapError(catalogOperationError)),
  };
});

function catalogOperationError(error: unknown): SynzaError {
  if (error instanceof CatalogPublicationError || error instanceof CatalogReadinessError) {
    return new SynzaError({ code: error.code, message: error.message });
  }
  if (error instanceof CatalogValidationError) {
    return new SynzaError({ code: "INVALID_INPUT", message: error.message });
  }
  if (typeof error === "object" && error !== null && "_tag" in error) {
    if (error._tag === "StripeTaxSettingsError") {
      return new SynzaError({
        code: "STRIPE_READ",
        message: "Could not read Stripe Tax Settings.",
      });
    }
    if (error._tag === "UnresolvedStripeTaxTreatment") {
      return new SynzaError({ code: "BLOCKED", message: "Stripe tax treatment is unresolved." });
    }
    return new SynzaError({
      code: billingStorageErrorCode(error),
      message: "The billing store did not confirm the catalog operation.",
    });
  }
  return new SynzaError({ code: "INTERNAL_ERROR", message: "The catalog operation failed." });
}
