/* Select bounded facts from a signed Stripe observation for database inspection. */
import { Predicate, Schema } from "effect";

// @lat: [[webhookProcessing#Operator diagnostics]]
export function diagnosticPayload(input: unknown) {
  const payload: Record<string, string | number | boolean | null> = {};
  if (!Predicate.isObject(input)) return payload;

  function choice(key: string, value: unknown, allowed: readonly string[]) {
    if (typeof value === "string" && allowed.includes(value)) payload[key] = value;
  }
  function amount(key: string, value: unknown) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      payload[key] = value;
  }

  switch (input.object) {
    case "payment_intent": {
      choice("status", input.status, [
        "succeeded",
        "canceled",
        "processing",
        "requires_action",
        "requires_capture",
        "requires_confirmation",
        "requires_payment_method",
      ]);
      amount("amount", input.amount);
      amount("amount_received", input.amount_received);
      choice("currency", input.currency, ["usd", "eur"]);
      const reference = Predicate.isObject(input.metadata)
        ? input.metadata.synza_purchase_id
        : undefined;
      if (isPurchaseId(reference)) payload.purchaseId = reference;
      break;
    }
    case "checkout.session": {
      choice("mode", input.mode, ["payment", "subscription"]);
      choice("status", input.status, ["open", "complete", "expired"]);
      choice("payment_status", input.payment_status, ["paid", "unpaid", "no_payment_required"]);
      amount("amount_total", input.amount_total);
      const intent = referenceId(input.payment_intent);
      if (intent && /^pi_[A-Za-z0-9]{1,64}$/.test(intent)) payload.payment_intent = intent;
      break;
    }
    case "invoice":
      choice("status", input.status, ["draft", "open", "paid", "uncollectible", "void"]);
      amount("amount_paid", input.amount_paid);
      amount("amount_remaining", input.amount_remaining);
      choice("currency", input.currency, ["usd", "eur"]);
      break;
    case "payment_method": {
      choice("type", input.type, ["card", "link", "sepa_debit", "us_bank_account"]);
      const customer = referenceId(input.customer);
      if (input.customer === null) payload.associated = false;
      else if (customer && /^cus_[A-Za-z0-9]{1,64}$/.test(customer)) payload.associated = true;
      break;
    }
    case "customer": {
      if (!Predicate.isObject(input.invoice_settings)) break;
      const preference = input.invoice_settings.default_payment_method;
      const method = referenceId(preference);
      if (preference === null) payload.default_payment_method = null;
      else if (method && /^pm_[A-Za-z0-9]{1,64}$/.test(method))
        payload.default_payment_method = method;
      break;
    }
  }
  return payload;
}

const isPurchaseId = Schema.is(Schema.String.check(Schema.isUUID()));

function referenceId(value: unknown) {
  const id = Predicate.isObject(value) ? value.id : value;
  return typeof id === "string" ? id : undefined;
}
