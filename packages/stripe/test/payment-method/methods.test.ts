import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";

import { billingTransaction } from "synza/provider";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { paymentMethods, saveCheckoutMethod } from "#payment-method/methods.ts";

import { saveCustomer } from "../../../synza/test/customer/save.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";

// @lat: [[paymentMethod#Synchronize saved payment methods]]
it.effect("competing Checkout acceptances keep the first accepted default", () =>
  Effect.gen(function* () {
    const db = yield* memoryDatabase({ app, permissions });
    yield* saveCustomer(db, app, [], "usd", { id: "org" });
    const [owner] = yield* db.all(app.synza_customer);
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_stripe_customer, { customerId: owner.id, stripeCustomerId: "cus_org" }),
    );
    const method = {
      object: "payment_method",
      customer: "cus_org",
      type: "card",
      id: "pm_first",
    } as const;
    const staged = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const competing = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* saveCheckoutMethod(tx, app, owner.id, { ...method, id: "pm_second" });
        yield* Deferred.succeed(staged, undefined);
        yield* Deferred.await(resume);
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(staged);
    yield* billingTransaction(db, (tx) => saveCheckoutMethod(tx, app, owner.id, method));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(competing);
    const rows = yield* billingTransaction(db, (tx) => paymentMethods(app, tx, owner.id));
    assert.deepStrictEqual(
      rows.map((row) => [row.paymentMethodId, row.isDefault]),
      [
        ["pm_first", true],
        ["pm_second", false],
      ],
    );
  }),
);
