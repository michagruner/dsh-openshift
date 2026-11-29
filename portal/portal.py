#!/usr/bin/env python3
"""DSH onboarding portal.

Responsibilities (deck slide 13):
  * OIDC login against Keycloak (federating AD) — the user identity never
    touches the user pods; oauth2-proxy holds the DSH browser session.
  * Provisioning on first login: PVC, Deployment, Service, Route from
    templates (this example shows scale-up + launch-token handoff; the
    template copy logic is the same Kubernetes API pattern).
  * Launch-token handoff: read the pod log, extract the printed
    'dsh web: https://...?token=...' URL, deep-link the browser there.
  * The portal's ServiceAccount is the ONLY component with K8s API verbs.

Run:  uvicorn portal:app --host 0.0.0.0 --port 8000
"""
import os
import re
import time
import secrets
import base64
import hashlib
from datetime import datetime, timezone

import requests
from fastapi import FastAPI, Request
from fastapi.responses import RedirectResponse, HTMLResponse
from itsdangerous import URLSafeTimedSerializer
from kubernetes import client as k8s
from kubernetes import config as k8s_config

# ── configuration ────────────────────────────────────────────────────────────
KEYCLOAK_ISSUER = os.environ["KEYCLOAK_ISSUER"]        # .../realms/dsh
PORTAL_CLIENT_ID = os.environ["PORTAL_CLIENT_ID"]      # dsh-portal
PORTAL_CLIENT_SECRET = os.environ["PORTAL_CLIENT_SECRET"]
PORTAL_URL = os.environ["PORTAL_URL"]                  # https://portal-dsh.apps.example.com
DSH_ROUTE_TEMPLATE = os.environ.get(                   # per-user Route host
    "DSH_ROUTE_TEMPLATE", "dsh-{user}.apps.example.com")
NAMESPACE = os.environ.get("DSH_NAMESPACE", "dsh-apps")
SESSION_TTL = int(os.environ.get("PORTAL_SESSION_TTL", "43200"))  # 12 h
PORTAL_SECRET_KEY = os.environ["PORTAL_SECRET_KEY"]    # session signing key

OIDC_AUTH = KEYCLOAK_ISSUER.rstrip("/") + "/protocol/openid-connect/auth"
OIDC_TOKEN = KEYCLOAK_ISSUER.rstrip("/") + "/protocol/openid-connect/token"
OPENID_CFG = requests.get(KEYCLOAK_ISSUER.rstrip("/") + "/.well-known/openid-configuration",
                          timeout=10).json()

app = FastAPI(title="DSH onboarding portal")
_serializer = URLSafeTimedSerializer(PORTAL_SECRET_KEY, salt="portal-session")
_state_keys: dict[str, str] = {}   # state -> PKCE verifier for the code flow

# Corporate-styled landing page (brand-web/). Served under /portal; logged-in
# users are redirected there. Copy brand-web/ into the portal image next to portal.py.
try:
    from fastapi.staticfiles import StaticFiles
    _brand_dir = os.environ.get("BRAND_WEB_DIR", "/srv/brand-web")
    if os.path.isdir(_brand_dir):
        app.mount("/portal", StaticFiles(directory=_brand_dir, html=True),
                  name="brand-portal")
except Exception:   # static dir absent: the simple index below still works
    pass


def k8s_clients():
    k8s_config.load_incluster_config()   # portal runs in-cluster with its SA
    return (k8s.CoreV1Api(), k8s.AppsV1Api(), k8s.CustomObjectsApi())


def session_cookie(resp: RedirectResponse, user: str, email: str, subject: str) -> RedirectResponse:
    resp.set_cookie("portal_session", _serializer.dumps(
        {"user": user, "email": email, "subject": subject}),
        max_age=SESSION_TTL, httponly=True, secure=True,
        samesite="lax", path="/")
    return resp


def current_identity(request: Request) -> dict | None:
    token = request.cookies.get("portal_session")
    if not token:
        return None
    try:
        value = _serializer.loads(token, max_age=SESSION_TTL)
        return value if isinstance(value, dict) else None
    except Exception:
        return None


def current_user(request: Request) -> str | None:
    identity = current_identity(request)
    return identity.get("user") if identity else None


def workspace_key(username: str, subject: str, email: str) -> str:
    """DNS-safe key; add a stable subject hash only on an ownership collision."""
    from kubernetes import client as k8s
    from kubernetes import config as k8s_config
    base = re.sub(r"[^a-z0-9-]+", "-", username.split("@")[0].lower()).strip("-")[:48] or "user"
    candidate = base
    try:
        k8s_config.load_incluster_config()
        custom = k8s.CustomObjectsApi()
        existing = custom.get_namespaced_custom_object(
            "dsh.example.com", "v1", NAMESPACE, "dshusers", candidate)
        spec = existing.get("spec", {})
        owner_subject, owner_email = spec.get("ownerSubject"), spec.get("ownerEmail")
        collision = ((owner_subject and owner_subject != subject)
                     or (owner_email and owner_email.lower() != email.lower())
                     or not (owner_subject or owner_email))
        if collision:
            digest = hashlib.sha256(subject.encode()).hexdigest()[:10]
            candidate = f"{base}-{digest}"
    except k8s.ApiException as e:
        if e.status != 404:
            raise
    except k8s_config.ConfigException:
        pass
    return candidate


