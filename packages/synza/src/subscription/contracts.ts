/* Define Subscription command inputs, results and shared failures. */
import { Data, Effect, Schema } from "effect";
import type { Redacted } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { CustomerAssociation, PaymentAction } from "#setup/provider.ts";

import type { RecurringTerms, SubscriptionTerms, SubscriptionWithVersion } from "./terms.ts";

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
const fields = {
  planId: Schema.NonEmptyString,
  interval: Schema.optional(Schema.Literals(["month", "year"])),
  intervalCount: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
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

export type SubscriptionPaymentState<A> =
  | { status: "active" | "closed" | "payment_required" }
  | { status: "pending"; reason?: Extract<SubscribeResult, { status: "pending" }>["reason"] }
  | { status: "checkout"; url: string; destinations: CheckoutDestinations }
  | { status: "invoice"; url: string; invoice?: InteractionInvoice | undefined }
  | { status: "authentication"; action: A };

export class SubscriptionConflict extends Data.TaggedError("SubscriptionConflict")<{
  planId?: string;
  selectionId?: string;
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

/** Active confirms the original Start, not the assignment's current eligibility. */
export interface StartResult<A> {
  readonly state: SubscriptionPaymentState<A>;
  readonly changed: string | undefined;
}
export interface StartRoute extends CustomerAssociation {
  readonly route: "direct" | "checkout";
}

/** The inner Effect runs only after the authority accepts this attempt. */
export interface StartProvider<A, E> {
  readonly route: (
    tx: JazzTransaction,
    customer: SynzaCustomer,
    forceCheckout: boolean,
  ) => Effect.Effect<StartRoute | { resolve: Effect.Effect<StartRoute, E> }, E>;
  readonly reserveStart: (
    tx: JazzTransaction,
    terms: SubscriptionTerms,
    route: StartRoute,
    destinations: CheckoutDestinations | undefined,
    obligations: readonly SubscriptionWithVersion[],
  ) => Effect.Effect<Effect.Effect<StartResult<A>, E>, E>;
  readonly inspectStart: (
    tx: JazzTransaction,
    terms: SubscriptionTerms,
  ) => Effect.Effect<Effect.Effect<StartResult<A>, E>, E>;
}
export interface PaidChange {
  readonly source: SubscriptionTerms;
  readonly target: RecurringTerms | SubscriptionTerms;
}
export interface ChangeRequest extends PaidChange {
  readonly cutoff: Date | null;
  readonly previous: SubscriptionTerms | { readonly selectionId: string } | undefined;
  readonly boundary: Date | null | undefined;
}
export interface EndRequest {
  readonly action: "cancel" | "resume";
  readonly customerId: string;
  readonly assignmentId: string;
  readonly freeVersionId?: string | undefined;
  readonly scheduledChangeId?: string | undefined;
}
// @lat: [[webhook#Handler execution]]
/** A later failure cannot suppress notification of an accepted change. */
export interface RenewalResult<E> {
  readonly outcome: "scheduled" | "accepted" | "terminated" | "refused" | "unknown";
  readonly changed?: string | undefined;
  readonly failure?: E | undefined;
}
export interface UpgradeResult<A, E> {
  readonly changed?: string | undefined;
  readonly payment: Effect.Effect<SubscriptionPaymentState<A>, E>;
}
export type UpgradeProvider<A, E> = (
  tx: JazzTransaction,
  request: PaidChange,
  current: SubscriptionWithVersion,
) => Effect.Effect<Effect.Effect<UpgradeResult<A, E>, E>, E>;
export type ChangeProvider<E> = (
  tx: JazzTransaction,
  request: ChangeRequest,
  current: SubscriptionWithVersion,
) => Effect.Effect<Effect.Effect<RenewalResult<E>, E>, E>;
export type EndProvider<E> = (
  tx: JazzTransaction,
  request: EndRequest,
  current: SubscriptionWithVersion,
) => Effect.Effect<Effect.Effect<RenewalResult<E>, E>, E>;
