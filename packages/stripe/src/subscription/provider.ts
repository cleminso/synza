/* Reserve one Stripe route and verify the same Start for commands and signed deliveries. */
import { Effect, Option, Redacted, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingTransaction, SubscriptionConflict } from "synza/provider";
import type {
  StartProvider,
  StartTerms,
  StripeAuthenticationAction,
  StartEvidence,
} from "synza/provider";

import { createAndBind, customerMapping } from "#customer/provider.ts";
import type { SynzaStripeSubscription } from "#jazz/bindings/jazz.generated.ts";
import { paymentPreference } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";
import { invalidResponse, validId } from "#setup/read.ts";
import { UnhandledWebhook } from "#webhook/processing.ts";

import { selectionTerms } from "./agreement.ts";
import { StartUnknown, verifyStart } from "./verification.ts";
import type { StartEvent, StripeStart, VerifiedStart } from "./verification.ts";

// @lat: [[stripe#Payment route selection]]
export function startProvider(
  ctx: StripeContext,
): StartProvider<StripeAuthenticationAction, StripeFailure> {
  const { db, tables, stripe } = ctx;
  return {
    route: Effect.fnUntraced(function* (tx, customer, forceCheckout) {
      const link = yield* customerMapping(tx, tables, customer.id);
      if (forceCheckout && Option.isSome(link))
        return { ...link.value, route: "checkout" } as const;
      return {
        resolve: Effect.gen(function* () {
          const owner = Option.isSome(link)
            ? link.value
            : yield* createAndBind(db, tables, stripe, customer);
          if (!forceCheckout) {
            const preference = yield* paymentPreference(stripe, owner.providerId);
            if (preference.default_source === undefined)
              return yield* invalidResponse(owner.providerId, "default_source");
            if (preference.card && preference.default_source === null)
              return { ...owner, route: "direct" } as const;
          }
          return { ...owner, route: "checkout" } as const;
        }),
      };
    }),
    reserve: Effect.fnUntraced(function* (tx, terms, route, destinations) {
      // @lat: [[stripe#Currency changes]]
      // One Stripe Customer owns all paid Groups. Include reservations without remote IDs.
      const obligations = yield* tx.all(
        tables.synza_subscription
          .where({
            customerId: terms.customerId,
            phase: { in: ["pending", "accepted"] },
            endedAt: null,
            billingInterval: { isNull: false },
          })
          .select("id")
          .include({ planVersion: tables.synza_plan_version.select("priceCurrency") }),
      );
      if (obligations.some((row) => row.planVersion?.priceCurrency !== terms.currency))
        return yield* new SubscriptionConflict({ selectionId: terms.selectionId });
      const binding = yield* tx.insert(
        tables.synza_stripe_subscription,
        {
          paymentRoute: route.route,
          stripeCustomerMappingId: route.mappingId,
        },
        { id: terms.selectionId },
      );
      return {
        payment: payment(ctx, terms, binding, route.providerId, {
          create: { destinations: route.route === "checkout" ? destinations : undefined },
        }),
      };
    }),
    inspect: (tx, terms) => inspect(tx, ctx, terms),
  };
}

// @lat: [[stripe#Operation identity and correlation]]
export const prepareStartEvent = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  event: StartEvent,
  selectionId: string | null | undefined,
  customerRef: string | null,
) {
  const unsupported = () => new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  if (!selectionId) {
    const links = event.links;
    const byResource = links.sessionId
      ? { stripeCheckoutSessionId: links.sessionId }
      : links.invoiceId
        ? { stripeInvoiceId: links.invoiceId }
        : links.subscriptionId
          ? { stripeSubscriptionId: links.subscriptionId }
          : undefined;
    if (!byResource) return yield* unsupported();
    let rows = yield* tx.all(
      ctx.tables.synza_stripe_subscription.where(byResource).select("id").limit(2),
    );
    if (!rows.length && links.invoiceId && links.subscriptionId) {
      rows = yield* tx.all(
        ctx.tables.synza_stripe_subscription
          .where({ stripeSubscriptionId: links.subscriptionId })
          .select("id")
          .limit(2),
      );
    }
    if (rows.length !== 1) return yield* unsupported();
    selectionId = rows[0].id;
  }
  if (!isSelectionId(selectionId)) return yield* unsupported();
  const terms = yield* selectionTerms(tx, ctx, selectionId);
  return yield* inspect(tx, ctx, terms, event, customerRef);
});

const inspect = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  terms: StartTerms,
  event?: StartEvent,
  customerRef?: string | null,
) {
  const binding = Option.getOrUndefined(
    yield* tx.one(
      ctx.tables.synza_stripe_subscription
        .where({ id: terms.selectionId })
        .include({ stripeCustomerMapping: true }),
    ),
  );
  const mapping = binding?.stripeCustomerMapping;
  if (
    !binding ||
    !mapping ||
    mapping.customerId !== terms.customerId ||
    (customerRef !== undefined && customerRef !== mapping.stripeCustomerId)
  )
    return yield* new StartUnknown({ field: "Start ownership" });
  // An update after activation can carry lifecycle work that Start cannot accept.
  if (event && lifecycleEvent(event) && binding.currentAssignmentId)
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  // Order the signed cancellation before discovery. It cannot supply missing payment links.
  if (event?.type === "customer.subscription.deleted") {
    const { subscriptionId } = event.links;
    if (
      !validId(subscriptionId) ||
      (binding.stripeSubscriptionId && binding.stripeSubscriptionId !== subscriptionId)
    )
      return yield* new StartUnknown({ field: "Start references" });
    if (
      Option.isSome(
        yield* tx.one(
          ctx.tables.synza_subscription.where({ id: binding.id, phase: "pending" }).select("id"),
        ),
      )
    )
      yield* tx.update(ctx.tables.synza_stripe_subscription, binding.id, {
        observationRevision: binding.observationRevision + 1,
      });
  }
  return { payment: payment(ctx, terms, binding, mapping.stripeCustomerId, { event }) };
});

