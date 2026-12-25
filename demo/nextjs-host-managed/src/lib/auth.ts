import { betterAuth } from "better-auth";
import { jazzAdapter } from "jazz-tools/better-auth-adapter";

import { authOptions } from "./authOptions.ts";
import { app } from "./jazz.generated.ts";
import { authClient } from "./jazz.server.ts";

const secret = process.env.BETTER_AUTH_SECRET;
if (!secret) throw new Error("Set BETTER_AUTH_SECRET before starting the demo.");

export const auth = betterAuth({
  ...authOptions,
  secret,
  database: jazzAdapter({ db: async () => (await authClient()).db, schema: app }),
});
