# Scaling the control plane to 1000 users

The pod pattern itself (3 containers, PVC, Kong-only egress) does not change at
1000 users. What has to change is **who owns the desired state and who
reconciles it**. The three unscaled practices — one namespace, console-typed
objects, hand-edited Kong config — are replaced by one mechanism: a small
**DshUser operator** plus **GitOps**, with the portal shrinking to a thin
identity front end.

## The four layers

```
Layer 1  Desired state      DshUser CRs in Git (one file per user)
Layer 2  GitOps             OpenShift GitOps (ArgoCD) applies CRs per team namespace
Layer 3  Operator           reconciles CR -> PVC, Secret, Deployment, Service,
                            Route, KongConsumer/KongPlugin (idempotent, self-healing)
Layer 4  Portal (thin)      OIDC login + "open my workspace" (scale-up + launch
                            token read). No create/update verbs anymore.
```

Everything the console used to be typed into becomes an object the operator
owns; everything drift-prone becomes reconciled.

### Layer 1 — desired state: the DshUser CR

One YAML file per user in Git (see `dshuser-crd.yaml`):

```yaml
apiVersion: dsh.example.com/v1
kind: DshUser
metadata:
  name: alice
  namespace: team-platform          # per-TEAM namespace (10–50 users each)
spec:
  displayName: Alice Example
  storageSize: 20Gi
  quotaPerHour: 5000                # LLM calls/hour (Kong quota plugin)
  suspended: false                  # true -> operator scales to 0 replicas
  routeHost: dsh-alice.apps.example.com
```

~1000 users ≈ 9 objects each (CR, PVC, Secret, Deployment, Service, Route,
KongConsumer, 1–2 plugin objects) ≈ ~9k objects total — well within etcd's
comfort zone; the point is that nobody ever touches them by hand again.

### Layer 2 — namespace topology (the decision behind "per-team namespaces")

| Option | Namespace count | Verdict |
|---|---|---|
| One namespace for all | 1 | **fine when config is homogeneous** (one AD group, one uniform quota — see ONE-GROUP-RECIPE.md); painful only once per-user/per-team config diverges (~200 is a comfort threshold, not a limit) |
| **Per-team namespace** | 100–200 (10–50 users each) | recommended once quotas, RBAC or NetworkPolicies start differing per team: isolation is namespace-wide, quotas per team, RBAC per team admin |
| Per-user namespace | ~1000 | only if Tier-B token issuance (SA-bound identity) is required or teams are legally separate; 1000 namespaces work technically but multiply RBAC/quota administration |

The shared baseline (both NetworkPolicies, ResourceQuota) is a Helm chart or
plain manifest applied **once per namespace** by GitOps — not per user.

### Layer 3 — the operator (see `operator-skeleton.py`)

A kopf-based reconciler watches DshUser CRs and ensures, per user:

- **PVC** `pvc-dsh-<user>` — created once; size grows with `spec.storageSize`.
  Deliberately **not** owner-referenced to the CR: deleting a user must not
  garbage-collect their session history (deck invariant). Archival policy is
  explicit.
- **Secret** `dsh-egress-jwt-<user>` — the operator calls the Keycloak Admin
  API (idempotent, credential from its own Secret) to create the per-user
  egress client and stores the client secret (Tier A) — the sidecar then
  exchanges it at boot, so no long-lived tokens sit in Secrets.
- **Deployment / Service / Route** — from the same manifests as
  `manifests/05-06-08*.yaml`, parameterized by the CR; `suspended: true`
  scales to 0 instead of deleting. Owner-referenced: removing the CR
  garbage-collects the pod objects (after PVC archival).
- **Kong objects** — with the **Kong Ingress Controller (KIC)** this is just
  two more CRs (`KongConsumer` + `KongPlugin`), so the operator stays inside
  Kubernetes and there is **no Admin API and no declarative YAML file left**:
  per-user consumers for quota binding are created only for users with
  `quotaPerHour` set, and the shared realm-key consumer exists exactly once.

Reconciliation is what makes it scale-safe: pod deleted → recreated; PVC
missing → flagged; someone hand-tweaked the Deployment in the console →
reverted on the next sync; stale ReplicaSet → gone (Recreate strategy is in
the template, not in muscle memory).

### Layer 4 — the portal, thinned

The portal keeps only OIDC login, the "open my workspace" deep-link, and the
scale-up-from-suspended verb. It loses all create/update RBAC (the operator
does provisioning); its Role shrinks to pods/log + reading DshUser status.
For Tier B identity issuance, this is also where the per-pod token endpoint
lives (kong/SCALE-1000-USERS.md).

## Sizing notes at 1000 users

- **Kong**: the scaled shape (one realm credential + claim-based quotas)
  keeps Kong config small regardless of user count.
- **Keycloak**: 1000 service-account clients is unproblematic; creation is
  idempotent operator work.
- **Storage**: 1000 RWO PVCs is a Ceph-class backend question, not a
  Kubernetes one; schedule volume snapshots per namespace.
- **Nodes/cluster**: 1000 pods × 3 containers — size with the resource
  requests (0.35 core / 0.6 Gi requests per pod baseline) and rely on the
  cluster autoscaler; ResourceQuota per team namespace caps runaway teams.
- **Portal/scale-from-zero**: with `suspended` CRs, the scale-up is one RBAC
  patch — cheap and stateless; run 2 portal replicas behind one Route.

## Migration path from the worked example

1. Apply CRD + operator (it adopts existing users by name if their objects
   already exist — kopf handlers must be written to tolerate "already there",
   which the skeleton does via ensure-semantics).
2. Move shared baseline (NetworkPolicies) into the per-namespace chart.
3. Add `DshUser` CRs to Git per team; delete nothing by hand; let the
   operator adopt, then remove console access for user pods.
