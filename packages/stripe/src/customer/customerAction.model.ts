import { Schema } from "effect";

import {
  clearPendingAction,
  readPendingAction,
  type PendingAction,
  type PendingActionColumns,
} from "#internal/pendingAction.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";

export type CustomerActionKind =
  | "createCustomer"
  | "syncCustomer"
  | "expireCheckout"
  | "cancelSchedule"
  | "deleteCustomer";

export type CustomerActionColumns = PendingActionColumns & {
  pendingActionKind: CustomerActionKind | null;
  pendingAccountId: string | null;
  pendingLivemode: boolean | null;
  pendingTargetId: string | null;
  pendingResultId: string | null;
  pendingSyncEmail: string | null;
  pendingSyncName: string | null;
  pendingSyncMetadata: unknown;
  pendingRemovedMetadataKeys: readonly string[] | null;
};
type CustomerActionScope = {
  readonly accountId: string;
  readonly livemode: boolean;
};
export type CustomerCleanupAction = CustomerActionScope & {
  readonly requestId: string;
  readonly targetId: string;
  readonly senderFinishedAt: Date | null;
} & ({ readonly kind: "expireCheckout" } | { readonly kind: "cancelSchedule" });
export type RetainedCustomerAction = PendingAction &
  CustomerActionScope & {
    readonly targetId: string | null;
    readonly resultId: string | null;
    readonly email: string | null;
    readonly name: string | null;
    readonly metadata: Readonly<Record<string, string>> | null;
    readonly removedMetadataKeys: readonly string[];
  } & (
    | { readonly kind: "createCustomer" }
    | { readonly kind: "syncCustomer" }
    | { readonly kind: "deleteCustomer" }
  );
export type CustomerAction = CustomerCleanupAction | RetainedCustomerAction;

export const clearCustomerAction = {
  ...clearPendingAction,
  pendingActionKind: null,
  pendingAccountId: null,
  pendingLivemode: null,
  pendingTargetId: null,
  pendingResultId: null,
  pendingSyncEmail: null,
  pendingSyncName: null,
  pendingSyncMetadata: null,
  pendingRemovedMetadataKeys: null,
} as const;

const metadataSchema = Schema.Record(Schema.String, Schema.String);
const cleanupIdentitySchema = Schema.Struct({
  requestId: Schema.String.check(Schema.isUUID()),
  senderFinishedAt: Schema.NullOr(Schema.Date),
});
export function readCustomerAction(row: CustomerActionColumns): CustomerAction | undefined {
  if (row.pendingActionKind === "expireCheckout" || row.pendingActionKind === "cancelSchedule") {
    if (!row.pendingTargetId || !row.pendingAccountId || row.pendingLivemode === null)
      throw new Error("Customer cleanup identity is incomplete.");
    if (
      [
        row.pendingOutcome,
        row.pendingApiVersion,
        row.pendingRecipeVersion,
        row.pendingFirstAttemptAt,
        row.pendingResultId,
        row.pendingSyncEmail,
        row.pendingSyncName,
        row.pendingSyncMetadata,
        row.pendingRemovedMetadataKeys,
      ].some((value) => value !== null)
    )
      throw new Error("Customer cleanup has unrelated action evidence.");
    return {
      ...Schema.decodeUnknownSync(cleanupIdentitySchema)({
        requestId: row.pendingRequestId,
        senderFinishedAt: row.pendingSenderFinishedAt,
      }),
      kind: row.pendingActionKind,
      targetId: row.pendingTargetId,
      accountId: row.pendingAccountId,
      livemode: row.pendingLivemode,
    };
  }
  const base = readPendingAction(row);
  if (!base) {
    if (
      Object.keys(clearCustomerAction).some(
        (key) => row[key as keyof CustomerActionColumns] !== null,
      )
    )
      throw new Error("An empty Customer action has partial inputs.");
    return;
  }
  if (
    !row.pendingActionKind ||
    !row.pendingAccountId ||
    row.pendingLivemode === null ||
    base.apiVersion !== stripeApiVersion ||
    (row.pendingActionKind !== "createCustomer" && !row.pendingTargetId)
  )
    throw new Error("Customer action identity is incomplete.");
  const sync =
    row.pendingActionKind === "createCustomer" || row.pendingActionKind === "syncCustomer";
  const metadata = sync ? Schema.decodeUnknownSync(metadataSchema)(row.pendingSyncMetadata) : null;
  if (sync && row.pendingRemovedMetadataKeys === null)
    throw new Error("Customer metadata removal inputs are incomplete.");
  return {
    ...base,
    kind: row.pendingActionKind,
    accountId: row.pendingAccountId,
    livemode: row.pendingLivemode,
    targetId: row.pendingTargetId,
    resultId: row.pendingResultId,
    email: row.pendingSyncEmail,
    name: row.pendingSyncName,
    metadata,
    removedMetadataKeys: row.pendingRemovedMetadataKeys ?? [],
  };
}

export function customerSyncParameters(
  action: CustomerAction,
  customerId: string,
): {
  email?: string | undefined;
  name?: string | undefined;
  metadata: Record<string, string>;
} {
  if (action.kind !== "createCustomer" && action.kind !== "syncCustomer")
    throw new Error("This action does not synchronize a Customer.");
  return {
    ...(action.targetId || action.email !== null ? { email: action.email ?? "" } : {}),
    ...(action.targetId || action.name !== null ? { name: action.name ?? "" } : {}),
    metadata: {
      ...Object.fromEntries(action.removedMetadataKeys.map((key) => [key, ""])),
      ...action.metadata,
      synza_customer_id: customerId,
      synza_customer_request_id: action.requestId,
    },
  };
}
