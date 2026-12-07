# Live register connection

Owner decision, 6 Dec 2026. A store's register (point of sale) sends each sale to the app as it is rung up. The app
will be sold to other businesses, so nothing here is specific to one store or one register brand.

## The pieces

```
 Register (Passport, …)          Store computer                         The app
 ─────────────────────           ─────────────────────────              ──────────────────────────────────────
 writes a file per sale  ──FTP──▶ bm-connector.mjs (read-only)  ─HTTPS─▶ /api/v1/connector/documents
 (NACS XML "PJR")       or share  • lists new files                      • reads each file (format reader)
                                  • empties card/customer tags            • keeps only the sale, drops the file
                                  • sends batches, remembers progress     • saves each sale once
                                  • heartbeat every minute                Settings → Register connection
                                                                          POS → Live sales
```

| Part | Where | What it does |
| --- | --- | --- |
| Catalog | `apps/web/lib/register-catalog.ts` | Every register system: its fields, its steps on the register, how files are collected, the file format. The settings page draws its form from it; the server checks saved values against it. |
| File readers | `packages/integrations/src/register/` | `naxml_pjr`: NACS XML POS Journal. Strict XML reader with no DOCTYPE/entities. Money in exact cents. |
| Server routes | `apps/web/lib/register-routes.ts` | Owner routes (session, same origin) and store-computer routes (device key). |
| Database | `packages/database/migrations/241_register_connections.sql` | Connections, pairing codes, devices, activity, files received, sales. Everything through `SECURITY DEFINER` functions; tables are closed to the app role. |
| Connector | `apps/web/public/connector/bm-connector.mjs` | One file, Node.js 18+, no dependencies. Served at `/connector/bm-connector.mjs`; Linux installer at `/connector/install.sh`. |

## Adding a register brand (SaaS)

1. **Catalog entry**: `id`, name, `status: "ready"`, the steps to do on the register, one or more collectors (`ftp`,
   `folder`) with their fields, and the `format`.
2. **New file format?** Add a reader next to `naxml-pjr.ts` and list it in `REGISTER_FORMATS`. The store computers do
   not change: they only collect files. A reader change reaches every store at the next deploy.
3. **New way to reach files?** (for example an HTTP pull for Verifone Commander) add a collector to
   `bm-connector.mjs` and to the catalog's `CollectorId`. Store computers get it by re-running the installer.
4. Test with **real files** from that register before turning `status` to `ready`.

Verifone Commander is in the catalog as `planned`: owners can save its details, but it does not send sales.
Commander keeps sales inside the controller. Other programs pull them through Verifone's Back Office Interface, which
Verifone offers to approved partners. Its requests are not public, so none are guessed here. To finish it, get the
interface documentation (Verifone petro partner program) or a captured exchange from a real site. Then add an
`http_pull` collector and a Commander reader.

## Security

* **Passwords** typed in Settings are encrypted (AES-256-GCM, key from `REGISTER_KEY_SECRET`, else
  `BETTER_AUTH_SECRET`). They are never returned to a browser. Only a paired store computer receives them, over HTTPS.
* **Pairing codes**: 8 characters with no look-alikes, valid 30 minutes, used once, stored as SHA-256. A new code
  cancels the previous one. Pair attempts are limited per network address.
* **Device keys**: `bmc_` + 256 random bits, stored as SHA-256, sent as `Authorization: Bearer`. Removing a device or
  turning the connection off stops it on its next call.
* **Card data**: the connector empties card, track, cardholder, customer, loyalty and authorization elements before
  sending. The reader only picks known sale fields, and the file itself is never stored (only its name and hash).
  Card batch export ("Network Batch Data Capture") should stay off on the register.
* **Read-only on the register**: the FTP client only uses LIST/MLSD/NLST/RETR; a unit test runs it against an FTP
  server and asserts no DELE/STOR/RNFR/RNTO/MKD/RMD/APPE.
* **Who sees it**: owners, partners and managers who run the store's Daily operations. Employees and support sessions
  do not.

## Data rules

* Each file is accepted once by name + content hash. Each sale is saved once by its register, transaction number,
  date and kind, so a sale sent again in another file is not counted twice.
* A paused or turned-off connection accepts nothing. The store computer keeps the files and sends them when the
  connection is on again.
* Business date: the sale's store-local time with the location's time zone and business-day cutoff.
* Day totals: "Sales total" = sales + refunds (refunds are negative), tax included. Cancelled lines are not counted.
  Change given counts against its tender. Refunded lines count against fuel and departments.

## Operating it

* Store computer log: `journalctl -u bm-connector -f` (Linux). Commands: `check`, `status`, `run`, `unpair`.
* The page refreshes the status every 20 seconds. "Online" means a heartbeat in the last 3 minutes.
* **First live day**: compare POS → Live sales with the register's own day report for 2–3 days before trusting it.
  The reader was built from the NAXML standard and synthetic files; real files can carry vendor-specific details.
