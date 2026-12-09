// Frontend lint (the SvelteKit app). The backend has its own config in the repo root, because it needs the Hono and
// Bun rules and this one needs the Svelte plugins.
import js from "@eslint/js";
import stylistic from "@stylistic/eslint-plugin";
import prettier from "eslint-plugin-prettier/recommended";
import svelte from "eslint-plugin-svelte";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", ".svelte-kit/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...svelte.configs.recommended,
  {
    languageOptions: { globals: { ...globals.browser } },
    plugins: { "@stylistic": stylistic },
    rules: {
      "id-length": "error",
      // A name that starts with an underscore marks a value that is on purpose not used (the backend config does the same).
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          args: "all",
          argsIgnorePattern: "^_",
          caughtErrors: "all",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      "@stylistic/padding-line-between-statements": [
        "error",
        { blankLine: "always", prev: "*", next: "block-like" },
        { blankLine: "always", prev: "block-like", next: "*" },
      ],
    },
  },
  {
    // A contract of shared/contracts/ holds types only, so every import of one is a type import.
    files: ["src/**/*.ts", "src/**/*.svelte"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            // A regex, because a group is a gitignore pattern, where a leading # starts a comment.
            { regex: "^#contracts/", allowTypeImports: true, message: "Import a contract with import type." },
          ],
        },
      ],
      // allowTypeImports also accepts an inline `import { type X }`. With verbatimModuleSyntax the build keeps a bare
      // `import "#contracts/x"` for it, and Vite cannot resolve that. So only a top-level type import is allowed.
      "no-restricted-syntax": [
        "error",
        {
          selector: "ImportDeclaration[source.value=/^#contracts\\//][importKind!='type']",
          message: "Import a contract with a top-level import type, not an inline type specifier.",
        },
        {
          selector: "ExportNamedDeclaration[source.value=/^#contracts\\//][exportKind!='type']",
          message: "Export from a contract with a top-level export type, not an inline type specifier.",
        },
        {
          selector: "ExportAllDeclaration[source.value=/^#contracts\\//][exportKind!='type']",
          message: "Export from a contract with a top-level export type.",
        },
      ],
    },
  },
  {
    files: ["**/*.svelte.ts"],
    languageOptions: { parserOptions: { parser: tseslint.parser } },
  },
  {
    files: ["**/*.ts"],
    // web/tsconfig.json leaves the service worker out, so it has no type information.
    ignores: ["src/service-worker.ts"],
    languageOptions: {
      // consistent-return needs type information. Without extraFileExtensions the lint run takes many minutes.
      parserOptions: { projectService: true, extraFileExtensions: [".svelte"], tsconfigRootDir: import.meta.dirname },
    },
  },
  {
    files: ["**/*.svelte"],
    languageOptions: {
      // Type information lets svelte/no-navigation-without-resolve accept values that the type system knows came from resolve().
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: [".svelte"],
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // shadcn: the app uses the components in #lib/components/ui, not plain HTML controls. Only those components may use them.
    files: ["src/**/*.svelte"],
    // Test helpers (*Harness.svelte) render plain markers on purpose.
    ignores: ["src/lib/components/ui/**", "src/**/*Harness.svelte"],
    rules: {
      "svelte/no-restricted-html-elements": [
        "error",
        {
          elements: ["button", "input", "select", "textarea", "dialog"],
          message:
            "Use the shadcn component from #lib/components/ui (Button, Input, Select, Textarea, Dialog). Add a missing one with `bun run shadcn-svelte add <name>`.",
        },
      ],
    },
  },
  // Size and complexity limits. Code over a limit fails the lint. The complexity limit of the source is lower than in the
  // root eslint.config.js. The tests keep 10, in the block for them below.
  {
    rules: {
      complexity: ["error", { max: 7, variant: "modified" }],
      "max-depth": ["error", 3],
      "max-params": ["error", 4],
      "max-lines-per-function": ["error", { max: 60, skipBlankLines: true, skipComments: true }],
    },
  },
  // Rules of issue #145.
  { rules: { eqeqeq: ["error", "always"] } },
  {
    files: ["**/*.ts", "**/*.svelte"],
    rules: {
      "@typescript-eslint/class-methods-use-this": [
        "error",
        { ignoreOverrideMethods: true, ignoreClassesThatImplementAnInterface: true },
      ],
    },
  },
  {
    files: ["**/*.ts", "**/*.svelte"],
    ignores: ["src/service-worker.ts"],
    rules: { "@typescript-eslint/consistent-return": "error" },
  },
  // A describe block is long by design.
  {
    files: ["**/test/**", "**/*.test.ts", "**/*Harness.svelte"],
    rules: { complexity: ["error", { max: 10, variant: "modified" }], "max-lines-per-function": "off" },
  },
  prettier,
  ...svelte.configs.prettier,
);
