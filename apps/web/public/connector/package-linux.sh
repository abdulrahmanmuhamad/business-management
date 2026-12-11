#!/usr/bin/env bash
# OFFLINE package preparation. Creates a unit file, but never registers or starts a service.
set -euo pipefail
ROOT="${1:?install root required}"
STATE="${2:?private state root required}"
NODE="${3:?absolute pinned Node executable required}"
BUNDLE="${4:?offline signed bundle required}"
TRUST="${5:?operator-approved public key required}"
RUN_AS="${6:?existing dedicated service user required}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
[ "$(id -u)" = 0 ] || { echo 'Package preparation requires root to establish ownership.' >&2; exit 1; }
for value in "$ROOT" "$STATE" "$NODE" "$BUNDLE" "$TRUST"; do
  [[ "$value" =~ ^/[A-Za-z0-9_./-]+$ ]] || { echo 'Use absolute paths without spaces, substitutions or control characters.' >&2; exit 1; }
done
[[ "$RUN_AS" =~ ^[a-z_][a-z0-9_-]*$ ]] && [ "$(id -u "$RUN_AS")" != 0 ] || { echo 'An existing unprivileged service user is required.' >&2; exit 1; }
[ "$("$NODE" --version)" = v24.21.0 ] || { echo 'Pinned Node24.21.0 is required.' >&2; exit 1; }
# Canonicalize BOTH absent roots, including existing symlinked parents, before any privileged mutation.
CANONICAL="$("$NODE" "$SCRIPT_DIR/connector-release.mjs" preflight-roots "$ROOT" "$STATE")"
ROOT="$("$NODE" -e 'console.log(JSON.parse(process.argv[1]).install)' "$CANONICAL")"
STATE="$("$NODE" -e 'console.log(JSON.parse(process.argv[1]).state)' "$CANONICAL")"
for value in "$ROOT" "$STATE"; do
  [[ "$value" =~ ^/[A-Za-z0-9_./-]+$ ]] || { echo 'Canonical paths contain unsupported service-unit characters.' >&2; exit 1; }
done
install -d -o root -g root -m 0755 "$ROOT"
install -d -o "$RUN_AS" -g "$(id -gn "$RUN_AS")" -m 0700 "$STATE"
install -o root -g root -m 0644 "$SCRIPT_DIR/connector-release.mjs" "$ROOT/connector-release.mjs"
install -o root -g root -m 0644 "$TRUST" "$ROOT/trusted-release-key.pem"
RELEASE_ID="$("$NODE" "$ROOT/connector-release.mjs" stage "$ROOT" "$BUNDLE")"
"$NODE" "$ROOT/connector-release.mjs" activate "$ROOT" "$RELEASE_ID" "$STATE"
cat > "$ROOT/bm-connector.service" <<UNIT
[Unit]
Description=Business Management verified register connector
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=$RUN_AS
WorkingDirectory=$ROOT
ExecStart=$NODE $ROOT/connector-release.mjs run $ROOT $STATE
Restart=on-failure
RestartSec=15
TimeoutStopSec=60
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
ReadOnlyPaths=$ROOT
ReadWritePaths=$STATE
[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$ROOT/bm-connector.service"
echo 'Offline package prepared. Service registration, pairing and startup require the approved store commissioning step.'
