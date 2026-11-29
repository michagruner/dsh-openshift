# DSH on OpenShift — scalable deployment recipe

A concrete recipe for running [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) on OpenShift at organisation scale:

- **DshUser CRD + operator** for per-user provisioning (GitOps-friendly)
- **Scale-to-zero**: no running pod by default, spin-up on login, down after idle
- **Kong-only egress** with per-user identity, quotas and audit
- **AD/OIDC login** via portal + oauth2-proxy sidecar
- **PVC persistence** — sessions, credentials and settings survive restarts

## Laptop / local vLLM

For a standalone Docker Compose deployment without OpenShift, Keycloak, or Kong,
see [laptop-compose/README.md](laptop-compose/README.md). It starts the same DSH
web image with persistent home/workspace volumes and an OpenAI-compatible vLLM
route, using DSH's built-in launch-token authentication on host loopback.

## Architecture

```
Git (DshUser CRs) ─▶ ArgoCD ─▶ Operator ─▶ per-user objects
                                                │
Browser ─▶ Portal ─▶ OpenShift Route ─▶ User pod
                                    ┌────────────────────────┐
                                    │ oauth2-proxy → dsh     │
                                    │ egress sidecar → Kong │
                                    │ PVC: sessions + config │
                                    └──────────┬─────────────┘
                                               │ only Kong + DNS
                                               ▼
                                          Kong gateway
                                    (JWT, quotas, audit)
                                               ▼
                                    LLM APIs / MCP / services
```

## Apply order

1. **Namespace**: `manifests/00-project.yaml`
2. **Keycloak**: run `idp/keycloak-setup.sh` (realm, clients, per-user egress credentials)
3. **Secrets + ConfigMaps**: `manifests/01-secret-dsh-sso.yaml` through `manifests/03-configmaps.yaml`
4. **Kong**: install `kong/dsh-quota-plugin/`, then apply `kong/kong-scale-1000-users.yaml` (shared JWT validation + Redis dual quotas)
5. **CRD**: `scale/dshuser-crd.yaml`
6. **Operator**: build/push its image, deploy it (reconciles DshUser CRs → PVC, Secret, Deployment, Service, Route, Kong consumers)
7. **Portal**: `portal/deployment.yaml` + `portal/rbac.yaml` + `portal/route.yaml`
8. **NetworkPolicies**: `manifests/07-networkpolicies.yaml`
9. **GitOps**: `scale/argocd-applicationset.yaml` to sync DshUser CRs from Git

## What each file is for

| File | Purpose |
|---|---|
| `scale/dshuser-crd.yaml` | The DshUser CRD — one YAML file per user is the whole onboarding |
| `scale/operator.py` | kopf-based operator: reconciles CRs → all per-user objects |
| `scale/argocd-applicationset.yaml` | GitOps: pick up every DshUser CR from Git |
| `scale/idle-lifecycle.md` | Scale-to-zero design: ownership rules, activity signal, races |
| `scale/ONE-GROUP-RECIPE.md` | One AD group → portal login → per-user pod, uniform quota |
| `scale/README-scaling.md` | Scaling overview: layers, namespace topology, migration path |
| `manifests/*.yaml` | Per-user object templates (what the operator creates) |
| `dsh-image/` | DSH container image (Dockerfile, entrypoint, idler) |
| `egress-image/` | Egress sidecar (nginx→Kong with JWT injection, squid allowlist) |
| `kong/kong-scale-1000-users.yaml` | Kong at 1000 users: one shared credential, claim-based identity |
| `kong/kong.yaml` | Kong worked example (2 users, per-consumer credentials) |
| `kong/SCALE-1000-USERS.md` | What changes at organisation scale |
| `kong/ALL-APIS-THROUGH-KONG.md` | Routing all APIs through Kong + configurability table |
| `kong/dsh-quota-plugin/` | Kong request/token quotas, SSE settlement and status endpoint |
| `dsh-opencode-vllm/` | Pinned DSH provider fork with dual quota display |
| `VLLM-QUOTA.md` | vLLM quota deployment, policy, tests and acceptance checklist |
| `portal/portal.py` | OIDC login, lazy DshUser CR creation, launch-token handoff |
| `portal/rbac.yaml` | Portal ServiceAccount — the ONLY component with K8s API verbs |
| `idp/keycloak-setup.sh` | Keycloak realm + clients (oauth2-proxy, portal, per-user egress) |
| `dsh-config/cordis.patch.yml` | DSH provider config: all endpoints through the egress sidecar |
| `laptop-compose/` | Standalone local DSH + OpenAI-compatible vLLM example |
| `HARDENING.md` | Security review: what to delete, what to harden, residual risks |

## Key design decisions

- **The operator owns provisioning**; the portal only stamps `lastSeenAt` and scales up from zero.
- **Kong validates everyone with one shared credential** (realm key); per-user identity comes only from the validated `dsh-egress-<user>` `azp` claim.
- **The egress sidecar is the only path out** — nginx injects the JWT for reverse-proxied APIs; squid allowlists CONNECT for generic fetch.
- **NetworkPolicy, not the app, is the real boundary** — model-written scripts get no proxy variables by design.
- **PVCs are never owner-referenced** — deleting a user preserves their session history.

## Prerequisites

- OpenShift 4.x with OVN-Kubernetes
- Kong (OSS or Enterprise)
- Keycloak with AD LDAP federation
- A container registry for the images
