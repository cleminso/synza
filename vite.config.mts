import { fileURLToPath } from "node:url";

import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    alias: {
      "#test/synza/createSynza.ts": fileURLToPath(
        new URL("./packages/synza/src/setup/createSynza.ts", import.meta.url),
      ),
      "#test/synza/synza.binding.ts": fileURLToPath(
        new URL("./packages/synza/src/setup/synza.binding.ts", import.meta.url),
      ),
      "#test/synza/synza.runtime.ts": fileURLToPath(
        new URL("./packages/synza/src/setup/synza.runtime.ts", import.meta.url),
      ),
    },
  },
  fmt: {
    ignorePatterns: ["**/*.md", "pnpm-lock.yaml"],
    printWidth: 100,
    semi: true,
    singleQuote: false,
    sortImports: {
      customGroups: [
        {
          groupName: "workspace",
          elementNamePattern: ["synza", "synza/**", "@synza/**"],
        },
      ],
      groups: [
        "builtin",
        "external",
        "workspace",
        ["internal", "subpath"],
        ["parent", "sibling", "index"],
        "unknown",
      ],
      newlinesBetween: true,
      sortSideEffects: false,
    },
  },
  lint: {
    options: { typeAware: true },
    rules: {
      "typescript/await-thenable": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
    },
  },
});
