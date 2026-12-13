# Tank gauge connection (owner, 12 Dec 2026; migration 265)

Each gas station's automatic tank gauge sends live tank levels, the deliveries it detects and its alarms to the app.
The owner sets it up in **Settings → Location settings → Tank gauge**. The app only sends the gauge's three read-only
reports (Veeder-Root computer format: `i201` inventory, `i202` deliveries, `i205` tank alarms). It never sends a setup
command and never changes the console.

## The four ways of connecting

| Way | Who reads the gauge | Needs at the station | Status |
| --- | --- | --- | --- |
| Store computer on the station network | `bm-connector` on a small computer | The console on the network, its TCP/IP serial interface on, a mini PC or Raspberry Pi | Ready |
| Store computer on the serial cable | `bm-connector` on a small computer | A free RS-232 port on the console (not the POS/EDIM port), a null-modem cable or USB-serial adapter | Ready |
| Secure tunnel | The app's worker | A router with WireGuard; the server side set up once (below) | Ready once the server side is set up |
| Veeder-Root cloud | The app's server | Veeder-Root Device Management + ATG API subscription | Details can be saved; reads once Veeder-Root's API documentation and keys are available |

One connection per location. Changing the way of connecting removes paired store computers and starts the status
fresh ("waiting for the first reading"). Readings already received stay.

## Store computer (network or serial)

1. Save the connection in Settings → Tank gauge (gauge IP and port, or the serial port and its settings; the security
   code only if one is set on the console).
2. Press **Get a pairing code** and run the Linux command it shows on the store computer:
   `curl -fsSL https://<app>/connector/install.sh | sudo bash -s -- https://<app> ABCD-2345`
   The installer pairs, sees from the code that it is a tank gauge code, and installs the `bm-tank-gauge` service. The
   same computer can also run the register connector (`bm-connector` service): run the installer once with each code.
3. Windows: `node bm-connector.mjs pair <app> <CODE>`, `node bm-connector.mjs check`, then `node bm-connector.mjs run`
   at startup (Task Scheduler). Serial on Windows uses .NET's SerialPort through PowerShell.
4. Logs: `journalctl -u bm-tank-gauge -f`. `bm-connector.mjs check` reads the gauge once and sends nothing.

The store computer forwards the gauge's raw answers; the app reads them (`packages/integrations/src/tank-gauge`).

## Secure tunnel: the server side (once, by an operator)

The worker reads tunnel gauges at the station's tunnel address (10.88.1.1 upward, one per connection, assigned by the
app). It connects only inside `BM_TANK_TUNNEL_NETWORK` (default `10.88.0.0/16`).

1. On the host that runs the worker, set up WireGuard with address `10.88.0.1/16` and a listening port, e.g.:
   ```
   [Interface]
   Address = 10.88.0.1/16
   ListenPort = 51820
   PrivateKey = <server private key>
   ```
   Allow the UDP port in the firewall. The worker container must be able to reach `10.88.0.0/16` (host network or a
   route to the WireGuard interface).
2. Set for the web app: `TANK_TUNNEL_SERVER_PUBLIC_KEY=<server public key>` and `TANK_TUNNEL_ENDPOINT=<public host>:51820`.
   The settings page then shows each station's router configuration.
3. After a station saves its router's public key, add its peer to the server:
   `MIGRATION_DATABASE_URL=... node scripts/tank-tunnel-peers.mjs >> /etc/wireguard/wg0-peers.conf` and apply with
   `wg syncconf wg0 <(wg-quick strip wg0)` (or restart the interface). The script only reads the database.
4. On the station's router: the WireGuard tunnel from the settings page, and a forward from the tunnel address and gauge
   port to the console's IP and port on the station network, allowed only from 10.88.0.1.

Never forward the gauge to the internet. An exposed tank gauge can be read, and on some models changed, by anyone.

## What the app does with readings

- **Fuel page:** "Tanks now" shows live levels for today (summed per grade once the owner sets each tank's grade),
  open alarms in a red box, and "Deliveries the tank gauge saw" next to the gallons staff entered for that grade and day
  (flagged "check" when not entered or off by more than 50 gal or 3%). Nothing is written to the fuel table.
- **Notices:** a serious alarm (leak, overfill, low product, probe out, high water, test fails…) sends a "Tank gauge
  alarm" notice to the owner, partners and managers who run the station's Daily operations. It shows as done once the
  gauge clears the alarm.
- **History:** every reading, every detected delivery and every alarm (first seen to cleared) is kept and is part of the
  customer data export. Security codes and API keys are stored encrypted (same key as the register connection).

## Not yet proven

- Real TLS4C answers. The reader follows the Serial Interface Manual (577013-950) and is tested against an independent
  simulated console. Check the first readings against the console's own inventory report.
- The Veeder-Root cloud API (needs Veeder-Root's documentation and keys).
- The tunnel on staging/production (needs the server side above).
