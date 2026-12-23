/* Bind Cancel and Resume to the trusted and identified Customer operations. */
import { commands } from "#api/commands.ts";
import { defineEndpoint } from "#api/http.ts";
import { defineOperation } from "#api/operation.ts";
import type { BillingContext } from "#setup/context.ts";

import { readEndCommand, readEndRequest } from "./contracts.ts";
import { changeEnd } from "./end.ts";

// @lat: [[subscription#Cancel and move to Free]]
export const cancel = Object.assign(
  defineOperation(readEndCommand)((ctx: BillingContext, input) => changeEnd(ctx, input, "cancel")),
  defineEndpoint({
    command: commands.cancel,
    input: readEndRequest,
    execute: (ctx, input, { caller }) => changeEnd(ctx, input, "cancel", caller.customer.id),
  }),
);

// @lat: [[subscription#Resume]]
export const resume = Object.assign(
  defineOperation(readEndCommand)((ctx: BillingContext, input) => changeEnd(ctx, input, "resume")),
  defineEndpoint({
    command: commands.resume,
    input: readEndRequest,
    execute: (ctx, input, { caller }) => changeEnd(ctx, input, "resume", caller.customer.id),
  }),
);
