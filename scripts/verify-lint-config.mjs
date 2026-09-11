import assert from "node:assert/strict";
import { ESLint } from "eslint";

// Exercise the actual repository config. These diagnostics must be produced,
// not just registered, so plugin removal or a runtime crash fails pnpm lint.
const eslint = new ESLint();
const [result] = await eslint.lintText(`
import { useEffect } from "react";
import React from "react";
import ReactAgain from "react";
function Probe({ active }: { active: boolean }) {
  if (active) useEffect(() => {}, []);
  const unsafe: any = ReactAgain;
  return <main>{[<img src="/synthetic.png" />]}{unsafe && React.version}</main>;
}
export default { Probe };
`, { filePath: "apps/web/app/bm005-lint-probe.tsx" });
assert.ok(result);
assert.equal(result.fatalErrorCount, 0);
const rules = new Set(result.messages.map((message) => message.ruleId));
for (const rule of [
  "@next/next/no-img-element", "react/jsx-key", "react-hooks/rules-of-hooks",
  "jsx-a11y/alt-text", "import/no-anonymous-default-export", "@typescript-eslint/no-explicit-any"
]) assert.ok(rules.has(rule), `Intended lint rule did not execute: ${rule}`);
console.log("PASS intended Next/React/hooks/import/accessibility/TypeScript lint diagnostics.");
