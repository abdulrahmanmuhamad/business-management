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
  /** The full instructions, shown when the owner picks this way (owner, 13 Dec 2026). */
  readonly guide: readonly GuideSection[];
  readonly note?: string;
}
export interface GuideSection { readonly title: string; readonly items: readonly string[] }
export interface ModelDef {
  readonly id: string; readonly name: string;
  /** What to know about this model, per way of connecting. */
  readonly notes?: Partial<Readonly<Record<TankGaugeMethodId, string>>>;
  /** Ways this model cannot use. */
  readonly unsupported?: readonly TankGaugeMethodId[];
}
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

/** TLS4, TLS4B and TLS4C share the same connections. */
const TLS4_NOTES: Partial<Readonly<Record<TankGaugeMethodId, string>>> = {
  network: "Ethernet port on the back. On the touch screen: Menu → Setup → Communication → Ethernet shows the IP address; Menu → Setup → Communication → Serial Port shows the TCP/IP command port (enable \"Serial over Ethernet\").",
  serial: "Use a free RS-232 port (DB9), set to computer commands, not EDIM.",
  cloud: "Needs Veeder-Root's Device Management subscription."
};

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
  ],
  guide: [
    { title: "What you need", items: [
      "The console plugged into the station network with a network cable (TLS-450PLUS, TLS4 family: the Ethernet port on the back; TLS-350: only with the Ethernet TCP/IP card installed).",
      "A small always-on computer on the same network: a Raspberry Pi 4/5 or any mini PC with Ubuntu or Raspberry Pi OS, plugged in by cable, ideally on the battery backup. The register connection's computer can be used.",
      "Your phone or a laptop to open this page during setup." ] },
    { title: "On the console", items: [
      "Find its IP address: Menu → Setup → Communication → Ethernet (TLS-450PLUS/TLS4), or ask your Veeder-Root technician. Ask the network company to make it a fixed address so it does not change.",
      "Make sure the serial-over-network (TCP/IP) command interface is turned on and note its port (often 10001).",
      "If Menu → Setup → Communication shows a serial security code, note the six characters. Leave the field empty if there is none." ] },
    { title: "In this page", items: [
      "Enter the IP address, the port and the security code, then Save and continue.",
      "Press Get a pairing code. It works once, for 30 minutes." ] },
    { title: "On the store computer", items: [
      "Open a terminal and paste the one command shown with the code. It installs everything, connects the computer and starts the tank gauge reader as a service that starts with the computer.",
      "The installer finishes with a check: \"Reached the gauge\" means it works. If it says it could not reach the gauge, check the IP address and port above, and that the computer and the console are on the same network.",
      "Windows instead: install Node.js (LTS), download bm-connector.mjs, run node bm-connector.mjs pair <app> <CODE>, then node bm-connector.mjs check, and set node bm-connector.mjs run to start with Windows (Task Scheduler, At startup)." ] },
    { title: "Check it works", items: [
      "This page shows Live within a minute. Press Read now to read again at once.",
      "Set each tank's grade below. Compare the levels with the console's own inventory report the first day.",
      "Live log on the computer: journalctl -u bm-tank-gauge -f" ] }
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
  ],
  guide: [
    { title: "What you need", items: [
      "A free RS-232 port on the console. A port set up for the POS (EDIM) cannot be shared. TLS-350: a 25-pin (DB25) port on the RS-232 module; TLS-450PLUS/TLS4: a 9-pin (DB9) port.",
      "A USB-to-RS-232 adapter (FTDI or Prolific chip) and a null-modem serial cable that fits the console's port (DB25 or DB9 to DB9).",
      "A small always-on computer near the console: a Raspberry Pi or mini PC with Ubuntu or Raspberry Pi OS (Windows works too)." ] },
    { title: "On the console", items: [
      "Find a free serial port. On TLS-450PLUS/TLS4: Menu → Setup → Communication → Serial Port; set its usage to RS-232 (computer commands), not EDIM.",
      "Note its speed (baud), data bits, parity and stop bits. Veeder-Root ports are often 9600 or 2400 baud, 7 data bits, odd parity, 1 stop bit; use what the console shows.",
      "Note the six-character security code if one is set." ] },
    { title: "Connect the cable", items: [
      "Plug the null-modem cable into the console port and the USB adapter into the computer.",
      "Linux: the port is usually /dev/ttyUSB0 (run ls /dev/ttyUSB* to see it). Windows: Device Manager → Ports shows COM3, COM4…" ] },
    { title: "In this page and on the computer", items: [
      "Enter the serial port and the same settings as the console, then Save and continue.",
      "Press Get a pairing code and run the one command shown on the computer. The installer gives the service access to serial ports.",
      "The check at the end says \"Reached the gauge\" when it works. If the gauge does not answer, the speed, parity or cable is usually wrong: try the other cable type (straight vs null-modem) and recheck the settings." ] },
    { title: "Check it works", items: [
      "This page shows Live within a minute. Set each tank's grade below.",
      "Live log: journalctl -u bm-tank-gauge -f" ] }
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
  ],
  guide: [
    { title: "What you need", items: [
      "A router at the station that supports WireGuard (most business and cellular routers do: Peplink, Cradlepoint, MikroTik, Ubiquiti, GL.iNet, OptConnect…). Your IT or network company usually sets it up.",
      "The console on the station network (TLS-450PLUS, TLS4 family, or a TLS-350 with the Ethernet TCP/IP card), with a fixed IP address and its TCP/IP command port (often 10001).",
      "The server side of the tunnel turned on once by your administrator (the page tells you if it is not)." ] },
    { title: "In this page", items: [
      "Create the WireGuard tunnel on the router first so you have the router's public key, enter it with the gauge port, then Save and continue.",
      "This page then shows the station's tunnel address and the exact WireGuard settings to enter on the router." ] },
    { title: "On the router", items: [
      "Create the WireGuard interface with the address, the server's public key and the endpoint shown on this page (Persistent keepalive 25).",
      "Add a port forward (DNAT) on the tunnel: the tunnel address and gauge port → the console's IP address and port on the station network, allowed only from the server's tunnel address.",
      "Never forward the gauge to the internet. Only the tunnel may reach it." ] },
    { title: "Check it works", items: [
      "Your administrator adds the station to the server (one command). Then press Read now: this page shows Live within a minute.",
      "If it says it cannot read the gauge through the tunnel: check that the tunnel is up on the router, the forward points at the console's address and port, and that the console's TCP/IP command interface is on." ] }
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
  guide: [
    { title: "What you need", items: [
      "A TLS-450PLUS or TLS4-family console (older consoles such as the TLS-350 cannot connect to Veeder-Root's cloud).",
      "Veeder-Root's Device Management subscription with the ATG Data API, from your Veeder-Root distributor.",
      "The console connected to Veeder-Root's cloud, over the station internet or Veeder-Root's OptConnect cellular option." ] },
    { title: "In this page", items: [
      "Enter the site ID and the API key Veeder-Root gives you, then Save and continue.",
      "The details are kept encrypted. Reading starts once Veeder-Root's API is added to the app; until then use one of the other ways for live data." ] }
  ],
  note: "Veeder-Root shares its API documentation and keys with subscribers. You can save the details now. This connection starts reading once Veeder-Root's API is added to the app."
};

