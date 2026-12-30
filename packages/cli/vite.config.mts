import { defineConfig } from "vite-plus";

import { requirements } from "./dependencies.ts";

export default defineConfig({
  pack: {
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
    // Ship the CLI with the SDK without a dependency back to @synza/cli.
    deps: {
      alwaysBundle: ["synza/effect", "@effect/platform-node", "jiti/static"],
      neverBundle: [/^(effect|jazz-tools)(\/|$)/],
    },
    define: { SYNZA_REQUIREMENTS: JSON.stringify(requirements) },
  },
});
