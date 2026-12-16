/* Correlate paid Start notifications without giving them dispatch permission. */
import { Data, Effect, Option } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingTransaction, completePaidStart } from "synza/provider";

import type { invoiceObservations } from "#invoice/observation.ts";
import type { StripeContext } from "#setup/context.ts";
import { id, validId } from "#setup/read.ts";
import { processWebhook } from "#webhook/processing.ts";
import type { WebhookTables, WithClaim } from "#webhook/processing.ts";

import { startBinding } from "./binding.ts";
import type { StartBinding } from "./binding.ts";
import { CheckoutLinkFailed, verifyCheckout } from "./checkoutPayments.ts";
import { DirectLinksFailed, resolvePayment } from "./direct.ts";
import type { DirectTables } from "./direct.ts";
import { readCheckout, readInvoice, readSubscription } from "./requests.ts";
import { verifyInitial } from "./verification.ts";
import type { AppliedTerms } from "./verification.ts";

export function subscriptionEvents(
  db: JazzDb,
  tables: DirectTables & WebhookTables,
  client: Stripe,
  displayInvoice: ReturnType<typeof invoiceObservations>["displayInvoice"],
  notify?: StripeContext["notify"],
) {
  // @lat: [[webhook#Supported events]]
  const startEvent = Effect.fnUntraced(function* (
    event: {
      readonly id: string;
      readonly type: string;
      readonly data: { readonly object: unknown };
    },
    resource: StartResource,
  ) {
    const completed = yield* processWebhook(
      db,
      tables,
      event,
      resource,
      (withClaim) =>
        readPayment(resource, withClaim).pipe(
          // @lat: [[invoice#Synchronize invoice observations]]
          // The signed invoice can refresh display even when Start verification fails.
          Effect.tapError(() =>
            resource.object === "invoice"
              ? displayInvoice(resource.id, event.data.object, Option.none())
              : Effect.void,
          ),
        ),
      (tx, observation) =>
        completePaidStart(tx, tables, observation.evidence).pipe(
          Effect.map(({ activated }) => ({ ...observation, activated })),
        ),
      (error) => {
        if (!(error instanceof DirectLinksFailed || error instanceof CheckoutLinkFailed))
          return "PROVIDER_READ";
        return error.outcome === "unknown" ? "UNKNOWN" : "LOCAL_ACCEPTANCE";
      },
    );
    if (Option.isNone(completed)) return;
    const { original, invoice, activated } = completed.value;
    if (activated && notify) yield* notify(original.terms.customerId);
    const owner = {
      customerId: original.terms.customerId,
      stripeCustomerId: original.stripeCustomerId,
    };
    if (invoice) yield* displayInvoice(invoice.id, invoice, Option.some(owner));
  });

  const readPayment = Effect.fnUntraced(function* (resource: StartResource, withClaim: WithClaim) {
    const original = yield* locateSelection(resource);
    if (original.binding.paymentRoute === "checkout") {
      const { sessionId, applied, invoice, evidence } = yield* verifyCheckout(
        client,
        tables,
        original,
        withClaim,
        resource.object === "invoice" ? resource.id : undefined,
      );
      if (
        !applied ||
        requiresLifecycleProcessing(original, applied) ||
        (resource.object === "checkout.session" && resource.id !== sessionId) ||
        (resource.object === "subscription" && resource.id !== applied.stripeSubscriptionId)
      )
        return yield* new UnresolvedEvent({ resourceId: resource.id });
      return { original, evidence, invoice };
    }
    if (resource.object === "checkout.session")
      return yield* new UnresolvedEvent({ resourceId: resource.id });
    const verified = yield* verifyInitial(client, original);
    const { links } = verified;
    const verifiedId =
      resource.object === "invoice" ? links.stripeInvoiceId : links.stripeSubscriptionId;
    if (
      verifiedId !== resource.id ||
      requiresLifecycleProcessing(original, { ...links, accessEndsAt: verified.accessEndsAt })
    )
      return yield* new UnresolvedEvent({ resourceId: resource.id });
    const evidence = yield* resolvePayment(client, original, verified, tables, withClaim);
    return { evidence, original, invoice: verified.invoice };
  });

  // @lat: [[stripe#Operation identity and correlation]]
  const locateSelection = Effect.fnUntraced(function* (resource: StartResource) {
    const resourceId = resource.id;
    const byReference = (reference: string) =>
      billingTransaction(db, (tx) => startBinding(tx, tables, reference));
    if (resource.object === "checkout.session") {
      const known = yield* boundSelection({ stripeCheckoutSessionId: resourceId }, resourceId);
      if (Option.isSome(known)) return known.value;
      const session = yield* readCheckout(client, resourceId);
      if (session.mode !== "subscription" || !validId(session.client_reference_id))
        return yield* new UnresolvedEvent({ resourceId });
      return yield* byReference(session.client_reference_id);
    }
    const selection = yield* boundSelection(
      resource.object === "invoice"
        ? { stripeInvoiceId: resourceId }
        : { stripeSubscriptionId: resourceId },
      resourceId,
    );
    if (Option.isSome(selection)) return selection.value;
    // Only fresh reads after the binding snapshot can authorize the selection.
    const unresolved = new UnresolvedEvent({ resourceId });
    let stripeSubscriptionId = resourceId;
    if (resource.object === "invoice") {
      const invoice = yield* readInvoice(client, resourceId);
      const parent = invoice.parent?.subscription_details;
      if (invoice.status !== "draft") {
        const reference = parent?.metadata?.synza_subscription_id;
        if (validId(reference)) return yield* byReference(reference);
        return yield* unresolved;
      }
      // Draft metadata is mutable. Locate the selection through the parent Subscription.
      const parentId = id(parent?.subscription ?? null);
      if (invoice.parent?.type !== "subscription_details" || !validId(parentId))
        return yield* unresolved;
      stripeSubscriptionId = parentId;
      const bound = yield* boundSelection({ stripeSubscriptionId }, resourceId);
      if (Option.isSome(bound)) return bound.value;
    }
    const subscription = yield* readSubscription(client, stripeSubscriptionId);
    const reference = subscription.metadata?.synza_subscription_id;
    if (validId(reference)) return yield* byReference(reference);
    return yield* unresolved;
  });

  function boundSelection(
    link:
      | { stripeInvoiceId: string }
      | { stripeSubscriptionId: string }
      | { stripeCheckoutSessionId: string },
    resourceId: string,
  ) {
    return billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const rows = yield* tx.all(tables.synza_stripe_subscription.where(link));
        if (!rows.length) return Option.none();
        const selection = rows[0].pendingSubscriptionId ?? rows[0].currentAssignmentId;
        if (rows.length !== 1 || !selection) return yield* new UnresolvedEvent({ resourceId });
        const binding = yield* startBinding(tx, tables, selection);
        return Option.some(binding);
      }),
    );
  }

  return { startEvent };
}

function requiresLifecycleProcessing(original: StartBinding, links: AppliedTerms) {
  if (original.target.phase !== "accepted") return false;
  const { binding } = original;
  return (
    links.accessEndsAt?.getTime() !== original.target.accessEndsAt?.getTime() ||
    links.status !== binding.status ||
    links.currentPeriodStartAt.getTime() !== binding.currentPeriodStartAt?.getTime() ||
    links.currentPeriodEndAt.getTime() !== binding.currentPeriodEndAt?.getTime()
  );
}

type StartResource = {
  readonly id: string;
  readonly object: "invoice" | "subscription" | "checkout.session";
};
class UnresolvedEvent extends Data.TaggedError("UnresolvedEvent")<{ resourceId: string }> {}
