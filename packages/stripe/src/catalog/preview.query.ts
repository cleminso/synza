import { Effect } from "effect";

import { evaluateCatalog } from "synza/catalog";
import type { CatalogPublicationPreview } from "synza/plugin";

import { prepareCatalog, type CatalogInputs } from "./prepare.ts";
import { publicationConflict } from "./publication.storage.ts";

// @lat: [[stripe#Catalog publication]]
// Preview reads retained proof only. It neither scans remote drift nor accepts readiness.
export const previewCatalog = Effect.fnUntraced(function* (options: CatalogInputs) {
  const { db, plans, currency, destination, taxTreatment } = yield* prepareCatalog(options);
  const versions = yield* evaluateCatalog(db, options.app, { plans, currency, taxTreatment });
  const mappings = yield* db.all(options.app.synza_stripe_product);
  return {
    currency,
    taxTreatment: taxTreatment ?? null,
    destination: destination
      ? { accountId: destination.accountId, livemode: destination.livemode }
      : null,
    plans: versions.map((version): CatalogPublicationPreview["plans"][number] => {
      const base = { planId: version.planId, version: version.version, change: version.action };
      if (!version.paid) {
        return { ...base, publication: version.publishedAt === null ? "incomplete" : "ready" };
      }
      const exact = mappings.filter((mapping) => mapping.planVersionId === version.versionId);
      const conflict = destination
        ? publicationConflict(mappings, version.planId, version.versionId, destination.scope)
        : undefined;
      if (conflict) return { ...base, publication: "blocked", reason: conflict.message };
      // Readiness counts every exact-version mapping, including malformed cross-Plan rows.
      // Keep claim admission unchanged; this stricter read must not report false readiness.
      if (exact.length > 1) {
        return {
          ...base,
          publication: "blocked",
          reason: "The Plan version has duplicate Stripe mappings.",
        };
      }
      const [mapping] = exact;
      const ready =
        version.publishedAt !== null &&
        mapping !== undefined &&
        mapping.planId === version.planId &&
        mapping.mappingVerifiedAt !== null &&
        !!mapping.stripeProductId &&
        !!mapping.stripePriceId &&
        mapping.publicationScope === destination?.scope;
      return { ...base, publication: ready ? "ready" : "incomplete" };
    }),
  } satisfies CatalogPublicationPreview;
});
