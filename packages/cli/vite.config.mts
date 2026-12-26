import { defineConfig } from "vite-plus";

import { requirements } from "./dependencies.ts";

export default defineConfig({
  pack: {
    entry: ["src/index.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
    define: { SYNZA_REQUIREMENTS: JSON.stringify(requirements) },
  },
});
