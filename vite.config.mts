import { defineConfig } from "vite-plus";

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
    rules: {
      "typescript/await-thenable": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
    },
  },
});
