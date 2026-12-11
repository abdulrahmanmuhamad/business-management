/**
 * Register systems the app can connect to (owner, 6 Dec 2026). This list is the only place a register is described:
 * the settings page draws its form from it, the server checks what is saved against it, and the store computer is told
 * which collector to use. To support a new register:
 *   1. add an entry here (its fields, its setup steps, its collector and its file format);
 *   2. if it writes a new file format, add a reader in packages/integrations/src/register;
 *   3. if it needs a new way to collect files, add a collector to the connector (public/connector/bm-connector.mjs).
 * Client-safe: no secrets, no server imports.
 */

export type FieldKind = "text" | "number" | "password" | "select";
export interface FieldDef {
  readonly key: string;
  readonly label: string;
  readonly kind: FieldKind;
  readonly required: boolean;
  readonly help?: string;
  readonly placeholder?: string;
  readonly default?: string;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  readonly min?: number;
  readonly max?: number;
  readonly maxLength?: number;
}
export interface CollectorDef { readonly id: CollectorId; readonly label: string; readonly summary: string; readonly fields: readonly FieldDef[] }
export type CollectorId = "ftp" | "folder";
/** Legacy configuration/collector availability, not a support or field-certification claim. */
export type SystemStatus = "ready" | "planned";
export type ProfileMaturity = "planned" | "implemented" | "laboratory_verified" | "field_verified" | "supported";
export type CapabilityAvailability = "implemented_unverified" | "not_implemented" | "unknown";
export const REGISTER_CAPABILITIES = [
  { id: "completed_sales", label: "Completed sales" },
  { id: "item_lines", label: "Items and departments" },
  { id: "fuel_lines", label: "Fuel grade and quantity" },
  { id: "unit_prices", label: "Unit prices" },
  { id: "discounts", label: "Discounts" },
  { id: "tax", label: "Tax" },
  { id: "tenders", label: "Tender breakdown" },
  { id: "refunds", label: "Refunds" },
  { id: "voids", label: "Voids" },
  { id: "no_sales", label: "No-sales" },
  { id: "paid_in_out", label: "Paid-ins and paid-outs" },
  { id: "fuel_prepay_completion", label: "Fuel prepay, final dispense and unused refund" },
  { id: "shift_day_close", label: "Shift and day close reconciliation" },
  { id: "historical_recovery", label: "Historical recovery" },
  { id: "source_corrections", label: "Source corrections" },
  { id: "open_baskets", label: "Open baskets" },
  { id: "pump_status", label: "Pump status" },
  { id: "tank_readings", label: "Tank readings and alarms" }
] as const;
export type RegisterCapability = typeof REGISTER_CAPABILITIES[number]["id"];
export interface CompatibilityDef {
  readonly maturity: ProfileMaturity;
  readonly validation: "synthetic_fixtures" | "none";
  readonly verified_versions: readonly string[];
  readonly field_installations: number;
  readonly capabilities: Readonly<Record<RegisterCapability, CapabilityAvailability>>;
  readonly limitations: readonly string[];
}
export interface SystemDef {
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  readonly status: SystemStatus;
  readonly format: "naxml_pjr";
  readonly summary: string;
  /** Steps done on the register itself before the store computer can read anything. */
  readonly registerSteps: readonly string[];
  readonly collectors: readonly CollectorDef[];
  readonly note?: string;
}

export const MATURITY_LABELS: Readonly<Record<ProfileMaturity, string>> = {
  planned: "Planned", implemented: "Implemented", laboratory_verified: "Laboratory verified", field_verified: "Field verified", supported: "Supported"
};
export const CAPABILITY_LABELS: Readonly<Record<CapabilityAvailability, string>> = {
  implemented_unverified: "Implemented; version compatibility unverified", not_implemented: "Unavailable in this adapter", unknown: "Unknown; interface evidence needed"
};

