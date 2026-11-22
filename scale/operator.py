#!/usr/bin/env python3
"""DshUser operator skeleton (kopf-based).

Reconciles one DshUser CR into the per-user objects (PVC, Secret,
Deployment, Service, Route, Kong CRs). All ensures are idempotent, so the
operator both provisions and continuously repairs (drift, deleted pods,
stale ReplicaSets). PVC is deliberately NOT owner-referenced: deleting a
user must not delete their session history.

Run in-cluster:
    kopf run operator.py --namespace team-platform   (per-namespace) 
or cluster-wide with RBAC for dshusers + the object kinds below.

Image: FROM python:3.12-slim && pip install kopf kubernetes && kopf run /operator.py
"""
import copy
import json
import os
import threading
import time
from datetime import datetime, timezone

import kopf
import kubernetes
import yaml

GROUP, VERSION, PLURAL = "dsh.example.com", "v1", "dshusers"
DSH_IMAGE = os.environ.get("DSH_IMAGE", "registry.example.com/dsh/dsh-web:0.2.2")
EGRESS_IMAGE = os.environ.get("EGRESS_IMAGE", "registry.example.com/dsh/egress:1.0")
OAUTH_IMAGE = "quay.io/oauth2-proxy/oauth2-proxy:v7.6.0"
ISSUER = os.environ.get("KEYCLOAK_ISSUER", "https://keycloak.apps.example.com/realms/dsh")
KONG_HOST = os.environ.get("KONG_UPSTREAM_HOST", "kong.kong.svc.cluster.local:8443")
REALM_KID = os.environ.get("REALM_KID", "dsh-realm-key-1")
WARM_POOL_SIZE = int(os.environ.get("WARM_POOL_SIZE", "0"))          # 0 = off
WARM_MAX_AGE_HOURS = float(os.environ.get("WARM_MAX_AGE_HOURS", "12"))

_apis = kubernetes.client.ApiClient()
core = kubernetes.client.CoreV1Api()
apps = kubernetes.client.AppsV1Api()
custom = kubernetes.client.CustomObjectsApi()

# The pod template is the manifests/05-deployment.yaml, parameterized by user.
TEMPLATE_DEPLOY = {  # abridged: load the full template from a ConfigMap in prod
    "apiVersion": "apps/v1", "kind": "Deployment",
    "spec": {"replicas": 1, "strategy": {"type": "Recreate"},
             "selector": {"matchLabels": {}},
             "template": {"metadata": {"labels": {}}, "spec": {
                 "automountServiceAccountToken": False,
                 "containers": [  # oauth2-proxy / dsh / egress — see manifests/05
                 ],
                 "volumes": []}}}}
# (Keep the real template in a ConfigMap and load it: TEMPLATE_FROM_CM)


def ensure(api_create, api_read, api_replace, body, name, ns):
    """Idempotent create-or-replace (server-side apply is an alternative)."""
    try:
        api_read(name, ns)
    except kubernetes.client.ApiException as e:
        if e.status == 404:
            api_create(ns, body)
            return "created"
        raise
    api_replace(name, ns, body)
    return "updated"


