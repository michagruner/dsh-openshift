# nginx + squid in one container (see Dockerfile):
#   port 3128  nginx  reverse path to Kong, injects Authorization: Bearer JWT
#   port 3129  squid  CONNECT allowlist for DSH's HTTPS_PROXY (generic fetch)
set -eu

: "${KONG_UPSTREAM_HOST:?KONG_UPSTREAM_HOST required (e.g. kong.kong.svc.cluster.local:8443)}"
: "${KONG_JWT:?KONG_JWT required (per-user credential, from the egress Secret)}"
export KONG_UPSTREAM_HOST KONG_JWT

# Render nginx config with literals; fail fast if the CA chain is unreadable.
envsubst '${KONG_UPSTREAM_HOST} ${KONG_JWT}' \
  < /etc/nginx/templates/nginx.conf.template > /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf

nginx -c /tmp/nginx.conf -g 'daemon off;' &
NGINX_PID=$!
trap 'kill "$NGINX_PID" 2>/dev/null || true' TERM

# squid in the foreground as PID 1: it dies -> container dies -> pod restarts.
exec squid -N -f /etc/squid/squid.conf
