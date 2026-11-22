# Kong Enterprise variant — OpenID Connect plugin instead of `jwt`.
#
# With the OIDC plugin, Kong validates the bearer token issued by Keycloak
# directly (no per-consumer public key management) and exposes the AD-backed
# claims (preferred_username) in its access logs / headers.
#
# Replace the route's `jwt` plugin with:
plugins:
  - name: openid-connect
    route: r-llm-openai
    config:
      # Bearer tokens only (client-credentials tokens from the egress clients)
      auth_methods:
        - bearer
      issuer: https://keycloak.apps.example.com/realms/dsh/.well-known/openid-configuration
      verify_parameters: true
      # Discovery fetches JWKS from the issuer; ensure Kong can reach Keycloak
      # (egress policy of the Kong namespace).
      # Per-user mapping: tokens carry sub = service-account-<client>, and with
      # a protocol mapper the AD username; use 'preferred_username' in
      # rate-limiting-advanced (limit_by: consumer) after binding the consumer
      # by claim:
      consumer_by: [username, custom_id]
      consumer_claim: preferred_username

# Then per-user quota:
#   - name: rate-limiting-advanced
#     route: r-llm-openai
#     config:
#       limit: [5000]
#       window_size: [3600]
#       window_type: sliding
#       limit_by: consumer
#       namespace: dsh-quotas

# Matching Kong consumers are still needed for quota binding; the portal
# creates consumer dsh-<user> at provisioning (see kong.yaml).