function lifecycleEvent(event: StartEvent) {
  return (
    !!event.session ||
    [
      "customer.subscription.updated",
      "customer.subscription.paused",
      "customer.subscription.deleted",
    ].includes(event.type)
  );
}

const payment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  terms: StartTerms,
  binding: SynzaStripeSubscription,
  customerRef: string,
  input: Parameters<typeof verifyStart>[2],
) {
  const start: StripeStart = {
    selectionId: terms.selectionId,
    priceId: terms.priceId,
    currency: terms.currency,
    customerRef,
    route: binding.paymentRoute,
    sessionId: binding.stripeCheckoutSessionId ?? undefined,
    subscriptionId: binding.stripeSubscriptionId ?? undefined,
    invoiceId: binding.stripeInvoiceId ?? undefined,
  };
  const verified: VerifiedStart = yield* verifyStart(ctx, start, input).pipe(
    Effect.mapError((error) =>
      error instanceof StartUnknown
        ? error
        : new StartUnknown({ field: "Start verification", cause: Redacted.make(error) }),
    ),
    // @lat: [[stripe#Verification by operation]]
    // A failed component does not undo verified ownership or complete a delivery.
    Effect.tapError((error) => {
      if (
        !error.blocksActivation &&
        (!error.subscriptionId || error.subscriptionId === start.subscriptionId) &&
        (!error.sessionId || error.sessionId === start.sessionId) &&
        (!error.invoiceId || error.invoiceId === start.invoiceId)
      )
        return Effect.void;
      return billingTransaction(ctx.db, (tx) => record(tx, ctx.tables, binding, error));
    }),
  );
  return {
    terms,
    state: verified.state,
    record: (tx, accepted) => record(tx, ctx.tables, binding, verified, accepted, input.event),
  } satisfies StartEvidence<StripeAuthenticationAction, StripeFailure>;
});

// @lat: [[stripe#Operation identity and correlation]]
const record = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeContext["tables"],
  binding: SynzaStripeSubscription,
  evidence: VerifiedStart | StartUnknown,
  accepted = false,
  event?: StartEvent,
) {
  const table = tables.synza_stripe_subscription;
  if (
    evidence instanceof StartUnknown &&
    Option.isNone(
      yield* tx.one(
        tables.synza_subscription.where({ id: binding.id, phase: "pending" }).select("id"),
      ),
    )
  )
    return;
  const current = Option.getOrUndefined(yield* tx.one(table.where({ id: binding.id })));
  if (
    !current ||
    current.stripeCustomerMappingId !== binding.stripeCustomerMappingId ||
    current.paymentRoute !== binding.paymentRoute ||
    (current.currentAssignmentId && current.currentAssignmentId !== binding.id)
  )
    return yield* new StartUnknown({ field: "Start binding" });
  // A command can activate while the delivery reads Stripe. Recheck with the receipt.
  if (event && lifecycleEvent(event) && current.currentAssignmentId)
    return yield* new UnhandledWebhook({ eventId: event.id, domain: "subscription" });
  const links = {
    stripeSubscriptionId: evidence.subscriptionId,
    stripeCheckoutSessionId: evidence.sessionId,
    stripeInvoiceId: evidence.invoiceId,
  };
  const changes: Partial<typeof current> = {};
  for (const field of [
    "stripeSubscriptionId",
    "stripeCheckoutSessionId",
    "stripeInvoiceId",
  ] as const) {
    const value = links[field];
    if (!value || value === current[field]) continue;
    // The empty predicate also protects concurrent first claims by another selection.
    if (
      current[field] ||
      Option.isSome(yield* tx.one(table.where({ [field]: value }).select("id")))
    )
      return yield* new StartUnknown({ field });
    changes[field] = value;
  }
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  // Only activation depends on the old observation. Retain independent links on failure.
  if (!accepted && "state" in evidence && evidence.state.status === "active") {
    if (current.observationRevision !== binding.observationRevision)
      return yield* new StartUnknown({ field: "superseded Start" });
    changes.currentAssignmentId = binding.id;
    changes.status = "active";
    changes.stripeSubscriptionItemId = evidence.itemId ?? null;
    changes.currentPeriodStartAt = evidence.periodStart ?? null;
    changes.currentPeriodEndAt = evidence.periodEnd ?? null;
  } else if (!current.currentAssignmentId && evidence.blocksActivation) {
    changes.observationRevision = current.observationRevision + 1;
  }
  if (Object.keys(changes).length) yield* tx.update(table, binding.id, changes);
});

const isSelectionId = Schema.is(Schema.String.check(Schema.isUUID()));
