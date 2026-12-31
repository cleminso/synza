// Configure tests, formatting and linting for the workspace.
import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    maxWorkers: process.env.CI ? undefined : 2,
  },
  fmt: {
    ignorePatterns: ["**/*.md", "pnpm-lock.yaml"],
    printWidth: 100,
    semi: true,
    singleQuote: false,
    sortImports: {
      customGroups: [
        { groupName: "workspace", elementNamePattern: ["synza", "synza/**", "@synza/**"] },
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
    plugins: ["unicorn", "typescript", "oxc", "import"],
    options: { typeAware: true },
    overrides: [
      {
        files: ["packages/**/*.{ts,mts}"],
        rules: {
          // dispatch-unions-exhaustively: a default branch cannot replace explicit cases.
          "typescript/switch-exhaustiveness-check": [
            "error",
            { considerDefaultExhaustiveForUnions: false },
          ],
          // read-time-and-randomness-through-effect: check direct property access only.
          "no-restricted-properties": [
            "error",
            { object: "Date", property: "now", message: "Use Clock.currentTimeMillis." },
            { object: "Math", property: "random", message: "Use Random.next." },
            { object: "crypto", property: "randomUUID", message: "Use SecureRandom." },
            { object: "crypto", property: "getRandomValues", message: "Use SecureRandom." },
            { object: "crypto", property: "randomBytes", message: "Use SecureRandom." },
          ],
        },
      },
      {
        files: ["**/jazz.generated.ts"],
        rules: { "import/consistent-type-specifier-style": "off" },
      },
    ],
    rules: {
      "import/consistent-type-specifier-style": ["error", "prefer-top-level"],
      "typescript/await-thenable": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
    },
  },
});