export const TANK_GAUGES: readonly GaugeDef[] = [
  {
    id: "veeder_root", name: "Veeder-Root", vendor: "Veeder-Root", summary: "TLS-300, TLS-350, TLS-450, TLS-450PLUS, TLS4, TLS4B, TLS4C and TLS2 consoles.",
    models: [
      { id: "tls4c", name: "TLS4C", notes: TLS4_NOTES }, { id: "tls4", name: "TLS4", notes: TLS4_NOTES }, { id: "tls4b", name: "TLS4B", notes: TLS4_NOTES },
      { id: "tls_450plus", name: "TLS-450PLUS", notes: {
        network: "Ethernet port on the back. Menu → Setup → Communication → Ethernet shows the IP address; the TCP/IP serial command port must be turned on.",
        serial: "Use a free RS-232 port (DB9) set to computer commands, not EDIM." } },
      { id: "tls_450", name: "TLS-450", notes: { network: "Ethernet port on the back; ask your technician to turn on the TCP/IP serial command port." } },
      { id: "tls_350", name: "TLS-350 / TLS-350R", unsupported: ["cloud"], notes: {
        network: "The TLS-350 has no network port of its own. It needs the Ethernet TCP/IP interface card (Veeder-Root part 330020-425, or the older 330020-357/-391 depending on the console) installed by a Veeder-Root technician; the card's IP address and port (often 10001) are set during installation.",
        serial: "The easiest way for a TLS-350: the RS-232 module has 25-pin (DB25) ports. Use a free one (not the one used by the POS) with a DB25-to-DB9 null-modem cable and a USB adapter. Its speed, parity and data bits are in the console's Setup → Communications → RS-232 settings (often 9600 or 2400, 7 data bits, odd parity).",
        tunnel: "Possible once the Ethernet TCP/IP card is installed.",
        cloud: "The TLS-350 cannot connect to Veeder-Root's cloud. Choose another way." } },
      { id: "tls_300", name: "TLS-300", unsupported: ["cloud"], notes: { serial: "Use the RS-232 port with a null-modem cable. Only inventory and alarms may be available; some reports (CSLD, leak history) may not exist on this model." } },
      { id: "tls2", name: "TLS2", unsupported: ["cloud"], notes: { serial: "Use the RS-232 port. Few reports are available on this small console." } },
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
