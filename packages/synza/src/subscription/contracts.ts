/* Define Subscription command inputs, results and shared failures. */
import { Data, Effect, Schema } from "effect";
import type { Cause, Redacted } from "effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import type { SubscriptionOccurrence } from "#api/notifications.ts";
import type { RecurringPrice } from "#catalog/offers.ts";
import { BillingCycle } from "#catalog/prices.ts";
import type { SynzaCustomer, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";
import type { PaymentAction } from "#setup/provider.ts";

import type { Change, PricedSubscription, VersionedSubscription } from "./terms.ts";

export const Eligibility = Schema.Literals(["eligible", "ineligible"]);
export type Eligibility = typeof Eligibility.Type;

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
const fields = {
  planId: Schema.NonEmptyString,
  interval: Schema.optional(BillingCycle.fields.interval),
  intervalCount: Schema.optional(BillingCycle.fields.intervalCount),
  forceCheckout: Schema.optional(Schema.Boolean),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
};
const request = Schema.Struct({ ...fields, customerId: Schema.optionalKey(Schema.NonEmptyString) });
const command = Schema.Struct({ ...fields, customerId: Schema.NonEmptyString });

// @lat: [[billingApi#Operation owners]]
const endRequest = Schema.Struct({
  planId: fields.planId,
  customerId: Schema.optionalKey(Schema.NonEmptyString),
});
const endCommand = Schema.Struct({ planId: fields.planId, customerId: Schema.NonEmptyString });
export type EndCommandRequest = typeof endRequest.Type;
export interface EndInput<Id extends string = string> {
  readonly customerId: string;
  readonly planId: Id;
}
export interface CancelResult {
  readonly status: "scheduled";
}
export interface ResumeResult {
  readonly status: "accepted";
}
export const readEndRequest = decoder(endRequest);
export const readEndCommand = decoder(endCommand);

export type SubscribeRequest = typeof request.Type;
export interface SubscribeInput<Id extends string = string> extends Omit<
  typeof command.Type,
  "planId"
> {
  readonly planId: Id;
}
export interface InteractionInvoice {
  readonly invoiceId: string;
  readonly status: string;
  readonly currency: string;
  readonly hostedUrl: string | null;
  readonly totalAmount: number;
}

// @lat: [[subscription#Subscription results]]
export type SubscribeResult<Action = PaymentAction> =
  | { readonly status: "accepted"; readonly paymentUrl: null }
  | { readonly status: "scheduled"; readonly paymentUrl: null }
  | {
      readonly status: "pending";
      readonly paymentUrl: null;
      readonly reason?: "customer_location" | "provider" | "unknown";
    }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: string;
      readonly invoice?: InteractionInvoice;
      readonly requiredAction?: never;
    }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: null;
      readonly requiredAction: Action;
    };

export class SubscriptionConflict extends Data.TaggedError("SubscriptionConflict")<{
  planId?: string;
  selectionId?: string;
  assignmentId?: string;
}> {}

export class SubscriptionUnknown extends Data.TaggedError("SubscriptionUnknown")<{
  readonly cause?: Redacted.Redacted<unknown>;
}> {
  constructor(fields: { readonly cause?: Redacted.Redacted<unknown> } = {}) {
    super(fields);
  }
}

export const readCommand = decoder(command);
export const readRequest = decoder(request);

class InvalidSubscriptionInput extends Data.TaggedError("InvalidSubscriptionInput")<{
  cause: Schema.SchemaError;
}> {}

function decoder<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (raw: unknown) =>
    decode(raw).pipe(Effect.mapError((cause) => new InvalidSubscriptionInput({ cause })));
}
export interface EndRequest {
  readonly action: "cancel" | "resume";
  readonly source: SynzaSubscription;
  readonly freeVersionId?: string | undefined;
  readonly scheduledChangeId?: string | undefined;
}
// @lat: [[webhook#Handler execution]]
/** A later failure cannot suppress notification of an accepted change. */
export interface RenewalResult<E> {
  readonly outcome: "scheduled" | "accepted" | "terminated" | "refused" | "unknown";
  readonly occurrences?: readonly SubscriptionOccurrence[] | undefined;
  readonly failure?: Cause.Cause<E> | undefined;
}

export type PaymentInteraction<A> =
  | { status: "payment_required" }
  | { status: "pending"; reason?: Extract<SubscribeResult, { status: "pending" }>["reason"] }
  | { status: "checkout"; url: string; destinations: CheckoutDestinations }
  | { status: "invoice"; url: string; invoice?: InteractionInvoice | undefined }
  | { status: "authentication"; action: A };

export type PaymentCompletion<A> = "accepted" | PaymentInteraction<A>;

// @lat: [[webhook#Handler execution]]
/** Report confirmed transitions before reading payment interaction. */
export type ReportChange = (occurrences: readonly SubscriptionOccurrence[]) => Effect.Effect<void>;

export type StartProvider<A, E> = (
  customer: SynzaCustomer,
  source: VersionedSubscription | undefined,
  price: RecurringPrice,
  pendingId: string | undefined,
  forceCheckout: boolean,
  destinations: CheckoutDestinations | undefined,
  reportChange: ReportChange,
) => Effect.Effect<PaymentCompletion<A>, E>;

export interface NewChange {
  readonly source: PricedSubscription;
  readonly target: RecurringPrice;
}

type Continuing = Change & { readonly continuing: true };

export type UpgradeProvider<A, E> = (
  selection: Continuing | (NewChange & { readonly continuing: false }),
  reportChange: ReportChange,
) => Effect.Effect<PaymentCompletion<A>, E>;

export type ChangeProvider<E> = (
  selection: { readonly previousId: string | undefined } & (
    | Continuing
    | (NewChange & { readonly continuing: false; readonly prior: PricedSubscription | undefined })
  ),
) => Effect.Effect<RenewalResult<E>, E>;

export type EndProvider<E> = (request: EndRequest) => Effect.Effect<RenewalResult<E>, E>;
