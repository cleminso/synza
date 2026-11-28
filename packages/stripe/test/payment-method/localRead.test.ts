import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { billingTransaction, SynzaError } from "synza/effect";
import { makeBillingReads } from "../../src/billing/billing.read.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { seedInvoicePaid } from "../fixtures/invoicePaid.fixture.ts";

const instant = new Date("2026-01-01T00:00:00.000Z");

// @lat: [[billingReads#Financial reads]]
it.effect(
  "returns only attached Customer methods in identity order without operational fields",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const other = yield* billingTransaction(db, (tx) =>
        tx.insert(app.synza_customers, {
          customerId: "other",
          recordedAt: instant,
          updatedAt: instant,
        }),
      );
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          for (const [paymentMethodId, customerId, detachedAt] of [
            ["pm_z", seed.customerRowId, null],
            ["pm_a", seed.customerRowId, null],
            ["pm_detached", seed.customerRowId, instant],
            ["pm_foreign", other.id, null],
          ] as const) {
            yield* tx.insert(app.synza_stripe_payment_method, {
              customerId,
              paymentMethodId,
              type: paymentMethodId === "pm_z" ? "card" : "sepa_debit",
              ...(paymentMethodId === "pm_z"
                ? { cardBrand: "visa", cardLast4: "4242", cardExpMonth: 12, cardExpYear: 2035 }
                : {}),
              detachedAt,
              recordedAt: instant,
              updatedAt: instant,
            });
          }
        }),
      );
      const before = yield* billingState(db);
      const result = yield* billingTransaction(db, (tx) =>
        makeBillingReads(app).paymentMethods(tx, seed.customerRowId),
      );
      assert.deepStrictEqual(result, [
        {
          paymentMethodId: "pm_a",
          type: "sepa_debit",
          cardBrand: null,
          cardLast4: null,
          cardExpMonth: null,
          cardExpYear: null,
        },
        {
          paymentMethodId: "pm_z",
          type: "card",
          cardBrand: "visa",
          cardLast4: "4242",
          cardExpMonth: 12,
          cardExpYear: 2035,
        },
      ]);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
);

// @lat: [[stripeSchema#Stripe tables#Saved payment method]]
it.effect("rejects inconsistent stored card facts", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const seed = yield* seedInvoicePaid(db);
    assert.deepStrictEqual(
      yield* billingTransaction(db, (tx) =>
        makeBillingReads(app).paymentMethods(tx, seed.customerRowId),
      ),
      [],
    );
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_stripe_payment_method, {
        customerId: seed.customerRowId,
        paymentMethodId: "pm_bad",
        type: "card",
        cardBrand: "visa",
        recordedAt: instant,
        updatedAt: instant,
      }),
    );
    const error = yield* Effect.flip(
      billingTransaction(db, (tx) => makeBillingReads(app).paymentMethods(tx, seed.customerRowId)),
    );
    assert(error instanceof SynzaError);
    assert.strictEqual(error.code, "INTERNAL_ERROR");
  }),
);
