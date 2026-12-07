#!/usr/bin/env bash
# Installs the register connector on a Linux store computer (Ubuntu/Debian) as a service that starts with the computer.
#   curl -fsSL https://<app-address>/connector/install.sh | sudo bash -s -- https://<app-address> ABCD-2345
# It downloads one file (bm-connector.mjs), connects this computer with the one-time code and starts sending sales.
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
install -d -o bm-connector -g bm-connector -m 700 /var/lib/bm-connector
install -d -m 755 /opt/bm-connector
curl -fsSL "$APP/connector/bm-connector.mjs" -o /opt/bm-connector/bm-connector.mjs.new
node --check /opt/bm-connector/bm-connector.mjs.new
mv /opt/bm-connector/bm-connector.mjs.new /opt/bm-connector/bm-connector.mjs
chmod 644 /opt/bm-connector/bm-connector.mjs

NODE="$(command -v node)"
if [ ! -f /var/lib/bm-connector/device.json ]; then
  sudo -u bm-connector BM_CONNECTOR_DIR=/var/lib/bm-connector "$NODE" /opt/bm-connector/bm-connector.mjs pair "$APP" "$CODE"
else
  echo "This computer is already connected. To connect it again: sudo rm /var/lib/bm-connector/device.json and run this again."
fi

cat > /etc/systemd/system/bm-connector.service <<UNIT
[Unit]
Description=Register connector (sends store sales to the Business Management app)
After=network-online.target
Wants=network-online.target

[Service]
User=bm-connector
Environment=BM_CONNECTOR_DIR=/var/lib/bm-connector
ExecStart=$NODE /opt/bm-connector/bm-connector.mjs run
Restart=always
RestartSec=10
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
ReadWritePaths=/var/lib/bm-connector

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now bm-connector
sleep 3
sudo -u bm-connector BM_CONNECTOR_DIR=/var/lib/bm-connector "$NODE" /opt/bm-connector/bm-connector.mjs check || echo "The register could not be reached yet. Check the details in the app, then: sudo systemctl restart bm-connector"
echo "Done. Live log: journalctl -u bm-connector -f"
