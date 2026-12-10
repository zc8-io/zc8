import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import { globalIgnores } from "eslint/config";

export default tseslint.config(
  globalIgnores(["dist", "src/routeTree.gen.ts"]),
  {
    files: ["**/*.{ts,tsx}"],
    extends: [js.configs.recommended, tseslint.configs.recommended, reactHooks.configs.flat.recommended, reactRefresh.configs.vite],
    languageOptions: {
      ecmaVersion: 2022,
    },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    // TanStack Router's file-route convention is exactly one non-component
    // export per file (`export const Route = createFileRoute(...)`) plus an
    // unexported local component function -- inherent to the pattern, not a
    // mistake, and `allowExportNames` only covers the export side of this
    // rule's check, not the unexported-local-component side. Same carve-out
    // Next.js's page.tsx convention historically needed. Left enabled
    // everywhere else (src/components, src/features) where it still guards
    // against genuinely breaking Fast Refresh.
    files: ["src/routes/**"],
    rules: {
      "react-refresh/only-export-components": "off",
    },
  },
  {
    // shadcn's generated primitives commonly export a cva variants function
    // alongside the component (buttonVariants next to Button, etc.) - by
    // design, copy-pasted library code, not something to refactor apart.
    files: ["src/components/ui/**"],
    rules: {
      "react-refresh/only-export-components": "off",
    },
  }
);