@kopf.on.create(GROUP, VERSION, PLURAL)
@kopf.on.update(GROUP, VERSION, PLURAL)
@kopf.on.resume(GROUP, VERSION, PLURAL)
def reconcile(spec, meta, namespace, name, uid, patch, logger, **_):
    user = name
    host = spec["routeHost"]
    suspended = bool(spec.get("suspended"))
    size = spec.get("storageSize", "20Gi")

    # 1. PVC — NOT owner-referenced (session history outlives the user).
    try:
        core.read_namespaced_persistent_volume_claim(f"pvc-dsh-{user}", namespace)
    except kubernetes.client.ApiException as e:
        if e.status == 404:
            core.create_namespaced_persistent_volume_claim(namespace, {
                "apiVersion": "v1", "kind": "PersistentVolumeClaim",
                "metadata": {"name": f"pvc-dsh-{user}", "namespace": namespace,
                             "labels": {"dsh.user": user}},
                "spec": {"accessModes": ["ReadWriteOnce"],
                         "resources": {"requests": {"storage": size}}}})
        else:
            raise

    # 2. Per-user egress credential: Keycloak client via Admin API (Tier A).
    ensure_keycloak_egress_client(user)   # idempotent; TODO: real kcadm/Admin call
    kopf.adopt({"apiVersion": "v1", "kind": "Secret",
                "metadata": {"name": f"dsh-egress-jwt-{user}"},
                "stringData": {"client_id": f"dsh-egress-{user}",
                               # sidecar exchanges at boot; never store a token
                               "client_secret": "<from-keycloak-admin-api>"}},
               owner=meta)

    # 3. Deployment. Ownership model (see scale/idle-lifecycle.md):
    #    - created with replicas: 0 — nothing runs until the portal scales up
    #    - 'suspended: true' forces 0 permanently
    #    - otherwise the operator PRESERVES the current replica count: the
    #      portal owns scale-up and the idle timer owns scale-down.
    user_dep = f"dsh-{user}"
    existed, current_replicas = False, None
    try:
        existing = apps.read_namespaced_deployment(user_dep, namespace)
        existed, current_replicas = True, existing.spec.replicas
    except kubernetes.client.ApiException as e:
        if e.status != 404:
            raise
    if suspended:
        replicas = 0
    elif current_replicas is not None:
        replicas = current_replicas      # never fight portal/idler
    else:
        replicas = 0                     # create-at-zero
    dep = copy.deepcopy(TEMPLATE_DEPLOY)
    dep["metadata"] = {"name": user_dep, "namespace": namespace}
    dep["spec"]["replicas"] = replicas
    dep["spec"]["selector"]["matchLabels"] = {"dsh.user": user}
    dep["spec"]["template"]["metadata"] = {"labels": {"dsh.user": user, "app": "dsh"}}
    ensure(apps.create_namespaced_deployment,
           apps.read_namespaced_deployment, apps.replace_namespaced_deployment,
           dep, user_dep, namespace)

    # 4. Service + Route (host from spec).
    ensure(core.create_namespaced_service, core.read_namespaced_service,
           core.replace_namespaced_service,
           {"apiVersion": "v1", "kind": "Service",
            "metadata": {"name": f"dsh-{user}"},
            "spec": {"selector": {"dsh.user": user},
                     "ports": [{"port": 8080, "targetPort": 8080}]}},
           f"dsh-{user}", namespace)
    # TODO Route: use route.openshift.io/v1 via the dynamic client, same
    # ensure() pattern (host=spec.routeHost, service dsh-<user>, TLS edge).

    # 5. Kong (KIC CRs) — only when a per-user quota is requested.
    if spec.get("quotaPerHour", 0) > 0:
        ensure_kong_objects(user, spec["quotaPerHour"], namespace)

    patch.status["phase"] = ("Suspended" if suspended
                             else "IdleScaled" if (existed and not replicas)
                             else "Ready" if existed else "Provisioning")
    return {"user": user, "suspended": suspended, "host": host,
            "replicas": replicas}


# ── Idle scale-down (scale/idle-lifecycle.md) ────────────────────────────────
def _read_idler_state(pod, ns):
    """One exec cat per running pod per minute; suspended users cost nothing."""
    try:
        out = core.connect_get_namespaced_pod_exec(
            pod, ns, container="dsh",
            command=["/bin/sh", "-c",
                     "cat /data/dsh/.idler-state 2>/dev/null || echo '{}'"])
        return json.loads(out.strip() or "{}")
    except Exception:
        return {}   # no signal -> never scale on missing data


# ── Replica policy: ONE decision-maker (idle rule + optional warm pool) ──────
# scale/idle-lifecycle.md: the operator owns idle scale-down, the pool manager
# owns warm scale-up, the portal owns login scale-up, suspend is permanent.
# A single namespace-wide loop decides everything, so the rules cannot fight.

def _parse_ts(s):
    if not s:
        return 0.0
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _scale(user, ns, current, desired):
    if current != desired:
        apps.patch_namespaced_deployment_scale(
            f"dsh-{user}", ns, {"spec": {"replicas": desired}})
        return True
    return False


