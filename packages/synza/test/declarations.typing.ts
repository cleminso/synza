import type { Effect } from "effect";

import { createSynza, feature, plan, type SynzaConfig } from "synza";
import type { check, report } from "synza";
import { createSynzaClient } from "synza/client";
import { createSynza as createEffectSynza, type PurchaseInput } from "synza/effect";
import type { subscribe } from "synza/subscription";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

const messages = feature({ id: "messages", kind: "metered", unit: "message" });
const search = feature({ id: "search", kind: "boolean" });
const pro = plan({
  id: "pro",
  includes: [messages({ limit: 100, reset: "month" }), search()],
});
const free = plan({ id: "free", includes: [search()] });
const config = { plans: [pro, free], plugins: [] } satisfies SynzaConfig;
const promiseBilling = createSynza({ ...config, storage: { type: "memory" } });
const effectBilling = createEffectSynza({ ...config, storage: { type: "memory" } });
type Billing = Awaited<typeof promiseBilling>;
type EffectBilling = Effect.Success<typeof effectBilling>;
const client = createSynzaClient<typeof billing>();
const effectClient = createSynzaClient<EffectBilling>();
const untypedClient = createSynzaClient();
const dynamicBilling = createSynza({
  ...(config as SynzaConfig),
  storage: { type: "memory" },
});
const emptyBilling = createSynza({ plans: [], plugins: [], storage: { type: "memory" } });
const noFeaturesBilling = createSynza({
  plans: [plan({ id: "empty", includes: [] })],
  plugins: [],
  storage: { type: "memory" },
});

declare const billing: Billing;
declare const effects: EffectBilling;

// Exercise calls as well as extracted parameter types. Never execute this function.
export function rejectUnknownIds() {
  void billing.subscribe({
    customerId: "customer",
    planId: "pro",
    successUrl: "/ok",
    cancelUrl: "/cancel",
  });
  void billing.check({ customerId: "customer", featureId: "search" });
  void billing.report({ customerId: "customer", featureId: "messages", attemptId: "attempt" });
  void billing.listCustomers({ planIds: ["free", "pro"] });
  void client.subscribe({ planId: "free", successUrl: "/ok", cancelUrl: "/cancel" });
  void billing.subscribe({
    customerId: "customer",
    // @ts-expect-error Configured Plans do not include this ID.
    planId: "historical",
    successUrl: "/ok",
    cancelUrl: "/cancel",
  });
  // @ts-expect-error Configured Features do not include this ID.
  void billing.check({ customerId: "customer", featureId: "historical" });
  // @ts-expect-error Effect calls preserve the same Feature constraint.
  void effects.report({ customerId: "customer", featureId: "historical", attemptId: "attempt" });
  // @ts-expect-error Configured filters use declared Plan IDs.
  void billing.listCustomers({ planIds: ["historical"] });
  // @ts-expect-error Browser calls preserve the server's Plan constraint.
  void client.subscribe({ planId: "historical", successUrl: "/ok", cancelUrl: "/cancel" });
}

// Compiler-only assertions. This file is not executed.
export type DeclarationTyping = [
  Assert<Equal<Parameters<Billing["subscribe"]>[0]["planId"], "pro" | "free">>,
  Assert<Equal<Parameters<EffectBilling["subscribe"]>[0]["planId"], "pro" | "free">>,
  Assert<Equal<Parameters<Billing["check"]>[0]["featureId"], "messages" | "search">>,
  Assert<Equal<Parameters<Billing["report"]>[0]["featureId"], "messages" | "search">>,
  Assert<Equal<Parameters<EffectBilling["check"]>[0]["featureId"], "messages" | "search">>,
  Assert<Equal<Parameters<EffectBilling["report"]>[0]["featureId"], "messages" | "search">>,
  Assert<
    Equal<
      NonNullable<Parameters<Billing["listCustomers"]>[0]>["planIds"],
      readonly ("pro" | "free")[] | undefined
    >
  >,
  Assert<Equal<Parameters<typeof client.subscribe>[0]["planId"], "pro" | "free">>,
  Assert<Equal<Parameters<typeof effectClient.subscribe>[0]["planId"], "pro" | "free">>,
  Assert<Equal<Parameters<typeof untypedClient.subscribe>[0]["planId"], string>>,
  Assert<Equal<Parameters<Awaited<typeof dynamicBilling>["subscribe"]>[0]["planId"], string>>,
  Assert<Equal<Parameters<Awaited<typeof dynamicBilling>["check"]>[0]["featureId"], string>>,
  Assert<Equal<Parameters<Awaited<typeof emptyBilling>["subscribe"]>[0]["planId"], string>>,
  Assert<Equal<Parameters<Awaited<typeof emptyBilling>["report"]>[0]["featureId"], string>>,
  Assert<Equal<Parameters<Awaited<typeof noFeaturesBilling>["check"]>[0]["featureId"], string>>,
  Assert<Equal<PurchaseInput["planId"], string>>,
  Assert<Equal<Parameters<typeof subscribe>[1]["planId"], string>>,
  Assert<Equal<Parameters<typeof check>[2]["featureId"], string>>,
  Assert<Equal<Parameters<typeof report>[2]["featureId"], string>>,
];
