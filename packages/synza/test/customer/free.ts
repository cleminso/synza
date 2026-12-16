import { feature, plan } from "synza/catalog";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
export const free = plan({
  id: "free",
  group: "base",
  default: true,
  includes: [credits({ limit: 10, reset: "day" })],
});
