import { appendFileSync } from "node:fs";

// Emit only fixed step IDs/outcomes, never inputs, outputs or environment values.
if (!process.env.GITHUB_STEP_SUMMARY) throw new Error("GITHUB_STEP_SUMMARY is required.");
const steps = JSON.parse(process.env.BM_CI_STEPS_JSON ?? "{}");
const rows = Object.entries(steps).map(([id, step]) => {
  if (!/^[a-zA-Z0-9_-]+$/u.test(id)) throw new Error("Unexpected step ID.");
  const outcome = ["success", "failure", "cancelled", "skipped"].includes(step.outcome) ? step.outcome : "unknown";
  return `| ${id} | ${outcome} |`;
});
appendFileSync(process.env.GITHUB_STEP_SUMMARY, ["## BM validation step outcomes", "", "| Step | Outcome |", "|---|---|", ...rows, ""].join("\n"));
