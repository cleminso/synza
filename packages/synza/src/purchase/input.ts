/* Validate purchase commands and read requests. */
import { Data, Effect, Redacted, Schema, Struct } from "effect";

const customerId = Schema.NonEmptyString;
const purchaseFields = {
  planId: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
  quantity: Schema.Int.check(Schema.isGreaterThan(0)),
  purchaseId: Schema.String.check(Schema.isUUID()),
  successUrl: Schema.String,
  cancelUrl: Schema.String,
};
const key = Schema.Struct({ customerId, purchaseId: purchaseFields.purchaseId });
const command = Schema.Struct({
  customerId,
  ...Struct.map(purchaseFields, Schema.optional),
  interaction: Schema.optional(Schema.Literals(["interactive", "hosted", "unattended"])),
});
const request = Schema.Struct({
  customerId: Schema.optionalKey(customerId),
  ...Struct.map(purchaseFields, Schema.optionalKey),
  interaction: Schema.optionalKey(Schema.Literals(["interactive", "hosted"])),
});

export type PurchaseKey = typeof key.Type;
type Command = typeof command.Type;
export type PurchaseRequest = typeof request.Type;

// @lat: [[purchase#Buy a Plan]]
type NewPurchase<Id extends string> = { readonly planId: Id; readonly purchaseId?: never };
type ContinuePurchase = {
  readonly purchaseId: string;
  readonly planId?: never;
  readonly requestId?: never;
  readonly quantity?: never;
};
type PurchaseSelection<Id extends string> = NewPurchase<Id> | ContinuePurchase;

export type PurchaseInput<Id extends string = string> = Omit<Command, "planId" | "purchaseId"> &
  PurchaseSelection<Id>;
export type BrowserPurchase<Id extends string> = Omit<
  PurchaseRequest,
  "customerId" | "planId" | "purchaseId"
> &
  PurchaseSelection<Id>;

const decodeCommand = decoder(command);
const decodeRequest = decoder(request);
export const readCommand = (raw: unknown) => Effect.flatMap(decodeCommand(raw), select);
export const readRequest = (raw: unknown) => Effect.flatMap(decodeRequest(raw), select);
export const readKey = decoder(key);

// @lat: [[purchase#Handle uncertain payment]]
const select = Effect.fnUntraced(function* <A extends Command | PurchaseRequest>(input: A) {
  const { planId, purchaseId, ...checkout } = input;
  if (planId && !purchaseId) return { planId, ...checkout } as const;
  if (purchaseId && !planId && checkout.requestId === undefined && checkout.quantity === undefined)
    return { purchaseId, ...checkout } as const;
  return yield* new InvalidPurchaseInput({
    reason: { _tag: "PurchaseSelection", customerId: input.customerId },
  });
});

function decoder<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (input: unknown) =>
    decode(input).pipe(
      Effect.mapError(
        (cause) =>
          new InvalidPurchaseInput({ reason: { _tag: "InputShape", cause: Redacted.make(cause) } }),
      ),
    );
}

type InputFailure =
  | { readonly _tag: "InputShape"; readonly cause: Redacted.Redacted<Schema.SchemaError> }
  | { readonly _tag: "PurchaseSelection"; readonly customerId: string | undefined }
  | { readonly _tag: "OneTimePlan"; readonly planId: string }
  | { readonly _tag: "Quantity"; readonly planId: string }
  | { readonly _tag: "CheckoutDestinations"; readonly customerId: string };
export class InvalidPurchaseInput extends Data.TaggedError("InvalidPurchaseInput")<{
  reason: InputFailure;
}> {}
