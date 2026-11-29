#!/bin/sh
# DSH web-profile entrypoint for the per-user OpenShift pod.
# Bind loopback only: the oauth2-proxy sidecar (same pod) is the only front.
set -eu

export HOME="${DSH_HOME:-/data/dsh}"
export DSH_HOME="${DSH_HOME:-/data/dsh}"
export DSH_TELEMETRY_MODE="${DSH_TELEMETRY_MODE:-DISABLED}"

# Generic HTTP (web search/fetch, MCP over HTTP) exits via the squid sidecar.
# Keep the URL credential-free; loopback is always direct by design, so the
# nginx (3128) and squid (3129) sidecar ports need no NO_PROXY entry here —
# but child tools (git, curl) honor NO_PROXY, so spell the in-cluster names out.
export HTTP_PROXY="${HTTP_PROXY:-http://127.0.0.1:3129}"
export HTTPS_PROXY="${HTTPS_PROXY:-http://127.0.0.1:3129}"
export NO_PROXY="${NO_PROXY:-localhost,127.0.0.1,::1,.svc,.cluster.local}"

: "${DSH_TRUSTED_HOST:?DSH_TRUSTED_HOST must be set to the browser-facing Route host}"

mkdir -p "$DSH_HOME/profiles/web" /data/workspace

# First boot: render the provider configuration into the PVC if it has none.
# The PVC copy is authoritative afterwards; edits in Settings -> Models write it.
if [ ! -f "$DSH_HOME/profiles/web/cordis.patch.yml" ] \
   && [ -f /opt/dsh-bootstrap/cordis.patch.yml ]; then
  cp /opt/dsh-bootstrap/cordis.patch.yml "$DSH_HOME/profiles/web/cordis.patch.yml"
fi

# Activity-tracking reverse proxy in the request path:
#   oauth2-proxy -> idler :3081 -> dsh :3080
# It records requests/open streams to $DSH_HOME/.idler-state (on the PVC);
# the operator's idle timer scales this pod to zero after quiet time.
node /opt/dsh-idler/idler.js &
IDLER_PID=$!
trap 'kill "$IDLER_PID" 2>/dev/null || true' TERM

set -- dsh --profile web --no-open \
  --host 127.0.0.1 \
  --port "${DSH_PORT:-3080}" \
  --trusted-host "$DSH_TRUSTED_HOST" \
  --public-url "https://${DSH_TRUSTED_HOST}/"
if [ -f /opt/dsh-bootstrap/vllm.patch.yml ]; then
  # Managed overlay: quota endpoint, branding and transport policy are not
  # user-editable, while unrelated PVC settings remain intact.
  set -- "$@" --patch /opt/dsh-bootstrap/vllm.patch.yml
fi
exec "$@"
# Notes:
# - Startup prints the launch-token URL ('dsh web: https://...?token=...').
#   The portal reads it from the pod log on every start — a restart mints a
#   fresh token. (printUrl: false would suppress it; we need it.)
# - The listener serves plain HTTP because it is pod-private; the Route
#   terminates TLS on the external leg.
