import { checkSettings, type FieldDef, type SettingsCheck } from "./register-catalog";

/**
 * Tank gauges the app can read, and the four ways of connecting (owner, 12 Dec 2026). The settings page draws its form
 * from this list and the server checks what is saved against it. To support a new gauge, add an entry; a gauge that
 * speaks a new protocol also needs a reader in packages/integrations/src/tank-gauge.
 * Client-safe: no secrets, no server imports.
 */

export type TankGaugeMethodId = "network" | "serial" | "tunnel" | "cloud";
export interface MethodDef {
  readonly id: TankGaugeMethodId;
  readonly label: string;
  readonly summary: string;
  /** "store_computer": a paired computer at the station reads the gauge; "server": our server does. */
  readonly reader: "store_computer" | "server";
  readonly status: "ready" | "planned";
  readonly fields: readonly FieldDef[];
  /** Steps at the station before the first reading. */
  readonly steps: readonly string[];
  readonly note?: string;
}
export interface ModelDef { readonly id: string; readonly name: string }
export interface GaugeDef {
  readonly id: string; readonly name: string; readonly vendor: string; readonly summary: string;
  readonly models: readonly ModelDef[]; readonly methods: readonly MethodDef[];
}

const POLL: FieldDef = { key: "poll_seconds", label: "Read the gauge every (seconds)", kind: "number", required: true, default: "300", min: 60, max: 3600,
  help: "300 seconds (5 minutes) is a good start. Deliveries and alarms are checked on the same cycle." };
const CODE: FieldDef = { key: "security_code", label: "Gauge security code", kind: "password", required: false, maxLength: 6,
  help: "Only if a serial security code is set on the console (six characters). Leave empty if there is none." };
const PORT: FieldDef = { key: "port", label: "Gauge network port", kind: "number", required: true, default: "10001", min: 1, max: 65535,
  help: "The TCP port of the console's serial-over-network (TCP/IP) interface, shown in its communication setup. Veeder-Root consoles often use 10001." };

const network: MethodDef = {
  id: "network", label: "Store computer on the station network", reader: "store_computer", status: "ready",
  summary: "A small computer at the station reads the gauge over the network every few minutes and sends the readings out. Nothing is opened to the internet.",
  fields: [
    { key: "host", label: "Gauge IP address", kind: "text", required: true, placeholder: "192.168.1.50", maxLength: 100,
      help: "The console's address on the station network (on the console: Menu → Setup → Communication → Ethernet)." },
    PORT, CODE, POLL
  ],
  steps: [
    "Plug the console into the station network and note its IP address (Menu → Setup → Communication).",
    "Make sure the console's serial-over-network (TCP/IP) command interface is turned on, and note its port.",
    "Put a small always-on computer on the same network (a mini PC or a Raspberry Pi is enough). It can be the same one that sends register sales.",
    "Get a pairing code below and run the one command it shows on that computer."
  ]
};
const serial: MethodDef = {
  id: "serial", label: "Store computer on the serial cable", reader: "store_computer", status: "ready",
  summary: "A small computer at the station is plugged into the console's RS-232 port (or a USB-serial adapter) and reads it every few minutes.",
  fields: [
    { key: "serial_port", label: "Serial port on the store computer", kind: "text", required: true, placeholder: "/dev/ttyUSB0 or COM3", maxLength: 60,
      help: "Linux: /dev/ttyUSB0 for a USB adapter, /dev/ttyS0 for a built-in port. Windows: COM1, COM3…" },
    { key: "baud", label: "Speed (baud)", kind: "select", required: true, default: "9600",
      options: ["1200", "2400", "4800", "9600", "19200"].map((v) => ({ value: v, label: v })) },
    { key: "data_bits", label: "Data bits", kind: "select", required: true, default: "7", options: [{ value: "7", label: "7" }, { value: "8", label: "8" }] },
    { key: "parity", label: "Parity", kind: "select", required: true, default: "odd",
      options: [{ value: "odd", label: "Odd" }, { value: "even", label: "Even" }, { value: "none", label: "None" }] },
    { key: "stop_bits", label: "Stop bits", kind: "select", required: true, default: "1", options: [{ value: "1", label: "1" }, { value: "2", label: "2" }],
      help: "Speed, data bits, parity and stop bits must match the console's serial port setup (Menu → Setup → Communication → Serial Port)." },
    CODE, POLL
  ],
  steps: [
    "Pick a free RS-232 port on the console. A port set up for the POS (EDIM) cannot be shared; ask your service technician for a free one if needed.",
    "Set that port's usage to plain RS-232 (computer commands) and note its speed, data bits, parity and stop bits.",
    "Connect it to the store computer with a null-modem serial cable or a USB-serial adapter.",
    "Get a pairing code below and run the one command it shows on that computer."
  ]
};
const tunnel: MethodDef = {
  id: "tunnel", label: "Secure tunnel (no computer at the station)", reader: "server", status: "ready",
  summary: "The station's router opens a private encrypted tunnel (WireGuard) to our server, and the server reads the gauge through it. The gauge is never visible on the internet.",
  fields: [
    { key: "router_public_key", label: "Router's WireGuard public key", kind: "text", required: true, maxLength: 44, placeholder: "44 characters ending in =",
      help: "Your router shows it after you create the WireGuard tunnel (see the steps). It is a public key, not a password." },
    PORT, CODE, POLL
  ],
  steps: [
    "Use a router that supports WireGuard (most business and cellular routers do). Your IT or network company usually sets this up.",
    "Create a WireGuard tunnel on the router with the details shown on this page after you save, and copy the router's public key here.",
    "On the router, forward the tunnel address and gauge port shown here to the console's IP address and port on the station network.",
    "Do not forward the gauge to the internet. Only the tunnel may reach it."
  ]
};
const cloud: MethodDef = {
  id: "cloud", label: "Veeder-Root cloud (Device Management API)", reader: "server", status: "planned",
  summary: "The console sends its data to Veeder-Root's cloud and our server reads it from Veeder-Root's API. Needs Veeder-Root's Device Management + ATG API subscription.",
  fields: [
    { key: "site_id", label: "Veeder-Root site ID", kind: "text", required: true, maxLength: 80, help: "The site's ID in Veeder-Root's Device Management." },
    { key: "account", label: "API account or client ID", kind: "text", required: false, maxLength: 120 },
    { key: "api_key", label: "API key", kind: "password", required: true, maxLength: 400 },
    POLL
  ],
  steps: [
    "Subscribe to Veeder-Root Device Management with the ATG API (your Veeder-Root distributor can set this up).",
    "Connect the console to Veeder-Root's cloud (station internet, or Veeder-Root's OptConnect cellular option).",
    "Enter the site ID and the API key Veeder-Root gives you."
  ],
  note: "Veeder-Root shares its API documentation and keys with subscribers. You can save the details now. This connection starts reading once Veeder-Root's API is added to the app."
};

