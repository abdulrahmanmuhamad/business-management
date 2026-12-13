#!/usr/bin/env bash
# Installs the store connector on a Linux store computer (Ubuntu/Debian, Raspberry Pi OS) as a service that starts with
# the computer.
#   curl -fsSL https://<app-address>/connector/install.sh | sudo bash -s -- https://<app-address> ABCD-2345
# It downloads one file (bm-connector.mjs) and connects this computer with the one-time code. The code says what this
# computer does: send register sales (Settings -> Register connection) or read the tank gauge (Settings -> Tank gauge).
# One computer can do both: run this once with each code. Each gets its own service.
set -euo pipefail
APP="${1:?Usage: install.sh <app-address> <CODE>}"
CODE="${2:?Usage: install.sh <app-address> <CODE>}"
APP="${APP%/}"
[ "$(id -u)" = "0" ] || { echo "Please run with sudo."; exit 1; }

node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ]; }
if ! node_ok; then
  if command -v apt-get >/dev/null 2>&1; then
    echo "Installing Node.js..."; apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
  fi
  node_ok || { echo "Node.js 18 or newer is needed. Install it from https://nodejs.org and run this again."; exit 1; }
fi

id bm-connector >/dev/null 2>&1 || useradd --system --home-dir /var/lib/bm-connector --shell /usr/sbin/nologin bm-connector
# Tank gauges on a serial cable: the service may open serial ports.
getent group dialout >/dev/null 2>&1 && usermod -a -G dialout bm-connector || true
install -d -m 755 /opt/bm-connector
curl -fsSL "$APP/connector/bm-connector.mjs" -o /opt/bm-connector/bm-connector.mjs.new
node --check /opt/bm-connector/bm-connector.mjs.new
mv /opt/bm-connector/bm-connector.mjs.new /opt/bm-connector/bm-connector.mjs
chmod 644 /opt/bm-connector/bm-connector.mjs
NODE="$(command -v node)"

# Pair in a fresh folder, then move it to the folder of what the code is for.
PAIRING="$(mktemp -d /var/lib/bm-connector-pairing.XXXXXX)"
chown bm-connector:bm-connector "$PAIRING"; chmod 700 "$PAIRING"
trap 'rm -rf "$PAIRING"' EXIT
sudo -u bm-connector BM_CONNECTOR_DIR="$PAIRING" "$NODE" /opt/bm-connector/bm-connector.mjs pair "$APP" "$CODE"
KIND="$("$NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).kind || "register"' "$PAIRING/device.json")"
if [ "$KIND" = "tank_gauge" ]; then
  NAME=bm-tank-gauge; DIR=/var/lib/bm-tank-gauge; WHAT="Tank gauge reader (sends tank levels to the Business Management app)"; EXTRA="SupplementaryGroups=dialout"
else
  NAME=bm-connector; DIR=/var/lib/bm-connector; WHAT="Register connector (sends store sales to the Business Management app)"; EXTRA=""
fi
install -d -o bm-connector -g bm-connector -m 700 "$DIR"
if [ -f "$DIR/device.json" ]; then
  echo "This computer was already connected for this. The new connection replaces it (remove the old computer in the app)."
fi
cp -a "$PAIRING/." "$DIR/"

cat > "/etc/systemd/system/$NAME.service" <<UNIT
[Unit]
Description=$WHAT
After=network-online.target
Wants=network-online.target

[Service]
User=bm-connector
$EXTRA
Environment=BM_CONNECTOR_DIR=$DIR
ExecStart=$NODE /opt/bm-connector/bm-connector.mjs run
Restart=always
RestartSec=10
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
ReadWritePaths=$DIR

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$NAME" >/dev/null 2>&1
systemctl restart "$NAME"
sleep 3
sudo -u bm-connector BM_CONNECTOR_DIR="$DIR" "$NODE" /opt/bm-connector/bm-connector.mjs check \
  || echo "It could not be reached yet. Check the details in the app, then: sudo systemctl restart $NAME"
echo "Done. Live log: journalctl -u $NAME -f"
