export const contractVersion = "0.2.0-amended" as const;
export const generatedContractFiles = [
  "events.json",
  "examples.json",
  "openapi.json",
  "schemas.json"
] as const;

export * from "./client-boundary.js";
