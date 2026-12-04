import { Effect } from "effect";
import { expect, it } from "vitest";

import { listPaymentMethods } from "../../src/billing/read.ts";
import { resolveReturnDestination } from "../../src/billing/returnDestinations.ts";
import { upsertCustomer } from "../../src/customers/setup.ts";
import { customerStore, localProvider } from "../customers/fixtures.ts";

// @lat: [[billingReads#Financial reads]]
it("scopes observations to an existing native Customer and validates pagination", async () => {
  const { jazz, db, tables } = await customerStore();
  try {
    await Effect.runPromise(upsertCustomer(db, tables, { id: "customer" }, localProvider));
    const [customer] = await Effect.runPromise(db.all(tables.synza_customers));
    let scope: string | undefined;
    const reads = {
      paymentMethods: (_tx: unknown, rowId: string) => {
        scope = rowId;
        return Effect.succeed([]);
      },
    };
    expect(
      await Effect.runPromise(
        listPaymentMethods(db, tables, reads, {
          customerId: "customer",
          offset: 10,
        }),
      ),
    ).toEqual({ data: [], total: 0, hasMore: false, limit: 50, offset: 10 });
    expect(scope).toBe(customer?.id);
    scope = undefined;
    expect(
      (
        await Effect.runPromise(
          listPaymentMethods(db, tables, reads, {
            customerId: "missing",
          }).pipe(Effect.flip),
        )
      ).code,
    ).toBe("NOT_FOUND");
    expect(scope).toBeUndefined();
    expect(
      (
        await Effect.runPromise(
          listPaymentMethods(db, tables, reads, {
            customerId: "customer",
            limit: Number.MAX_SAFE_INTEGER + 1,
          }).pipe(Effect.flip),
        )
      ).code,
    ).toBe("INVALID_INPUT");
  } finally {
    await jazz.close();
  }
});

// @lat: [[billingApi#Return destinations]]
it("shares destination authorization across relative and absolute inputs", () => {
  expect(
    resolveReturnDestination("/billing", "https://app.example.test", ["https://app.example.test"]),
  ).toBe("https://app.example.test/billing");
  for (const value of [
    "//evil.test",
    "/\\evil.test",
    " https://app.example.test",
    "https://user@app.example.test",
  ]) {
    expect(() =>
      resolveReturnDestination(value, "https://app.example.test", ["https://app.example.test"]),
    ).toThrow();
  }
});
