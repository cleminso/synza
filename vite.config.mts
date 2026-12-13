import { defineConfig } from "vite-plus";
import type { AllowWarnDeny } from "vite-plus/lint";

import traitRules from "./oxlint/rules.json" with { type: "json" };

export default defineConfig({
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
    overrides: [
      {
        files: ["packages/synza/**/*.{ts,mts}", "packages/stripe/**/*.{ts,mts}"],
        rules: Object.fromEntries(
          traitRules.rules.map(({ rule, severity, options }) => [
            rule,
            [severity as AllowWarnDeny, ...options],
          ]),
        ),
      },
    ],
    rules: {
      "typescript/await-thenable": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
    },
  },
});
