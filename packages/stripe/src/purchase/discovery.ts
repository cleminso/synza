/* Locate the original payment when a command or signed event lacks its resource. */
import { Data, Effect } from "effect";
import type Stripe from "stripe";

import { options } from "#setup/protocol.ts";
import { id, invalidResponse, read, referenceId, validId, validPage } from "#setup/read.ts";

import { retrieveIntent, retrieveSession } from "./requests.ts";
import {
  conflict,
  isDelayedSession,
  isInvoiceCancellation,
  isIntent,
  isPurchaseId,
  isSession,
  mismatch,
  PaymentReferenceConflict,
  sessionEvidence,
} from "./verification.ts";
import type { PaymentSource, StripePayment } from "./verification.ts";

// @lat: [[purchase#Handle uncertain payment]]
export const resolvePaymentResource = Effect.fnUntraced(function* (
  client: Stripe,
  payment: StripePayment,
  source?: PaymentSource,
) {
  const { purchaseId, route } = payment.terms;
  if (!validId(payment.customerRef)) return yield* mismatch(payment, "customer");
  if (source?.session || (route === "direct" && source?.intent)) return source;
  const intentId = source?.intentId ?? payment.intentId;
  const sessionId = payment.sessionId;
  if (
    (intentId !== undefined && !validId(intentId)) ||
    (sessionId !== undefined && !validId(sessionId)) ||
    (payment.intentId !== undefined && payment.intentId !== intentId) ||
    (route === "direct" && sessionId) ||
    (source?.intent && isInvoiceCancellation(source.intent))
  )
    return yield* conflict({ intentId, sessionId }, purchaseId);
  if (route === "direct") {
    const intent = intentId
      ? yield* retrieveIntent(client, intentId)
      : yield* findIntent(client, payment);
    return { intent, intentId };
  }
  // An Intent identifies the Checkout Session, but cannot prove its items or settlement.
  const session = sessionId
    ? yield* retrieveSession(client, sessionId)
    : yield* findSession(
        client,
        intentId ? { intentId } : { purchaseId, customer: payment.customerRef },
      );
  if (!session) return yield* new PaymentNotLocated({ purchaseId });
  // Only continuation needs to distinguish a failed delayed payment from processing.
  if (!source && isDelayedSession(session) && validId(session.payment_intent)) {
    const intent = yield* retrieveIntent(client, session.payment_intent);
    if (!isIntent(intent)) return yield* invalidResponse(session.id, "payment_intent");
    return { session, sessionId, intent, intentId };
  }
  return { ...source, session, sessionId, intentId };
});

// @lat: [[stripe#Operation identity and correlation]]
export const discoverPaymentOrigin = Effect.fnUntraced(function* (
  client: Stripe,
  source: PaymentSource,
) {
  const { intentId, sessionId } = source;
  const links = { intentId, sessionId };
  const missing = new PaymentReferenceConflict({ reason: "Missing", links });
  if (!validId(intentId)) return yield* missing;
  if (sessionId) {
    if (source.expanded || source.intent) return yield* missing;
    const intent = yield* retrieveIntent(client, intentId);
    if (!isIntent(intent) || intent.id !== intentId || isInvoiceCancellation(intent))
      return yield* invalidResponse(intentId, "payment_intent");
    const purchaseId = intent.metadata?.synza_purchase_id;
    if (purchaseId === undefined) return yield* missing;
    if (!isPurchaseId(purchaseId))
      return yield* new PaymentReferenceConflict({ reason: "Invalid", links });
    return { ...source, intent, purchaseId };
  }
  if (!source.intent) return yield* missing;
  if (isInvoiceCancellation(source.intent)) return undefined;
  const session = yield* findSession(client, { intentId });
  if (session) {
    const match = yield* sessionEvidence(session);
    return { ...match, intent: source.intent };
  }
  const page = yield* read(intentId, "invoicePayments.list", () =>
    client.invoicePayments.list(
      { payment: { type: "payment_intent", payment_intent: intentId }, limit: 100 },
      options,
    ),
  );
  if (!validPage(page) || page.has_more) return yield* invalidResponse(intentId, "InvoicePayments");
  let defaults = 0;
  for (const row of page.data) {
    if (
      row?.object !== "invoice_payment" ||
      !validId(row.id) ||
      !validId(id(row.invoice)) ||
      row.currency !== source.intent.currency ||
      row.payment?.type !== "payment_intent" ||
      referenceId(row.payment.payment_intent) !== intentId ||
      typeof row.is_default !== "boolean"
    )
      return yield* invalidResponse(intentId, "InvoicePayment");
    if (row.is_default) defaults++;
  }
  if (defaults !== 1) return yield* missing;
  return undefined;
});

const findSession = Effect.fnUntraced(function* (
  client: Stripe,
  reference: { purchaseId: string; customer: string } | { intentId: string },
) {
  const key = "intentId" in reference ? reference.intentId : reference.purchaseId;
  const page = yield* read(key, "checkout.sessions.list", () =>
    client.checkout.sessions.list(
      {
        ...("intentId" in reference
          ? { payment_intent: reference.intentId }
          : { customer: reference.customer }),
        limit: 100,
        expand: ["data.line_items"],
      },
      options,
    ),
  );
  if (!validPage(page)) return yield* invalidResponse(key, "Checkout Sessions");
  const matches =
    "intentId" in reference
      ? page.data
      : page.data.filter((row) => row?.client_reference_id === reference.purchaseId);
  const session = yield* uniqueMatch(
    matches,
    page.has_more,
    "Checkout Sessions",
    "intentId" in reference ? reference : { purchaseId: reference.purchaseId },
  );
  if (!session) return undefined;
  if (
    !isSession(session) ||
    !validId(session.id) ||
    session.mode !== "payment" ||
    ("intentId" in reference && referenceId(session.payment_intent) !== reference.intentId)
  )
    return yield* invalidResponse(key, "Checkout Session");
  return session;
});

const findIntent = Effect.fnUntraced(function* (client: Stripe, payment: StripePayment) {
  const { purchaseId } = payment.terms;
  const page = yield* read(purchaseId, "paymentIntents.list", () =>
    client.paymentIntents.list({ customer: payment.customerRef, limit: 100 }, options),
  );
  if (!validPage(page)) return yield* invalidResponse(purchaseId, "PaymentIntents");
  const matches = page.data.filter((row) => row?.metadata?.synza_purchase_id === purchaseId);
  const intent = yield* uniqueMatch(matches, page.has_more, "PaymentIntents", { purchaseId });
  if (!intent) return yield* new PaymentNotLocated({ purchaseId });
  return intent;
});

function uniqueMatch<A>(
  matches: readonly A[],
  incomplete: boolean,
  resources: PaymentMatchUnresolved["resources"],
  reference: PaymentMatchUnresolved["reference"],
) {
  if (incomplete || matches.length > 1)
    return Effect.fail(
      new PaymentMatchUnresolved({
        resources,
        reference,
        reason: { _tag: incomplete ? "IncompleteResults" : "MultipleMatches" },
      }),
    );
  return Effect.succeed(matches.at(0));
}

class PaymentNotLocated extends Data.TaggedError("PaymentNotLocated")<{ purchaseId: string }> {}

class PaymentMatchUnresolved extends Data.TaggedError("PaymentMatchUnresolved")<{
  resources: "Checkout Sessions" | "PaymentIntents";
  reference: { purchaseId: string } | { intentId: string };
  reason: { _tag: "IncompleteResults" | "MultipleMatches" };
}> {}
