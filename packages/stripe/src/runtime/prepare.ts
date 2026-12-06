import { Effect } from "effect";
import type { Jazz } from "jazz-tools/backend";
import { JazzError, JazzWriteRejected, type JazzDb, type JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { CatalogReadinessError, CatalogValidationError, type PlanDeclaration } from "synza/catalog";
import { CustomerError, customerStorageError, type upsertCustomer } from "synza/customer";
import { billingStorageErrorCode, SynzaError } from "synza/error";
import type { BillingApp } from "synza/plugin";
import type { SubscriptionCallbacks } from "synza/subscription";

import { makeBillingReads, type BillingReadTables } from "#billing/read.ts";
import {
  CatalogPublicationError,
  previewCatalog,
  publishCatalog,
  type PublicationTables,
} from "#catalog/publication.ts";
import { StripeTaxSettingsError, UnresolvedStripeTaxTreatment } from "#catalog/terms.ts";
import type { StripeCustomerOptions } from "#customers/association.ts";
import { createStripeCustomerPortalSession } from "#customers/portal.ts";
import { prepareStripeCustomerRemoval } from "#customers/remove.ts";
import { synchronizeCustomer } from "#customers/synchronize.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { stripeDestination } from "#provider/scope.ts";
import { makePurchaseIntegration } from "#subscriptions/execute.ts";
import { occupiedPlanVersions } from "#subscriptions/purchase.ts";
import { makeStripeWebhookIngress } from "#webhooks/receive.ts";
import { makeStripeProcessor, type StripeProcessorTables } from "#webhooks/run.ts";

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
export type StripeBillingOptions = {
  readonly db: JazzDb;
  readonly tables: StripeProcessorTables & BillingReadTables;
  readonly apiKey: string;
  readonly signingSecret: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly on?: SubscriptionCallbacks | undefined;
};

// Provider preparation does not open admission or bind replacement core commands.
export const prepareStripeBilling = Effect.fnUntraced(function* (options: StripeBillingOptions) {
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(
      () =>
        new SynzaError({
          code: "SERVICE_UNAVAILABLE",
          message: "Stripe destination could not be verified.",
        }),
    ),
  );
  const ingress = makeStripeWebhookIngress({ ...options, destination });
  // @lat: [[provider#Dedicated integrations]]
  // Capture settings only. Guarded clients stay original-request-local.
  const captured = {
    db: options.db,
    tables: options.tables,
    apiKey: options.apiKey,
    stripeConfig: options.stripeConfig ? { ...options.stripeConfig } : undefined,
    on: { ...options.on },
  };
  return {
    customerProvider: stripeCustomerProvider(captured),
    purchaseIntegration: makePurchaseIntegration(captured),
    billingReads: makeBillingReads(options.tables),
    createCustomerPortalSession: (customerRowId: string, returnUrl: string) =>
      createStripeCustomerPortalSession(
        { ...captured, livemode: destination.livemode },
        customerRowId,
        returnUrl,
      ),
    processor: yield* makeStripeProcessor(options),
    // Core routes the original Request; Stripe owns raw-body verification only.
    handler: ingress,
  };
});

/** Bind capabilities to the existing authority without starting Customer setup. */
function stripeCustomerProvider(
  options: Omit<StripeCustomerOptions, "db"> & {
    readonly tables: StripeProcessorTables & BillingReadTables;
  },
): Parameters<typeof upsertCustomer>[3] {
  return {
    occupiedPlanVersions: (tx, customerId) => occupiedPlanVersions(tx, options.tables, customerId),
    synchronize: (db, id) => synchronizeCustomer({ ...options, db }, id),
    prepareRemoval: (db, id, removalId) =>
      prepareStripeCustomerRemoval({ ...options, db }, id, removalId).pipe(
        Effect.map(
          (accept) => (tx: JazzTransaction) =>
            accept(tx).pipe(
              Effect.mapError((error) =>
                error instanceof CustomerError ? error : customerStorageError(error),
              ),
            ),
        ),
      ),
  };
}

// @lat: [[setup#Integration configuration and lifecycle#Plugin configuration]]
// Publication owns its storage scope; it never starts billing processing.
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
  if (error instanceof StripeTaxSettingsError) {
    return new SynzaError({ code: "STRIPE_READ", message: "Could not read Stripe Tax Settings." });
  }
  if (error instanceof UnresolvedStripeTaxTreatment) {
    return new SynzaError({ code: "BLOCKED", message: "Stripe tax treatment is unresolved." });
  }
  if (error instanceof JazzError || error instanceof JazzWriteRejected) {
    return new SynzaError({
      code: billingStorageErrorCode(error),
      message: "The billing store did not confirm the catalog operation.",
    });
  }
  return new SynzaError({ code: "INTERNAL_ERROR", message: "The catalog operation failed." });
}
