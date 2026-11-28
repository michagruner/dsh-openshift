#!/bin/sh
# Laptop entrypoint. Unlike the OpenShift entrypoint, there is no in-pod
# oauth2-proxy/idler/egress sidecar: DSH's launch token + signed cookie are the
# authentication boundary, and model traffic goes directly to vLLM.
set -eu

export HOME="${DSH_HOME:-/data/dsh}"
export DSH_HOME="${DSH_HOME:-/data/dsh}"
export DSH_TELEMETRY_MODE="${DSH_TELEMETRY_MODE:-DISABLED}"

# Do not inherit a workstation proxy for this local, direct-to-vLLM example.
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

: "${DSH_TRUSTED_HOST:?DSH_TRUSTED_HOST must be the browser authority, e.g. localhost:3080}"
: "${VLLM_BASE_URL:?VLLM_BASE_URL must include the OpenAI API root, usually /v1}"
: "${VLLM_API_KEY:?VLLM_API_KEY is required even when vLLM uses a placeholder key}"
: "${VLLM_MODEL:?VLLM_MODEL must match the model id served by vLLM}"

case "$DSH_TRUSTED_HOST" in
  *://*|*/*)
    echo "DSH_TRUSTED_HOST must be a host[:port], not a URL or path" >&2
    exit 1
    ;;
esac

mkdir -p "$DSH_HOME/profiles/web" /data/workspace

# Same first-boot rule as the OpenShift image: the PVC/volume copy becomes
# authoritative, so later Settings -> Models edits are never overwritten.
target="$DSH_HOME/profiles/web/cordis.patch.yml"
if [ ! -f "$target" ]; then
  tmp="$target.tmp.$$"
  if node /opt/dsh-laptop/render-config.js > "$tmp"; then
    chmod 0600 "$tmp"
    mv "$tmp" "$target"
  else
    rm -f "$tmp"
    exit 1
  fi
fi

# Docker publishes container ports through NAT, which cannot reach a process
# bound only to container loopback. DSH accepts one concrete local interface
# address (but deliberately rejects 0.0.0.0/::), so select the first IPv4 one.
BIND_HOST="${DSH_BIND_HOST:-$(node -e '
  const os = require("node:os");
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (!address.internal && address.family === "IPv4") {
        process.stdout.write(address.address);
        process.exit(0);
      }
    }
  }
  process.exit(1);
')}"

case "$BIND_HOST" in
  ""|0.0.0.0|"::"|"[::]")
    echo "Could not select a concrete non-loopback container IPv4 address" >&2
    exit 1
    ;;
esac

echo "dsh laptop: binding ${BIND_HOST}:3080; browser authority ${DSH_TRUSTED_HOST}"

exec dsh --profile web --no-open \
  --host "$BIND_HOST" \
  --port 3080 \
  --trusted-host "$DSH_TRUSTED_HOST" \
  --public-url "http://${DSH_TRUSTED_HOST}/"
