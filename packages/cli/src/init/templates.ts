/* Generate server-only credentials, a free catalog and a typed browser client. */
export type Storage = "host" | "sqlite" | "remote";

const stores = {
  host: `{
    type: "host",
    load: () => {
      // Import your backend and generated app here. Return { jazz, app }.
      throw new Error("Connect the host Jazz backend and generated app");
    },
  }`,
  sqlite: `{ type: "sqlite", path: "./data/billing" }`,
  remote: `{
    type: "remote",
    url: required("JAZZ_URL"),
    appId: required("JAZZ_APP_ID"),
    secret: required("JAZZ_SECRET"),
  }`,
};

export function server(storage: Storage) {
  return `import { stripe } from "@synza/stripe";
import Stripe from "stripe";
import { createSynza } from "synza";
import { plans } from "./catalog";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Set " + name);
  return value;
}

export const billing = createSynza({
  basePath: "/api/synza",
  plans,
  provider: stripe({
    client: new Stripe(required("STRIPE_SECRET_KEY")),
    account: required("STRIPE_ACCOUNT_ID"),
    webhookSecret: required("STRIPE_WEBHOOK_SECRET"),
    livemode: false,
  }),
  storage: ${stores[storage]},
});
`;
}

export function client(manual: boolean) {
  return `import { createSynzaClient } from "synza/client";
${manual ? "" : 'import type { billing } from "./billing";\n'}
export const billingClient = createSynzaClient${manual ? "" : "<typeof billing>"}({ baseURL: "/api/synza" });
`;
}

export const catalog = `import { plan } from "synza/catalog";

export const plans = [plan({ id: "free", group: "base", default: true })] as const;
`;

export function credentials(storage: Storage) {
  return `STRIPE_SECRET_KEY=
STRIPE_ACCOUNT_ID=
STRIPE_WEBHOOK_SECRET=
${storage === "remote" ? "JAZZ_URL=\nJAZZ_APP_ID=\nJAZZ_SECRET=\n" : ""}`;
}

// @lat: [[cli#Host-managed generation]]
export const hostSteps = `Preserve the current Jazz snapshot. In your schema, import { tables, permissions } from "@synza/stripe/schema".
Spread tables into defineSchema and permissions into definePermissions. Keep names distinct and deny direct billing access.
Review whole-app migrations, resolve placeholders and run jazz-tools generate.
In storage.load, import the backend and complete generated app and return { jazz, app }.`;