export const TANK_GAUGES: readonly GaugeDef[] = [
  {
    id: "veeder_root", name: "Veeder-Root", vendor: "Veeder-Root", summary: "TLS-300, TLS-350, TLS-450, TLS-450PLUS, TLS4, TLS4B, TLS4C and TLS2 consoles.",
    models: [
      { id: "tls4c", name: "TLS4C" }, { id: "tls4", name: "TLS4" }, { id: "tls4b", name: "TLS4B" }, { id: "tls_450plus", name: "TLS-450PLUS" },
      { id: "tls_450", name: "TLS-450" }, { id: "tls_350", name: "TLS-350 / TLS-350R" }, { id: "tls_300", name: "TLS-300" }, { id: "tls2", name: "TLS2" },
      { id: "other", name: "Other Veeder-Root model" }
    ],
    methods: [network, serial, tunnel, cloud]
  },
  {
    id: "vr_compatible", name: "Other gauge (Veeder-Root commands)", vendor: "Any",
    summary: "Any tank gauge that answers Veeder-Root's serial computer commands (many gauges offer this for POS and back-office systems).",
    models: [{ id: "other", name: "Other model" }],
    methods: [network, serial, tunnel]
  }
];

export const gaugeById = (id: string): GaugeDef | undefined => TANK_GAUGES.find((g) => g.id === id);
export const methodOf = (gauge: GaugeDef, id: string): MethodDef | undefined => gauge.methods.find((m) => m.id === id);
export const modelOf = (gauge: GaugeDef, id: string): ModelDef | undefined => gauge.models.find((m) => m.id === id);

const WIREGUARD_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/u;
const SERIAL_PORT = /^(\/dev\/[A-Za-z0-9._/-]{1,50}|COM[1-9][0-9]{0,2})$/u;

/** checkSettings plus the rules a gauge needs (security code, serial port, router key). */
export function checkTankGaugeSettings(method: MethodDef, values: Readonly<Record<string, unknown>>, savedSecretNames: readonly string[] = []): SettingsCheck {
  const base = checkSettings(method, values, savedSecretNames);
  if (!base.ok) return base;
  const bad: string[] = [];
  const code = base.secrets.security_code;
  if (code !== undefined && !/^[0-9A-Za-z]{6}$/u.test(code)) bad.push("security_code");
  if (method.id === "serial" && !SERIAL_PORT.test(String(base.settings.serial_port ?? ""))) bad.push("serial_port");
  if (method.id === "tunnel" && !WIREGUARD_KEY.test(String(base.settings.router_public_key ?? ""))) bad.push("router_public_key");
  return bad.length > 0 ? { ok: false, fields: bad } : base;
}