const pjrCapabilities: Readonly<Record<RegisterCapability, CapabilityAvailability>> = {
  completed_sales: "implemented_unverified", item_lines: "implemented_unverified", fuel_lines: "implemented_unverified",
  unit_prices: "not_implemented", discounts: "not_implemented", tax: "implemented_unverified", tenders: "implemented_unverified",
  refunds: "implemented_unverified", voids: "implemented_unverified", no_sales: "implemented_unverified", paid_in_out: "implemented_unverified",
  fuel_prepay_completion: "not_implemented", shift_day_close: "not_implemented", historical_recovery: "unknown",
  source_corrections: "not_implemented", open_baskets: "not_implemented", pump_status: "not_implemented", tank_readings: "not_implemented"
};
const unknownCapabilities: Readonly<Record<RegisterCapability, CapabilityAvailability>> = Object.fromEntries(
  REGISTER_CAPABILITIES.map((c) => [c.id, "unknown"])
) as Record<RegisterCapability, CapabilityAvailability>;
const syntheticPjr: CompatibilityDef = {
  maturity: "implemented", validation: "synthetic_fixtures", verified_versions: [], field_installations: 0, capabilities: pjrCapabilities,
  limitations: [
    "Checked with synthetic transaction files only. No vendor/software version has completed field acceptance.",
    "Confirm the authorized interface, actual software version, sample transactions and the matching source close before relying on totals.",
    "A connected store computer does not prove that every transaction was captured. Totals remain provisional until reconciled."
  ]
};
const plannedCompatibility = (limitation: string): CompatibilityDef => ({
  maturity: "planned", validation: "none", verified_versions: [], field_installations: 0, capabilities: unknownCapabilities, limitations: [limitation]
});

/** Client-safe display evidence is separate from the stable HTTP connection catalogue. */
const REGISTER_COMPATIBILITY: Readonly<Record<string, CompatibilityDef>> = {
  gilbarco_passport: syntheticPjr,
  naxml_generic: syntheticPjr,
  verifone_commander: plannedCompatibility("The authorized Commander back-office interface, specifications and actual-version samples are needed. Saved details do not connect a working adapter.")
};
export const compatibilityFor = (id: string): CompatibilityDef | undefined => Object.hasOwn(REGISTER_COMPATIBILITY, id) ? REGISTER_COMPATIBILITY[id] : undefined;

/** Research-only rows never enter configuration, collector selection or device support checks. */
export interface PlannedSourceProfile {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly compatibility: CompatibilityDef;
}
export const PLANNED_SOURCE_PROFILES: readonly PlannedSourceProfile[] = [
  {
    id: "ncr_voyix", name: "NCR Voyix RPOS / convenience and fuel POS",
    summary: "Transaction interface and exact software-version compatibility need vendor approval.",
    compatibility: plannedCompatibility("A product listing does not establish an available transaction export or API. No adapter is connected.")
  },
  {
    id: "petrosoft_smartpos", name: "Petrosoft SmartPOS",
    summary: "Planned SFTP collection and version-specific journal/report validation.",
    compatibility: plannedCompatibility("Master-terminal responsibilities, permitted SFTP access and coexistence with the existing back office need verification. No SFTP collector is implemented.")
  },
  {
    id: "insite360_instore", name: "Insite360 Instore / Passport",
    summary: "Receipt, journal and close-report product features do not establish a transaction API entitlement.",
    compatibility: plannedCompatibility("Current read-only API/export schemas, subscription rights and paired Passport samples are required. No cloud transaction adapter is connected.")
  },
  {
    id: "invenco_hub", name: "Invenco Hub dispenser / ATG",
    summary: "Public dispenser and ATG data avenues are separate from a complete in-store POS feed.",
    compatibility: plannedCompatibility("Basket items, tax, tenders, refunds and register closes remain unknown. Dispenser or tank data cannot be treated as complete merchandise sales. No cloud adapter is connected.")
  }
];

const POLL: FieldDef = { key: "poll_seconds", label: "Check for new sales every (seconds)", kind: "number", required: true, default: "15", min: 5, max: 300,
  help: "15 seconds is a good start. Lower means sales show sooner." };