def launch_token_url(user: str, owner_email: str, owner_subject: str,
                     timeout_s: int = 90) -> str:
    """Scale the user's Deployment up, then extract the printed startup URL.

    This is the spin-up-on-login step of the idle lifecycle
    (scale/idle-lifecycle.md): the operator creates the Deployment at 0
    replicas; only this call ever scales it to 1 while not suspended.
    """
    core, apps, custom = k8s_clients()
    deploy = f"dsh-{user}"
    # Suspended users are not woken: check the CR first (RBAC: get dshusers).
    try:
        cr = custom.get_namespaced_custom_object(
            "dsh.example.com", "v1", NAMESPACE, "dshusers", user)
        if cr.get("spec", {}).get("suspended"):
            raise PermissionError("workspace suspended")
    except kubernetes.client.ApiException as e:
        if e.status != 404:
            raise
        # CR missing (first login outside the portal's lazy-provisioning
        # path): create it here — see scale/ONE-GROUP-RECIPE.md.
        custom.create_namespaced_custom_object(
            "dsh.example.com", "v1", NAMESPACE, "dshusers",
            {"apiVersion": "dsh.example.com/v1", "kind": "DshUser",
             "metadata": {"name": user, "namespace": NAMESPACE},
             "spec": {"routeHost": DSH_ROUTE_TEMPLATE.format(user=user),
                      "ownerEmail": owner_email, "ownerSubject": owner_subject}})
    else:
        # Repair older CRs before waking the pod; the operator fails closed if
        # ownerEmail is absent because it drives the Route allowlist.
        custom.patch_namespaced_custom_object(
            "dsh.example.com", "v1", NAMESPACE, "dshusers", user,
            {"spec": {"ownerEmail": owner_email, "ownerSubject": owner_subject}})
    # Stamp lastSeenAt — the operator's warm pool ranks users by it
    # (scale/idle-lifecycle.md, "Warm pool"). Cheapest cross-user signal.
    custom.patch_namespaced_custom_object_status(
        "dsh.example.com", "v1", NAMESPACE, "dshusers", user,
        {"status": {"lastSeenAt": datetime.now(timezone.utc).isoformat()}})
    apps.patch_namespaced_deployment_scale(
        deploy, NAMESPACE, {"spec": {"replicas": 1}})
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        pods = core.list_namespaced_pod(
            NAMESPACE, label_selector=f"dsh.user={user}")
        ready = [p for p in pods.items
                 if p.status.phase == "Running"
                 and any(c.status.ready for c in (p.status.container_statuses or [])
                         if c.name == "oauth2-proxy")]
        if ready:
            pod = ready[0].metadata.name
            log = core.read_namespaced_pod_log(pod, NAMESPACE, container="dsh")
            m = re.search(r"dsh web:\s*(\S+)", log)
            if m:
                return m.group(1)
        time.sleep(3)
    raise RuntimeError("no launch token found in pod log within timeout")


def _pkce():
    """RFC 7636 S256 pair for the authorization-code flow."""
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


# ── flow ─────────────────────────────────────────────────────────────────────
@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    user = current_user(request)
    if not user:
        return RedirectResponse("/login")
    if os.path.isdir(os.environ.get("BRAND_WEB_DIR", "/srv/brand-web")):
        return RedirectResponse("/portal")   # the corporate-styled landing page
    return HTMLResponse(f"""<html><body style='font-family:sans-serif'>
      <h3>DSH workspaces</h3>
      <p>Logged in as <b>{user}</b></p>
      <p><a href="/dsh">Open my DSH workspace</a></p>
      <p><a href="/logout">Log out</a></p></body></html>""")


@app.get("/login")
def login():
    state = secrets.token_urlsafe(24)
    verifier, challenge = _pkce()
    _state_keys[state] = verifier    # state -> PKCE verifier
    params = {
        "client_id": PORTAL_CLIENT_ID,
        "response_type": "code",
        "scope": "openid",
        "redirect_uri": f"{PORTAL_URL}/callback",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    }
    return RedirectResponse(f"{OIDC_AUTH}?{requests.compat.urlencode(params)}")


@app.get("/callback")
def callback(request: Request, code: str = "", state: str = ""):
    if not code or state not in _state_keys:
        return HTMLResponse("bad callback", status_code=400)
    _state_keys.pop(state, None)
    r = requests.post(OIDC_TOKEN, data={
        "grant_type": "authorization_code",
        "code": code,
        "code_verifier": _state_keys.pop(state, None),
        "redirect_uri": f"{PORTAL_URL}/callback",
        "client_id": PORTAL_CLIENT_ID,
        "client_secret": PORTAL_CLIENT_SECRET,
    }, timeout=15)
    r.raise_for_status()
    id_token = r.json()["id_token"]
    claims = id_token.split(".")[1]
    claims += "=" * (-len(claims) % 4)
    import json
    payload = json.loads(base64.urlsafe_b64decode(claims))
    username = payload["preferred_username"]
    email = payload.get("email") or username
    subject = payload["sub"]
    user = workspace_key(username, subject, email)
    resp = RedirectResponse("/", status_code=302)
    return session_cookie(resp, user, email, subject)


@app.get("/dsh")
def dsh(request: Request):
    identity = current_identity(request)
    if not identity:
        return RedirectResponse("/login")
    # Re-read the log EVERY time: a pod restart mints a fresh launch token.
    try:
        url = launch_token_url(identity["user"], identity["email"], identity["subject"])
    except PermissionError:
        return HTMLResponse("Workspace suspended — contact your administrator.",
                            status_code=403)
    except RuntimeError as e:
        return HTMLResponse(f"Workspace is starting — try again shortly ({e})",
                            status_code=503)
    return RedirectResponse(url, status_code=302)


@app.get("/logout")
def logout():
    resp = RedirectResponse(
        KEYCLOAK_ISSUER.rstrip("/") + "/protocol/openid-connect/logout"
        + f"?redirect_uri={PORTAL_URL}/", status_code=302)
    resp.delete_cookie("portal_session", path="/")
    return resp
