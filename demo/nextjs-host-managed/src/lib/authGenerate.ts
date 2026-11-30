import { betterAuth } from "better-auth";
import { jazzAdapter } from "jazz-tools/better-auth-adapter";

import { authOptions } from "./authOptions.ts";

export const auth = betterAuth({
  ...authOptions,
  baseURL: "http://localhost:3000",
  secret: "schema-generation-only-not-a-runtime-secret",
  database: jazzAdapter({
    schema: {},
    db: async () => {
      throw new Error("Schema generation cannot open the application database.");
    },
  }),
});