const PATTERN: FieldDef = { key: "pattern", label: "Which files", kind: "text", required: true, default: "*.xml", maxLength: 60,
  help: "File name pattern. * matches anything. Transaction files are usually *.xml." };

const ftp = (defaults: { folder?: string; folderHelp: string; userHelp: string }): CollectorDef => ({
  id: "ftp", label: "FTP from the register",
  summary: "The store computer logs in to the register over FTP and copies new files. It never deletes or changes anything there.",
  fields: [
    { key: "host", label: "Register IP address", kind: "text", required: true, placeholder: "192.168.31.11", maxLength: 100,
      help: "The register's address on the store network. Ask the help desk or the network company if you're unsure." },
    { key: "port", label: "FTP port", kind: "number", required: true, default: "21", min: 1, max: 65535 },
    { key: "secure", label: "Encryption", kind: "select", required: true, default: "none",
      options: [{ value: "none", label: "None (plain FTP)" }, { value: "explicit_tls", label: "FTPS (explicit TLS)" }],
      help: "Use FTPS if the register supports it. Plain FTP only travels on the store's own network." },
    { key: "username", label: "FTP user name", kind: "text", required: true, maxLength: 80, help: defaults.userHelp },
    { key: "password", label: "FTP password", kind: "password", required: true, maxLength: 200 },
    { key: "folder", label: "Folder on the register", kind: "text", required: false, maxLength: 200, ...(defaults.folder ? { default: defaults.folder } : {}),
      help: defaults.folderHelp },
    PATTERN, POLL
  ]
});
const folder = (example: string): CollectorDef => ({
  id: "folder", label: "Shared folder",
  summary: "The register's files are already visible as a folder on the store computer (a network share). The store computer reads new files there.",
  fields: [
    { key: "path", label: "Folder path on the store computer", kind: "text", required: true, maxLength: 300, placeholder: example,
      help: "Mount or map the register's share first, then enter the folder that holds the transaction files." },
    PATTERN, POLL
  ]
});

export const REGISTER_SYSTEMS: readonly SystemDef[] = [
  {
    id: "gilbarco_passport", name: "Gilbarco Passport", vendor: "Gilbarco Veeder-Root", status: "ready", format: "naxml_pjr",
    summary: "An implemented PJR reader; Passport version compatibility awaits field validation.",
    registerSteps: [
      "Confirm these back-office steps with the authorized dealer for the installed Passport version before changing an existing setup.",
      "Manager Workstation → Set Up → Store → Back Office: Enabled is on.",
      "Confirm the approved NACS XML interface version with the dealer; no software/interface version is field-verified here.",
      "\"Generate Transaction Level Detail (PJR)\" is on, and \"Combine Transaction Level Detail Files (PJR)\" is off.",
      "Leave \"Generate Network Batch Data Capture XML File\" off. The app does not need card batches.",
      "FTP is enabled. Ask the Gilbarco Help Desk for the back-office FTP user name, password and the folder that holds the PJR files.",
      "Plug the store computer into the same network as Passport (ask the network company if the network is managed)."
    ],
    collectors: [
      ftp({ folderHelp: "The folder that holds the PJR files. Leave empty to use the login folder.", userHelp: "The back-office login the Gilbarco Help Desk gives you." }),
      folder("/mnt/passport/BOOutBox")
    ]
  },
  {
    id: "naxml_generic", name: "Other register (NACS XML files)", vendor: "Any", status: "ready", format: "naxml_pjr",
    summary: "A shared NAXML PJR reader; each vendor and version needs its own compatibility check.",
    registerSteps: [
      "Turn on NACS XML (NAXML) back-office export with transaction detail (POS Journal) files.",
      "Find out how the files can be reached: an FTP login, or a shared folder.",
      "Plug the store computer into the same network as the register."
    ],
    collectors: [
      ftp({ folderHelp: "The folder that holds the transaction files. Leave empty to use the login folder.", userHelp: "A login that can read the export folder." }),
      folder("/mnt/register/export")
    ]
  },
  {
    id: "verifone_commander", name: "Verifone Commander", vendor: "Verifone", status: "planned", format: "naxml_pjr",
    summary: "Topaz / Ruby registers on a Commander site controller.",
    note: "Commander keeps its sales inside the controller. Back-office programs pull them through Verifone's Back Office Interface, which is available to Verifone's approved partners. You can save the details now. This connection starts sending sales once that interface is added to the app.",
    registerSteps: [
      "Ask the network company (MNSP) for the Commander's IP address for back-office access.",
      "Create a back-office user on the Commander (Configuration Client → Security → Manage Users) that can read reports and transactions.",
      "Plug the store computer into the back-office port of the store's network."
    ],
    collectors: [{
      id: "ftp", label: "Commander back-office access", summary: "Saved for when the Commander interface is added.",
      fields: [
        { key: "host", label: "Commander IP address", kind: "text", required: true, placeholder: "192.168.31.11", maxLength: 100 },
        { key: "username", label: "Back-office user", kind: "text", required: true, maxLength: 80 },
        { key: "password", label: "Password", kind: "password", required: true, maxLength: 200 },
        POLL
      ]
    }]
  }
];

