# Recipe: one AD group → portal login → per-user pod, uniform quota, ONE namespace

Your stated ideal scenario removes exactly the things that made per-team
namespaces attractive. The ~200 threshold is **not a hard rule** — it marks
where *per-user or per-team* configuration becomes painful inside one
namespace. With homogeneous configuration it does not apply:

| What varies per team/user? | In your scenario | Consequence |
|---|---|---|
| Quota per user/team | no — one quota, set once in Kong | no per-user Kong objects at all |
| RBAC per team | no — one portal SA does everything | nothing to partition |
| NetworkPolicy per team | no — identical for everyone | one pair of policies, namespace-wide |
| Storage/registry classes | no | no partitioning |

One namespace with ~1000 users × ~6 objects (PVC, egress Secret, Deployment,
Service, Route, Keycloak client secret) ≈ 6000 objects: technically fine for
etcd, the scheduler, and the console. Labels (`dsh.user=<slug>`) keep the
per-user ops (`oc logs`, delete, inspect) trivial.

## The AD-group gate (who may log in)

1. **Keycloak federates AD** (User federation → LDAP provider) **and syncs
   groups**: add a group mapper so the AD group `dsh-users` appears in
   tokens as a `groups` claim (Client scopes → dedicated scope → mapper type
   "Group Membership" → token claim name `groups`).
2. **oauth2-proxy enforces the group at every user pod** — belt:
   ```
   --allowed-group=dsh-users
   ```
   Anyone outside the AD group is refused before DSH ever sees a request.
3. **Portal enforces it too** (suspenders): after the token exchange, check
   the claim and refuse otherwise:
   ```python
   groups = claims.get("groups", [])
   if "dsh-users" not in groups:
       return HTMLResponse("not authorized", status_code=403)
   ```
4. **Provisioning stays lazy** — membership in the AD group needs no K8s
   object up front. On first login the portal ensures a DshUser CR exists:
   ```python
   try:
       custom.create_namespaced_custom_object(
           "dsh.example.com", "v1", NS, "dshusers",
           {"apiVersion": "dsh.example.com/v1", "kind": "DshUser",
            "metadata": {"name": slug}, "spec": {"routeHost": host, ...}})
   except ApiException as e:
       if e.status != 409: raise        # 409 = already onboarded
   ```
   The operator does the rest. (Portal RBAC grows by exactly one verb pair:
   create/get on `dshusers`.) A user removed from the AD group can no longer
   log in; their pod keeps running until you set `suspended: true` or the
   scale-to-zero policy expires idle users — decide that policy explicitly.
5. **Sync behavior**: AD group changes are picked up at next login (oauth2-proxy
   re-checks on its own session refresh; sessions expire per cookie TTL).

## The uniform quota (set ONCE in Kong, not per user)

With a single quota for everyone you need **no per-user Kong objects** — the
scaled shape from `kong-scale-1000-users.yaml` already is your steady state:

- **Validation**: one consumer credential (the realm key) covers all users.
- **Identity**: claims surface as `X-AD-User` (request-transformer), so logs
  attribute every call to the AD user for free.
- **Per-user counting with one shared limit** (recommended — one shared
  bucket would let a single busy user starve everyone):
  - *Kong Enterprise*: OIDC plugin binds the consumer from the claim
    (`consumer_claim: preferred_username`), `rate-limiting-advanced` counts
    `limit_by: consumer`. Kong auto-creates the ephemeral consumer per
    request — you never manage those rows.
  - *Kong OSS*: the `dsh-quota-plugin/` custom plugin counts per
    `preferred_username` in Redis; the limit lives in the plugin config.
- Changing the quota for everyone = edit one plugin config. Done.

## Scale-to-zero keeps the one-namespace model cheap

1000 CRs, most users idle: the operator runs `suspended` Deployments at 0
replicas; the portal's scale-up-on-login is one patch. Add a Reconcile/cron
that sets `suspended: true` after N idle days (PVC untouched — their history
survives). Concurrency cap: ResourceQuota on the namespace (pods count) is
your hard ceiling.

## When you genuinely outgrow ONE namespace

Revisit only if/when: quotas start differing per team, teams need their own
RBAC/admin boundaries, storage classes diverge, or the blast radius of one
shared NetworkPolicy/RBAC mistake becomes unacceptable. Then the per-team
pattern in README-scaling.md applies unchanged — nothing in the pod pattern
or the CR moves.
