#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
head_arg=()
if test "${1:-}" = "--head"; then head_arg=(--head); shift; fi
path="${1:-/api/health}"
[[ "$path" == /* ]] || { echo "Path must begin with /." >&2; exit 1; }
host="$(env_value "$DEPLOYMENT_FILE" STAGING_HOST)"
port="$(env_value "$DEPLOYMENT_FILE" BM_HTTPS_PORT)"
bind="$(env_value "$DEPLOYMENT_FILE" BM_HTTPS_BIND)"
curl_args=(--fail --silent --show-error --max-time 10 "${head_arg[@]}")
if [[ "$host" == *.test ]]; then
  test "$bind" = "127.0.0.1" || { echo "QA TLS must bind to loopback." >&2; exit 1; }
  ca_file="$(mktemp)"
  cleanup() { rm -f -- "$ca_file"; }
  trap cleanup EXIT INT TERM
  compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$ca_file"
  curl_args+=(--cacert "$ca_file" --resolve "$host:$port:127.0.0.1")
fi
curl "${curl_args[@]}" "https://$host:$port$path"
