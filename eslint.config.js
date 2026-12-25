import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Clean Architecture: dependencies point inward. The lint fails when the domain imports an outer layer or a
// framework, when a use case imports an adapter or the web layer, or when an adapter imports the web layer.
const frameworks = ["fastify", "pg", "pg/*", "jose", "uuid", "pino", "@nats-io/*", "@opentelemetry/api"];
const outer = (layers) => layers.flatMap((layer) => [`**/${layer}/**`, `../${layer}`, `../../${layer}`]);

export default defineConfig(
  { ignores: ["dist/", "coverage/", "reports/", "node_modules/", "helm/"] },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  {
    files: ["**/*.js"],
    extends: [js.configs.recommended],
  },
  {
    // Plain Node.js with no type check before a run: without this block ESLint would read the scripts and apply no rule.
    files: ["scripts/**/*.mjs"],
    extends: [js.configs.recommended],
    languageOptions: { globals: { console: "readonly", fetch: "readonly", TextEncoder: "readonly" } },
  },
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: frameworks.map((name) => ({ name, message: "The domain stays pure: no framework, no driver." })),
          patterns: [
            { group: [...outer(["usecases", "adapters", "web"]), "**/config.js", "**/main.js"], message: "The domain imports no outer layer." },
            { group: ["@nats-io/*", "pg/*"], message: "The domain stays pure: no framework, no driver." },
          ],
        },
      ],
    },
  },
  {
    files: ["src/usecases/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: frameworks.filter((name) => name !== "uuid").map((name) => ({ name, message: "Use cases depend on ports, not on frameworks." })),
          patterns: [{ group: [...outer(["adapters", "web"]), "**/config.js", "**/main.js"], message: "Use cases import the domain and their ports only." }],
        },
      ],
    },
  },
  {
    files: ["src/adapters/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["**/web/**", "../web", "../../web", "**/main.js"], message: "Adapters never import the web layer." }] }],
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      // Parsed JSON bodies are untyped on purpose in tests.
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
