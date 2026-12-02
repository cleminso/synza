import { assert, describe, it } from "@effect/vitest";

import { clearCustomerAction, readCustomerAction } from "#customer/customerAction.model.ts";

describe("native Customer action", () => {
  it.each(["cancelSchedule", "expireCheckout"] as const)(
    "reads compact %s evidence and rejects partial identity",
    (kind) => {
      const row = {
        ...clearCustomerAction,
        pendingActionKind: kind,
        pendingRequestId: crypto.randomUUID(),
        pendingTargetId: "original_target",
        pendingAccountId: "acct_original",
        pendingLivemode: false,
      };
      assert.deepStrictEqual(readCustomerAction(row), {
        kind,
        requestId: row.pendingRequestId,
        targetId: "original_target",
        accountId: "acct_original",
        livemode: false,
        senderFinishedAt: null,
      });
      assert.isUndefined(readCustomerAction({ ...clearCustomerAction }));
      for (const field of [
        "pendingRequestId",
        "pendingTargetId",
        "pendingAccountId",
        "pendingLivemode",
      ] as const)
        assert.throws(() => readCustomerAction({ ...row, [field]: null }));
      assert.throws(() => readCustomerAction({ ...row, pendingRequestId: "not-a-uuid" }));
      assert.throws(() => readCustomerAction({ ...row, pendingFirstAttemptAt: new Date(0) }));
    },
  );
});
