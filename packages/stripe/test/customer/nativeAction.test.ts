import { assert, describe, it } from "@effect/vitest";

import { clearCustomerAction, readCustomerAction } from "#customer/customer.storage.ts";

describe("native Customer action", () => {
  it.each(["createCustomer", "syncCustomer", "deleteCustomer", "customerDeleted"] as const)(
    "derives %s identity from the association, not a duplicated target",
    (phase) => {
      const row = {
        ...clearCustomerAction,
        stripeCustomerId: phase === "createCustomer" ? null : "cus_original",
        pendingRequestId: crypto.randomUUID(),
        pendingPhase: phase,
        pendingSenderStopped: true,
        pendingAccountId: "acct_original",
        pendingLivemode: false,
      };
      assert.deepStrictEqual(readCustomerAction(row), {
        requestId: row.pendingRequestId,
        phase,
        senderStopped: true,
        accountId: "acct_original",
        livemode: false,
        targetId: row.stripeCustomerId,
      });
      assert.throws(() => readCustomerAction({ ...row, pendingTargetId: "cus_duplicated" }));
      assert.throws(() => readCustomerAction({ ...row, pendingSenderStopped: null }));
      if (phase !== "createCustomer")
        assert.throws(() => readCustomerAction({ ...row, stripeCustomerId: null }));
      if (phase === "customerDeleted")
        assert.throws(() => readCustomerAction({ ...row, pendingSenderStopped: false }));
    },
  );
  it.each(["cancelSchedule", "expireCheckout"] as const)(
    "reads compact %s evidence and rejects partial identity",
    (phase) => {
      const row = {
        ...clearCustomerAction,
        stripeCustomerId: "cus_original",
        pendingPhase: phase,
        pendingRequestId: crypto.randomUUID(),
        pendingSenderStopped: false,
        pendingTargetId: "original_target",
        pendingAccountId: "acct_original",
        pendingLivemode: false,
      };
      assert.deepStrictEqual(readCustomerAction(row), {
        phase,
        requestId: row.pendingRequestId,
        targetId: "original_target",
        accountId: "acct_original",
        livemode: false,
        senderStopped: false,
      });
      assert.isUndefined(readCustomerAction({ ...clearCustomerAction, stripeCustomerId: null }));
      for (const field of [
        "pendingRequestId",
        "pendingTargetId",
        "pendingAccountId",
        "pendingLivemode",
        "pendingSenderStopped",
      ] as const)
        assert.throws(() => readCustomerAction({ ...row, [field]: null }));
      assert.throws(() => readCustomerAction({ ...row, pendingRequestId: "not-a-uuid" }));
    },
  );
});
