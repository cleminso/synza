/* Bind Stripe to the host's billing database without starting storage or calling the provider. */
import { Result, Schema, SchemaIssue } from "effect";
import Stripe from "stripe";

import type { PaymentProvider } from "synza/provider";

import { catalogProvider, validatePrice } from "#catalog/provider.ts";
import { customerProvider } from "#customer/provider.ts";
import { invoices } from "#invoice/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { authenticationSchema } from "#payment-method/authentication.ts";
import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import { paymentMethods } from "#payment-method/methods.ts";
import { purchaseProvider } from "#purchase/provider.ts";
import type { StripeContext } from "#setup/context.ts";
import { errorCode } from "#setup/error.ts";
import type { StripeFailure } from "#setup/error.ts";
import { subscriptionProvider } from "#subscription/provider.ts";
import { webhookRequest } from "#webhook/events.ts";

export type { StripeAuthenticationAction };
export { apiVersion } from "#setup/protocol.ts";

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
export function stripe(options: StripeOptions): PaymentProvider<StripeAuthenticationAction> {
  const decoded = decode(options);
  if (Result.isFailure(decoded)) {
    const field = SchemaIssue.makeFormatterStandardSchemaV1()(decoded.failure.issue).issues[0]
      ?.path?.[0];
    throw new Error(
      typeof field === "string"
        ? `Invalid Stripe configuration at stripe.${field}`
        : "Invalid Stripe configuration",
    );
  }
  const { client, account, livemode, webhookSecret } = decoded.success;
  const webhook = { account, livemode, secret: webhookSecret };
  return {
    actionSchema: authenticationSchema,
    app,
    permissions,
    errorCode,
    validatePrice,
    destination: `${account}:${livemode ? "live" : "test"}`,
    connect(db, tables, catalog, notifyAcceptedOnDefect) {
      if (!isStripeApp(tables)) throw new Error("Expected the Stripe billing app");
      const ctx: StripeContext = { db, tables, stripe: client, catalog };
      return {
        catalog: catalogProvider(tables, client),
        customer: customerProvider(ctx),
        invoices: invoices.bind(null, tables),
        paymentMethods: paymentMethods.bind(null, tables),
        purchase: purchaseProvider(ctx),
        subscription: subscriptionProvider(ctx, notifyAcceptedOnDefect),
        webhook: (request, notify) => webhookRequest(ctx, webhook, request, notify),
      };
    },
  } satisfies PaymentProvider<StripeAuthenticationAction, StripeFailure>;
}

// Synza validates all required handles and columns before connecting a host app.
function isStripeApp(tables: ReturnType<typeof stripe>["app"]): tables is typeof app {
  return "synza_stripe_customer" in tables;
}

const nonBlank = Schema.String.check(Schema.isPattern(/\S/));
const Options = Schema.Struct({
  client: Schema.instanceOf(Stripe),
  account: nonBlank,
  livemode: Schema.Boolean,
  webhookSecret: nonBlank,
});
export type StripeOptions = typeof Options.Type;
const decode = Schema.decodeUnknownResult(Options, { onExcessProperty: "error" });
