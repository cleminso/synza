import { expect, it } from "vitest";

import { stripe } from "../../src/runtime/plugin.ts";

it("constructs the host plugin without acquiring provider or storage resources", () => {
  let requests = 0;
  const plugin = stripe({
    apiKey: "sk_test_unused",
    signingSecret: "whsec_unused",
    stripeConfig: {
      httpClient: {
        getClientName: () => "forbidden-provider",
        makeRequest: () => {
          requests++;
          return Promise.reject(new Error("Provider work is forbidden."));
        },
      },
    },
  });
  expect(plugin.id).toBe("stripe");
  expect(plugin.payment).toBeDefined();
  expect(requests).toBe(0);
});
