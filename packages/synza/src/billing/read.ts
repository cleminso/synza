import { Effect, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { CustomerIdSchema, findCustomer, mapStorageError } from "#customers/profile.ts";
import type { CustomerTables } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";

export type Page<A> = {
  readonly data: readonly A[];
  readonly total: number;
  readonly hasMore: boolean;
  readonly limit: number;
  readonly offset: number;
};

export type SubscriptionObservation = {
  readonly billingStatus: string | null;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean | null;
};

export type InvoiceSummary = {
  readonly invoiceId: string;
  readonly number: string | null;
  readonly description: string | null;
  readonly hostedUrl: string | null;
  readonly createdAt: Date;
  readonly periodStartAt: Date;
  readonly periodEndAt: Date;
  readonly status: "draft" | "open" | "paid" | "uncollectible" | "void" | null;
  readonly currency: string;
  readonly total: bigint;
  readonly amountPaid: bigint;
  readonly amountRemaining: bigint;
};

export type PaymentMethodSummary = {
  readonly paymentMethodId: string;
  readonly type: string;
  readonly cardBrand: string | null;
  readonly cardLast4: string | null;
  readonly cardExpMonth: number | null;
  readonly cardExpYear: number | null;
};

// @lat: [[billingReads#Shared contracts]]
// These capabilities read accepted local facts inside the caller's transaction.
// They neither refresh the provider nor accept billing decisions.
export type BillingReads = {
  readonly subscriptions: (
    tx: JazzTransaction,
    customerRowId: string,
    assignments: readonly { readonly id: string; readonly planVersionId: string }[],
  ) => Effect.Effect<ReadonlyMap<string, SubscriptionObservation>, SynzaError>;
  readonly invoices: (
    tx: JazzTransaction,
    customerRowId: string,
  ) => Effect.Effect<readonly InvoiceSummary[], SynzaError>;
  readonly paymentMethods: (
    tx: JazzTransaction,
    customerRowId: string,
  ) => Effect.Effect<readonly PaymentMethodSummary[], SynzaError>;
};

export type ListFinancialInput = {
  readonly customerId: string;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
};

const InputSchema = Schema.Struct({
  customerId: CustomerIdSchema,
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
const decodeInput = Schema.decodeUnknownEffect(InputSchema);
const invalidInput = () =>
  new SynzaError({ code: "INVALID_INPUT", message: "Invalid financial query input." });

// @lat: [[billingReads#Financial reads]]
// Resolve public identity before reading provider-owned observations. Count and
// page one Customer-scoped snapshot; this does not bound that Customer's history.
const readFinancialPage = Effect.fnUntraced(function* <A>(
  db: JazzDb,
  tables: Pick<CustomerTables, "synza_customers">,
  read: (tx: JazzTransaction, customerRowId: string) => Effect.Effect<readonly A[], SynzaError>,
  suppliedInput: ListFinancialInput,
) {
  const snapshot = yield* Effect.try({
    try: () => ({ ...suppliedInput }),
    catch: invalidInput,
  });
  const input = yield* decodeInput(snapshot).pipe(Effect.mapError(invalidInput));
  const limit = input.limit ?? 50;
  const offset = input.offset ?? 0;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* findCustomer(tx, tables.synza_customers, input.customerId);
      if (!customer)
        return yield* Effect.fail(
          new SynzaError({ code: "NOT_FOUND", message: "Customer was not found." }),
        );
      const rows = yield* read(tx, customer.id);
      return {
        data: rows.slice(offset, offset + limit),
        total: rows.length,
        hasMore: limit < rows.length - offset,
        limit,
        offset,
      } satisfies Page<A>;
    }),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof SynzaError ? error : new SynzaError(mapStorageError(error)),
    ),
  );
});

export const listInvoices = (
  db: JazzDb,
  tables: Pick<CustomerTables, "synza_customers">,
  reads: Pick<BillingReads, "invoices">,
  input: ListFinancialInput,
) => readFinancialPage(db, tables, reads.invoices, input);

export const listPaymentMethods = (
  db: JazzDb,
  tables: Pick<CustomerTables, "synza_customers">,
  reads: Pick<BillingReads, "paymentMethods">,
  input: ListFinancialInput,
) => readFinancialPage(db, tables, reads.paymentMethods, input);