export const systemById = (id: string): SystemDef | undefined => REGISTER_SYSTEMS.find((s) => s.id === id);
export const collectorOf = (system: SystemDef, id: string): CollectorDef | undefined => system.collectors.find((c) => c.id === id);

export type SettingsCheck =
  | { readonly ok: true; readonly settings: Record<string, string | number>; readonly secrets: Record<string, string>; readonly secretNames: readonly string[] }
  | { readonly ok: false; readonly fields: readonly string[] };

/**
 * Check typed values against a collector's fields. Passwords left empty keep the saved one (savedSecretNames).
 * Unknown keys are refused.
 */
export function checkSettings(collector: CollectorDef, values: Readonly<Record<string, unknown>>, savedSecretNames: readonly string[] = []): SettingsCheck {
  const settings: Record<string, string | number> = {}, secrets: Record<string, string> = {}, bad: string[] = [];
  const known = new Set(collector.fields.map((f) => f.key));
  for (const key of Object.keys(values)) if (!known.has(key)) bad.push(key);
  const names: string[] = [];
  for (const f of collector.fields) {
    const raw = values[f.key];
    const text = raw === undefined || raw === null ? "" : typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : null;
    if (text === null || /[\u0000-\u001f\u007f]/u.test(text)) { bad.push(f.key); continue; }
    if (f.kind === "password") {
      if (text === "") { if (savedSecretNames.includes(f.key)) names.push(f.key); else if (f.required) bad.push(f.key); continue; }
      if (text.length > (f.maxLength ?? 200)) { bad.push(f.key); continue; }
      secrets[f.key] = text; names.push(f.key); continue;
    }
    if (text === "") { if (f.required) bad.push(f.key); continue; }
    if (f.kind === "number") {
      const n = Number(text);
      if (!Number.isInteger(n) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) { bad.push(f.key); continue; }
      settings[f.key] = n; continue;
    }
    if (f.kind === "select") { if (!f.options?.some((o) => o.value === text)) { bad.push(f.key); continue; } settings[f.key] = text; continue; }
    if (text.length > (f.maxLength ?? 200)) { bad.push(f.key); continue; }
    if (f.key === "host" && !/^[A-Za-z0-9.-]{1,100}$|^\[[0-9A-Fa-f:]{2,45}\]$/u.test(text)) { bad.push(f.key); continue; }
    settings[f.key] = text;
  }
  return bad.length > 0 ? { ok: false, fields: [...new Set(bad)] } : { ok: true, settings, secrets, secretNames: names };
}

/** The defaults to fill a new form with. */
export function defaultValues(collector: CollectorDef): Record<string, string> {
  return Object.fromEntries(collector.fields.map((f) => [f.key, f.default ?? ""]));
}
