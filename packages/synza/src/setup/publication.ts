/* Publish from shared options in a private storage scope without starting the host server. */
import { Effect } from "effect";

import { failure, toSynzaError } from "#api/failure.ts";
import { previewCatalog, syncCatalog } from "#catalog/publication.ts";
import type { CatalogPreview, DisplayWarning } from "#catalog/publication.ts";

import { configurationFailure, isResolvedOptions, resolveOptions } from "./options.ts";
import type { SynzaOptions } from "./options.ts";
import { createRuntime } from "./runtime.ts";

// @lat: [[runtime#Integration configuration and lifecycle#Catalog publication configuration]]
export const publishCatalog = Effect.fnUntraced(function* <E, R>(
  input: SynzaOptions,
  approve: (preview: CatalogPreview) => Effect.Effect<boolean, E, R>,
) {
  const setup = yield* Effect.sync(() => prepareSetup(input)).pipe(
    Effect.catchDefect(configurationFailure),
  );
  return yield* setup.publishCatalog(approve);
});

// Keep publication bound to the options inspected before storage approval.
export function prepareSetup(input: unknown) {
  const options = isResolvedOptions(input) ? input : resolveOptions(input);
  const publish = Effect.fnUntraced(function* <E, R>(
    approve: (preview: CatalogPreview) => Effect.Effect<boolean, E, R>,
  ) {
    if (options.storage.type === "memory")
      return yield* Effect.fail(failure("INVALID_INPUT", "Standalone Memory publication"));
    const storage = yield* Effect.acquireRelease(
      Effect.sync(() => createRuntime(options)),
      (runtime) => Effect.orDie(runtime.close),
    );
    const classify = (error: unknown) => toSynzaError(error, options.provider.errorCode);
    const preview = yield* storage.run(previewCatalog).pipe(Effect.mapError(classify));
    const published = yield* approve(preview);
    const warnings = published
      ? (yield* storage.run(syncCatalog).pipe(Effect.mapError(classify))).warnings
      : [];
    const result: PublicationResult = { preview, published, warnings };
    return result;
  }, Effect.scoped);
  return { options, publishCatalog: publish };
}

export interface PublicationResult {
  readonly preview: CatalogPreview;
  readonly published: boolean;
  readonly warnings: readonly DisplayWarning[];
}