def _pool_tick():
    crs = custom.list_namespaced_custom_object(
        GROUP, VERSION, NAMESPACE, PLURAL).get("items", [])
    now = time.time()
    ranked = sorted(
        (((_parse_ts((cr.get("status") or {}).get("lastSeenAt")),
          cr["metadata"]["name"]))
         for cr in crs if not (cr.get("spec") or {}).get("suspended")),
        reverse=True)
    warm = {name for seen, name in ranked[:WARM_POOL_SIZE]
            if now - seen <= WARM_MAX_AGE_HOURS * 3600}
    for cr in crs:
        user = cr["metadata"]["name"]
        spec = cr.get("spec") or {}
        try:
            dep = apps.read_namespaced_deployment(f"dsh-{user}", NAMESPACE)
        except kubernetes.client.ApiException as e:
            if e.status == 404:
                continue
            raise
        current = dep.spec.replicas or 0
        if spec.get("suspended"):
            desired = 0
        elif user in warm:
            desired = 1
        elif current == 0:
            desired = 0                       # stays down until portal login
        else:
            state = _read_idler_state_by_dep(dep, NAMESPACE, user)
            open_streams = state.get("open")
            last = state.get("last")
            if open_streams is None or last is None or open_streams > 0:
                desired = current             # no signal / active: leave alone
            elif time.time() * 1000 - last < int(
                    spec.get("idleTimeoutMinutes", 30)) * 60_000:
                desired = current             # within the quiet window
            else:
                desired = 0                   # idle timeout reached
        if _scale(user, NAMESPACE, current, desired):
            kopf.logger.info("pool: dsh-%s replicas -> %d", user, desired)
            _patch_phase(user, "IdleScaled" if desired == 0 else "Ready")


def _read_idler_state_by_dep(dep, ns, user):
    pods = core.list_namespaced_pod(ns, label_selector=f"dsh.user={user}")
    running = [p for p in pods.items if p.status.phase == "Running"]
    return _read_idler_state(running[0].metadata.name, ns) if running else {}


def _patch_phase(user, phase):
    try:
        custom.patch_namespaced_custom_object_status(
            GROUP, VERSION, NAMESPACE, PLURAL, user, {"status": {"phase": phase}})
    except kubernetes.client.ApiException:
        pass


@kopf.on.startup()
def start_pool_manager(settings, logger, **_):
    # Runs always: with WARM_POOL_SIZE=0 it is the plain 30-min idle scaler;
    # with a pool size it additionally pre-warms the hottest users.
    threading.Thread(target=_pool_loop, daemon=True).start()


def _pool_loop():
    while True:
        try:
            _pool_tick()
        except Exception as e:
            kopf.logger.warning("pool tick failed: %s", e)
        time.sleep(60)


def ensure_keycloak_egress_client(user):
    """Idempotent Keycloak client creation (Tier A).
    Admin API: GET /admin/realms/dsh/clients?clientId=dsh-egress-<user>;
    POST if missing; GET /.../client-secret for the secret. Credential lives
    in the operator's own Secret. TODO: implement with requests."""
    return None


def ensure_kong_objects(user, quota, ns):
    """Kong Ingress Controller CRs — no Admin API, no declarative file.
    Consumer binds from the claim in the scaled shape; per-user consumer +
    plugin exist only when a quota is set."""
    consumer = {
        "apiVersion": "configuration.konghq.com/v1", "kind": "KongConsumer",
        "metadata": {"name": f"dsh-{user}", "namespace": ns,
                     "annotations": {"kubernetes.io/ingress.class": "kong"}},
        "username": f"dsh-{user}", "custom_id": user,
    }
    plugin = {
        "apiVersion": "configuration.konghq.com/v1", "kind": "KongPlugin",
        "metadata": {"name": f"dsh-quota-{user}", "namespace": ns},
        "plugin": "rate-limiting-advanced",
        "config": {"limit": [quota], "window_size": [3600],
                   "window_type": "sliding", "limit_by": "consumer",
                   "namespace": "dsh-quotas"},
    }
    # KIC reads these CRs; apply via the dynamic client:
    for body, plural in ((consumer, "kongconsumers"), (plugin, "kongplugins")):
        try:
            custom.get_namespaced_custom_object("configuration.konghq.com", "v1", ns, plural, body["metadata"]["name"])
        except kubernetes.client.ApiException as e:
            if e.status == 404:
                custom.create_namespaced_custom_object("configuration.konghq.com", "v1", ns, plural, body)
            else:
                raise
        else:
            custom.replace_namespaced_custom_object("configuration.konghq.com", "v1", ns, plural, body["metadata"]["name"], body)


@kopf.on.delete(GROUP, VERSION, PLURAL)
def delete(spec, meta, namespace, name, **_):
    # Owner references garbage-collect Deployment/Service/Route/Kong CRs.
    # The PVC is intentionally left behind: archive snapshots first, then a
    # human (or an archival job) removes pvc-dsh-<name>.
    kopf.info(f"PVC pvc-dsh-{name} retained for archival", reason="PvcRetained")
