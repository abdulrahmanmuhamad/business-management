export interface HealthProbeResult {
  readonly ok: boolean;
  readonly detail: string;
}

export interface IntegrationHealthProbe {
  readonly name: string;
  check(): Promise<HealthProbeResult>;
}

export class LocalNoopHealthProbe implements IntegrationHealthProbe {
  public readonly name = "local-noop";

  public async check(): Promise<HealthProbeResult> {
    return { ok: true, detail: "No external provider configured." };
  }
}

export * from "./private-object-storage.js";
export * from "./storage/local-private-object-storage.js";
export * from "./evidence/content-validation.js";
export * from "./notifications.js";
export * from "./sms.js";
export * from "./telnyx-sms.js";
export * from "./quickbooks-journal.js";
export * from "./quickbooks-client.js";
export * from "./quickbooks-send.js";
export * from "./register/index.js";
export * from "./customer-export-storage.js";
export * from "./tank-gauge/veeder-root.js";
export * from "./connector-secrets.js";
