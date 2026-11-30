import { betterAuth } from "better-auth";
import { jazzAdapter } from "jazz-tools/better-auth-adapter";
import { app } from "./jazz.generated.ts";
import { jazz } from "./jazz.server.ts";
import { authOptions } from "./authOptions.ts";

const secret = process.env.BETTER_AUTH_SECRET;
if (!secret) throw new Error("Set BETTER_AUTH_SECRET before starting the demo.");

export const auth = betterAuth({
  ...authOptions,
  secret,
  database: jazzAdapter({ db: async () => (await jazz()).db, schema: app }),
});
