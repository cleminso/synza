/* Define Purchase inputs, results and public payment failures. */
import { Data, Effect, Redacted, Schema } from "effect";

import type { PaymentAction } from "#setup/provider.ts";

const customerId = Schema.NonEmptyString;
const purchaseId = Schema.String.check(Schema.isUUID());
const key = Schema.Struct({ customerId, purchaseId });
const fields = {
  planId: Schema.optional(Schema.NonEmptyString),
  requestId: Schema.optional(Schema.NonEmptyString),
  quantity: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  purchaseId: Schema.optional(purchaseId),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
};
const command = Schema.Struct({
  ...fields,
  customerId,
  interaction: Schema.optional(Schema.Literals(["interactive", "hosted", "unattended"])),
});
const request = Schema.Struct({
  ...fields,
  customerId: Schema.optionalKey(customerId),
  interaction: Schema.optional(Schema.Literals(["interactive", "hosted"])),
});

type Selection<Id> =
  | { readonly planId: Id; readonly purchaseId?: never }
  | {
      readonly purchaseId: string;
      readonly planId?: never;
      readonly quantity?: never;
      readonly requestId?: never;
    };
export type PurchaseKey = typeof key.Type;
export type PurchaseRequest = typeof request.Type;
export type PurchaseInput<Id extends string = string> = Omit<
  typeof command.Type,
  "planId" | "purchaseId"
> &
  Selection<Id>;
export type BrowserPurchase<Id extends string> = Omit<
  PurchaseRequest,
  "customerId" | "planId" | "purchaseId"
> &
  Selection<Id>;

// @lat: [[purchase#Purchase results]]
export type PurchaseResult<Action = PaymentAction> = { readonly purchaseId: string } & (
  | { readonly status: "accepted"; readonly paymentUrl: null }
  | { readonly status: "pending"; readonly paymentUrl: null }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: string;
      readonly requiredAction?: never;
    }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: null;
      readonly requiredAction: Action;
    }
);

export class PaymentRequired extends Data.TaggedError("PaymentRequired")<{ purchaseId?: string }> {}
export class InvalidPurchaseInput extends Data.TaggedError("InvalidPurchaseInput")<{
  field: "input" | "selection" | "planId" | "quantity" | "destinations";
  cause?: Redacted.Redacted<unknown>;
}> {}

export const readKey = decoder(key);
const decodeCommand = decoder(command);
const decodeRequest = decoder(request);
export const readCommand = (raw: unknown) => Effect.flatMap(decodeCommand(raw), validateSelection);
export const readRequest = (raw: unknown) => Effect.flatMap(decodeRequest(raw), validateSelection);

// @lat: [[purchase#Buy a Plan]]
function validateSelection<A extends PurchaseRequest | typeof command.Type>(input: A) {
  const { planId, purchaseId, requestId, quantity } = input;
  if (
    (planId && !purchaseId) ||
    (purchaseId && !planId && requestId === undefined && quantity === undefined)
  )
    return Effect.succeed(input);
  return Effect.fail(new InvalidPurchaseInput({ field: "selection" }));
}

function decoder<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (raw: unknown) =>
    decode(raw).pipe(
      Effect.mapError(
        (cause) => new InvalidPurchaseInput({ field: "input", cause: Redacted.make(cause) }),
      ),
    );
}
