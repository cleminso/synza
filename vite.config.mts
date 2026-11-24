import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
  },
  fmt: {
    ignorePatterns: ["**/*.md", "pnpm-lock.yaml"],
    printWidth: 100,
    semi: true,
    singleQuote: false,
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
