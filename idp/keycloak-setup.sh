# Keycloak setup — concrete kcadm commands.
#
# Run against your Keycloak host (inside the keycloak container /bin, or with
# the kcadm CLI remotely). Realm name: dsh. The realm federates AD via its
# LDAP federation (Console: User federation -> Add LDAP providers -> Active
# Directory; map groups/claims as your org requires — this script does not
# touch federation since it is deployment-specific).
#
#   KEYCLOAK_URL=https://keycloak.apps.example.com
#   REALM=dsh
#   /opt/keycloak/bin/kcadm.sh config credentials \
#     --server "$KEYCLOAK_URL" --realm master --user admin --password '...'
#
set -euo pipefail

KEYCLOAK_URL="${KEYCLOAK_URL:-https://keycloak.apps.example.com}"
REALM="${REALM:-dsh}"
KC=/opt/keycloak/bin/kcadm.sh

# 1. Create the realm (skip if it exists).
"$KC" create realms -s realm="$REALM" -s enabled=true 2>/dev/null || \
  echo "realm $REALM exists"

# 2. Client for the shared oauth2-proxy sidecars (authorization-code flow,
#    one client, wildcard redirect across user routes).
"$KC" create clients -r "$REALM" \
  -s clientId=dsh-oauth2-proxy \
  -s enabled=true \
  -s protocol=openid-connect \
  -s publicClient=false \
  -s 'redirectUris=["https://dsh-*.apps.example.com/oauth2/callback", "https://portal-dsh.apps.example.com/callback"]' \
  -s 'webOrigins=["+"]' \
  -s standardFlowEnabled=true \
  -s directAccessGrantsEnabled=false
echo "oauth2-proxy client secret:"
"$KC" get clients -r "$REALM" -q clientId=dsh-oauth2-proxy \
  --fields id --format csv --noquotes | tail -1 | \
  xargs -I{} "$KC" get "clients/{}/client-secret" -r "$REALM"

# 3. Client for the portal itself (authorization-code flow for the portal's
#    own login page; the portal is also the OIDC relying party).
"$KC" create clients -r "$REALM" \
  -s clientId=dsh-portal \
  -s enabled=true \
  -s protocol=openid-connect \
  -s publicClient=false \
  -s 'redirectUris=["https://portal-dsh.apps.example.com/callback"]' \
  -s webOrigins='["+"]' \
  -s standardFlowEnabled=true
echo "portal client secret:"
"$KC" get clients -r "$REALM" -q clientId=dsh-portal \
  --fields id --format csv --noquotes | tail -1 | \
  xargs -I{} "$KC" get "clients/{}/client-secret" -r "$REALM"

# 4. Per-user egress client (client-credentials; the token becomes the
#    sidecar's KONG_JWT). One client per user — alice here.
"$KC" create clients -r "$REALM" \
  -s clientId=dsh-egress-alice \
  -s enabled=true \
  -s protocol=openid-connect \
  -s publicClient=false \
  -s serviceAccountsEnabled=true \
  -s standardFlowEnabled=false
echo "egress client secret for alice:"
"$KC" get clients -r "$REALM" -q clientId=dsh-egress-alice \
  --fields id --format csv --noquotes | tail -1 | \
  xargs -I{} "$KC" get "clients/{}/client-secret" -r "$REALM"

# 5. Realm keys (for Kong's jwt plugin consumer credential):
echo "Realm RS256 public key/cert for Kong (kid: dsh-realm-key-1):"
"$KC" get keys -r "$REALM" | grep -A3 RS256 || true
# Put the public key into kong/kong.yaml's rsa_public_key block.
