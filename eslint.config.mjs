import tseslint from "typescript-eslint";
import nextVitals from "eslint-config-next/core-web-vitals";
import webPackage from "./apps/web/package.json" with { type: "json" };

export default tseslint.config(
  {
    ignores: [
      "**/.next/**",
      "**/.local/**",
      "**/dist/**",
      "**/node_modules/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "packages/contracts/src/generated/**"
    ]
  },
  {
    files: ["apps/web/**/*.{ts,tsx,js,jsx}", "packages/ui/**/*.{ts,tsx,js,jsx}"],
    extends: nextVitals,
    settings: { next: { rootDir: "apps/web/" }, react: { version: webPackage.dependencies.react } }
  },
  ...tseslint.configs.strict,
  {
    files: ["**/*.ts", "**/*.tsx", "**/*.mts"],
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-non-null-assertion": "error"
    }
  }
);
