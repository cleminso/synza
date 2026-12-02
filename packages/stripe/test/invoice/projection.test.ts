import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { billingTransaction, SynzaError } from "synza/effect";

import {
  deleteDraftInvoiceProjection,
  InvoiceObservationChanged,
  readInvoiceRevision,
  writeInvoiceProjection,
  type InvoiceProjection,
} from "#invoice/projection.storage.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { makeInvoicePaidTransport, seedInvoicePaid } from "../fixtures/invoicePaid.fixture.ts";

const scope = { accountId: "acct_local", livemode: false };

// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect("scopes invoice writes and retains a terminal draft tombstone", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const customer = yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_customers, {
        customerId: "draft-owner",
      }),
    );
    const invoice: InvoiceProjection = {
      invoiceId: "in_deleted_draft",
      number: null,
      description: null,
      hostedUrl: null,
      createdAt: now,
      periodStartAt: now,
      periodEndAt: now,
      status: "draft",
      currency: "usd",
      total: 100n,
      amountPaid: 0n,
      amountRemaining: 100n,
    };
    yield* billingTransaction(db, (tx) =>
      writeInvoiceProjection(tx, app, {
        scope,
        customerRowId: customer.id,
        invoice,
        expectedRevision: null,
      }),
    );
    const revision = yield* billingTransaction(db, (tx) =>
      readInvoiceRevision(tx, app, invoice.invoiceId, scope),
    );
    const before = yield* db.all(app.synza_stripe_invoice);
    const foreign = yield* Effect.flip(
      billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          scope,
          customerRowId: "another-customer",
          invoice: { ...invoice, status: "paid" },
          expectedRevision: revision,
        }),
      ),
    );
    assert(foreign instanceof SynzaError);
    assert.strictEqual(foreign.code, "OUTCOME_UNKNOWN");
    assert.deepStrictEqual(yield* db.all(app.synza_stripe_invoice), before);
    yield* billingTransaction(db, (tx) =>
      deleteDraftInvoiceProjection(tx, app, {
        customerRowId: customer.id,
        invoiceId: invoice.invoiceId,
        expectedRevision: revision,
      }),
    );
    assert.isEmpty(yield* db.all(app.synza_stripe_invoice));
    const tombstone = yield* db.all(
      app.synza_stripe_invoice.includeDeleted().select("*", "$deletedAt"),
    );
    assert.lengthOf(tombstone, 1);
    assert.instanceOf(tombstone[0]!.$deletedAt, Date);
    const deletedRevision = yield* billingTransaction(db, (tx) =>
      readInvoiceRevision(tx, app, invoice.invoiceId, scope),
    );
    assert.notDeepEqual(deletedRevision, revision);
    const stale = yield* Effect.flip(
      billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          scope,
          customerRowId: customer.id,
          invoice,
          expectedRevision: revision,
        }),
      ),
    );
    assert(stale instanceof InvoiceObservationChanged);
    const resurrection = yield* Effect.flip(
      billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          scope,
          customerRowId: customer.id,
          invoice: { ...invoice, status: "paid" },
          expectedRevision: deletedRevision,
        }),
      ),
    );
    assert(resurrection instanceof SynzaError);
    assert.strictEqual(resurrection.code, "OUTCOME_UNKNOWN");
    assert.deepStrictEqual(
      yield* db.all(app.synza_stripe_invoice.includeDeleted().select("*", "$deletedAt")),
      tombstone,
    );
  }),
);

// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
it.effect(
  "fences stale verified invoice writers, advances refresh revisions, and rejects deleting a paid invoice as a draft",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      const remote = makeInvoicePaidTransport(seed).invoice;
      const now = new Date(remote.created * 1000);
      const projection: InvoiceProjection = {
        invoiceId: remote.id,
        number: remote.number,
        description: null,
        hostedUrl: null,
        createdAt: now,
        periodStartAt: now,
        periodEndAt: new Date(remote.period_end * 1000),
        status: "paid",
        currency: "usd",
        total: 2000n,
        amountPaid: 2000n,
        amountRemaining: 0n,
      };
      const staleRevision = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, remote.id, scope),
      );
      yield* billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          scope,
          customerRowId: seed.customerRowId,
          invoice: projection,
          expectedRevision: staleRevision,
        }),
      );
      const before = yield* billingState(db);
      const stale = yield* Effect.flip(
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_subscriptions, seed.sourceAssignmentId, { phase: "ended" });
            yield* writeInvoiceProjection(tx, app, {
              scope,
              customerRowId: seed.customerRowId,
              expectedRevision: staleRevision,
              invoice: { ...projection, status: "paid" },
            });
          }),
        ),
      );
      assert(stale instanceof InvoiceObservationChanged);
      assert.deepStrictEqual(yield* billingState(db), before);
      const freshRevision = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, remote.id, scope),
      );
      yield* billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          scope,
          customerRowId: seed.customerRowId,
          expectedRevision: freshRevision,
          invoice: { ...projection, status: "paid" },
        }),
      );
      const verified = (yield* db.all(app.synza_stripe_invoice))[0]!;
      assert.notStrictEqual(verified.observationRevision, freshRevision?.revision);
      const refreshRevision = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, remote.id, scope),
      );
      yield* billingTransaction(db, (tx) =>
        writeInvoiceProjection(tx, app, {
          scope,
          customerRowId: seed.customerRowId,
          invoice: { ...projection, number: "REFRESHED" },
          expectedRevision: refreshRevision,
        }),
      );
      const refreshed = (yield* db.all(app.synza_stripe_invoice))[0]!;
      assert.notStrictEqual(refreshed.observationRevision, verified.observationRevision);
      const deleteRevision = yield* billingTransaction(db, (tx) =>
        readInvoiceRevision(tx, app, remote.id, scope),
      );
      const deletion = yield* Effect.flip(
        billingTransaction(db, (tx) =>
          deleteDraftInvoiceProjection(tx, app, {
            customerRowId: seed.customerRowId,
            invoiceId: projection.invoiceId,
            expectedRevision: deleteRevision,
          }),
        ),
      );
      assert(deletion instanceof SynzaError);
      assert.strictEqual(deletion.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_invoice), [refreshed]);
    }),
);
