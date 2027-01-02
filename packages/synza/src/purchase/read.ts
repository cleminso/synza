/* Read local acquisitions and their original benefits without inspecting payments. */
import { Array, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { defineOperation } from "#api/operation.ts";
import { countIds, pageResult, readPage } from "#api/pagination.ts";
import { requireSynzaCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaPurchase } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { readKey } from "./contracts.ts";
import { agreementFromVersion, InvalidPurchase, purchaseLimit } from "./terms.ts";
import type { PurchaseTerms } from "./terms.ts";

// @lat: [[purchase#Read purchases]]
export const getPurchase = defineOperation(readKey)(({ db, tables }: Reads, key) =>
  billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const synzaCustomerId = yield* requireSynzaCustomerId(tx, tables, key.customerId);
      const row = yield* tx.one(
        tables.synza_purchase.where({ id: key.purchaseId, synzaCustomerId }),
      );
      if (Option.isNone(row)) return null;
      const [detail] = yield* summaries(tx, tables, [row.value]);
      return detail;
    }),
  ),
);

// @lat: [[billingApi#Financial query pagination]]
export const listPurchases = defineOperation(readPage)(({ db, tables }: Reads, page) =>
  billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const synzaCustomerId = yield* requireSynzaCustomerId(tx, tables, page.customerId);
      const accepted = tables.synza_purchase.where({
        synzaCustomerId,
        acceptedAt: { isNull: false },
      });
      const total = yield* countIds(tx, accepted.select("id"));
      const rows =
        page.offset >= total
          ? []
          : yield* tx.all(
              accepted
                .orderBy("acceptedAt", "desc")
                .orderBy("id", "desc")
                .limit(page.limit)
                .offset(page.offset),
            );
      const data = yield* summaries(
        tx,
        tables,
        rows.filter((row): row is SynzaPurchase & { acceptedAt: Date } => row.acceptedAt !== null),
      );
      return pageResult(data, total, page);
    }),
  ),
);

const summaries = Effect.fnUntraced(function* <Row extends SynzaPurchase>(
  tx: JazzTransaction,
  tables: Reads["tables"],
  rows: readonly Row[],
) {
  const data: (PurchaseSummary & { readonly acceptedAt: Row["acceptedAt"] })[] = [];
  if (!rows.length) return data;
  const { versions, benefits } = yield* readPurchasedPlans(tx, tables, rows);
  for (const row of rows) {
    const {
      purchaseId,
      planId,
      planVersionId,
      unitAmountCents,
      quantity,
      currency,
      totalAmountCents,
    } = yield* agreementFromVersion(row, versions.get(row.planVersionId));
    const includes = [];
    for (const { feature, limit } of benefits[planVersionId] ?? []) {
      if (!feature) return yield* new InvalidPurchase({ purchaseId, field: "synzaFeatureId" });
      includes.push({
        featureId: feature.featureId,
        limit: purchaseLimit(limit, quantity),
      });
    }
    data.push({
      purchaseId,
      planId,
      planVersionId,
      unitAmount: unitAmountCents,
      quantity,
      currency,
      amount: totalAmountCents,
      includes,
      acceptedAt: row.acceptedAt,
      ...(row.requestId ? { requestId: row.requestId } : {}),
    });
  }
  return data;
});

const readPurchasedPlans = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Reads["tables"],
  rows: readonly SynzaPurchase[],
) {
  const ids = [...new Set(rows.map((row) => row.planVersionId))];
  const versions = yield* tx.all(tables.synza_plan_version.where({ id: { in: ids } }));
  const features = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: { in: ids } }).include({ feature: true }),
  );
  return {
    versions: new Map(versions.map((version) => [version.id, version])),
    benefits: Array.groupBy(features, (item) => item.planVersionId),
  };
});

type Reads = Pick<BillingContext, "db" | "tables">;
export interface PurchaseSummary {
  readonly purchaseId: string;
  readonly requestId?: string;
  readonly planId: string;
  readonly planVersionId: string;
  /** Price per unit in cents. */
  readonly unitAmount: bigint;
  /** Commercial total in cents, not the amount collected. */
  readonly amount: bigint;
  readonly currency: PurchaseTerms["currency"];
  readonly quantity: bigint;
  readonly includes: readonly { readonly featureId: string; readonly limit: bigint | null }[];
  readonly acceptedAt: Date | null;
}
export interface PurchaseList extends Effect.Success<ReturnType<typeof listPurchases>> {}
