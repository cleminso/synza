import { Effect, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { CustomerIdSchema, findCustomer, mapStorageError } from "../customer/customer.ts";
import type { CustomerTables } from "../customer/customer.ts";
import { SynzaError } from "../error/synzaError.ts";
import { billingTransaction } from "../jazz/billingTransaction.ts";
import type { BillingReads, Page } from "./billingRead.model.ts";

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
