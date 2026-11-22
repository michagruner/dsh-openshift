#!/usr/bin/env python3
"""MCP catalog gateway (Option B) — skeleton.

ONE MCP endpoint for DSH; serves only the tools the caller's identity allows.

Trust chain (see kong/OPTION-B-MCP-GATEWAY.md):
  nginx (injects user JWT) → Kong (verify, ACL, rate limit)
  → gateway (verify JWT AGAIN + group→tool mapping) → upstream MCP server.

MCP streamable-http is JSON-RPC over POST. This skeleton implements the
request/response core (initialize, tools/list, tools/call, ping) and passes
notifications through. SSE streaming and batch arrays are TODO before
production — see the doc's "What still needs real work".
"""
import json
import logging
import os
import time
from typing import Any

import httpx
import jwt
import yaml
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

# ── configuration ────────────────────────────────────────────────────────────
JWKS_URL = os.environ["JWKS_URL"]                  # IdP discovery JWKS
JWT_AUDIENCE = os.environ.get("JWT_AUDIENCE", "kong")
JWT_ALGORITHMS = os.environ.get("JWT_ALGORITHMS", "RS256").split(",")
INTROSPECTION_URL = os.environ.get("INTROSPECTION_URL")       # optional
INTROSPECTION_CLIENT_ID = os.environ.get("INTROSPECTION_CLIENT_ID")
INTROSPECTION_CLIENT_SECRET = os.environ.get("INTROSPECTION_CLIENT_SECRET")
INTROSPECTION_TTL = int(os.environ.get("INTROSPECTION_TTL", "300"))
UPSTREAM_TIMEOUT = float(os.environ.get("UPSTREAM_TIMEOUT", "300"))
TOOL_CACHE_TTL = int(os.environ.get("TOOL_CACHE_TTL", "60"))  # metadata only

logging.basicConfig(level=logging.INFO, format="%(message)s")
audit = logging.getLogger("audit")

with open(os.environ.get("TOOLS_CONFIG", "/etc/gateway/tools.yaml")) as f:
    TOOLS_CONFIG = yaml.safe_load(f)["upstreams"]

app = FastAPI(title="dsh-mcp-catalog")
_jwks = jwt.PyJWKClient(JWKS_URL)
_introspection_cache: dict[str, tuple[float, dict]] = {}
_tool_meta_cache: dict[str, tuple[float, list]] = {}
_client = httpx.AsyncClient(timeout=UPSTREAM_TIMEOUT)


# ── identity ─────────────────────────────────────────────────────────────────
def authenticate(auth_header: str | None) -> tuple[str, list[str]]:
    """Validate the JWT and return (user, groups). Fails closed."""
    if not auth_header or not auth_header.startswith("Bearer "):
        raise PermissionError("missing bearer token")
    token = auth_header[7:]
    key = _jwks.get_signing_key_from_jwt(token).key
    claims = jwt.decode(
        token, key, algorithms=JWT_ALGORITHMS, audience=JWT_AUDIENCE,
        options={"require": ["exp", "sub"]})
    user, groups = claims["sub"], claims.get("groups", [])
    if INTROSPECTION_URL:   # near-real-time revocation (cached)
        cached = _introspection_cache.get(token)
        if not cached or cached[0] + INTROSPECTION_TTL < time.time():
            r = _client.post(INTROSPECTION_URL, data={
                "token": token, "client_id": INTROSPECTION_CLIENT_ID,
                "client_secret": INTROSPECTION_CLIENT_SECRET}, timeout=10)
            r.raise_for_status()
            cached = (time.time(), r.json())
            _introspection_cache[token] = cached
        if not cached[1].get("active"):
            raise PermissionError("token revoked")
        groups = cached[1].get("groups", groups)
    return user, groups


def allowed(upstream: dict, groups: list[str]) -> bool:
    """Empty `groups` in tools.yaml = every authenticated user."""
    required = upstream.get("groups") or []
    return not required or set(required) & set(groups)


# ── upstream access ──────────────────────────────────────────────────────────
async def upstream_tools(name: str, spec: dict) -> list[dict]:
    """Fetch an upstream's tool list (metadata cache — never user data)."""
    cached = _tool_meta_cache.get(name)
    if cached and cached[0] + TOOL_CACHE_TTL > time.time():
        return cached[1]
    r = await _client.post(spec["url"], json={
        "jsonrpc": "2.0", "id": 0, "method": "tools/list", "params": {}})
    r.raise_for_status()
    tools = r.json().get("result", {}).get("tools", [])
    _tool_meta_cache[name] = (time.time(), tools)
    return tools


async def upstream_call(spec: dict, tool: str, args: dict,
                        headers: dict | None = None) -> Any:
    body: dict = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                  "params": {"name": tool, "arguments": args}}
    extra = json.loads(os.environ.get(
        f"UPSTREAM_{spec.get('auth_env', '')}_HEADERS", "{}")) \
        if spec.get("auth_env") else {}
    r = await _client.post(spec["url"], json=body,
                           headers=extra or None, timeout=UPSTREAM_TIMEOUT)
    r.raise_for_status()
    return r.json().get("result")


# ── JSON-RPC handling ────────────────────────────────────────────────────────
async def handle(user: str, groups: list[str], msg: dict) -> Any:
    method, msg_id = msg.get("method"), msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {
            "protocolVersion": params.get("protocolVersion", "2025-03-26"),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "dsh-mcp-catalog", "version": "1.0.0"}}}

    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}

    if method == "tools/list":
        merged = []
        for name, spec in TOOLS_CONFIG.items():
            if not allowed(spec, groups):
                continue
            for tool in await upstream_tools(name, spec):
                merged.append({**tool, "name": f"{name}__{tool['name']}"})
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": merged}}

    if method == "tools/call":
        full = params.get("name", "")
        upstream, _, tool = full.partition("__")
        spec = TOOLS_CONFIG.get(upstream)
        if not spec or not tool or not allowed(spec, groups):
            audit.info(json.dumps({"user": user, "groups": groups,
                                   "tool": full, "outcome": "denied"}))
            raise PermissionError(f"tool not allowed: {full}")
        result = await upstream_call(spec, tool, params.get("arguments") or {})
        audit.info(json.dumps({"user": user, "groups": groups, "tool": full,
                               "upstream": spec["url"], "outcome": "ok"}))
        return {"jsonrpc": "2.0", "id": msg_id, "result": result}

    # notifications (no id) and unknown methods: fail loud except for MCP's
    # lifecycle notifications, which expect no reply.
    if msg_id is None:
        return None
    raise ValueError(f"unsupported method: {method}")


@app.post("/mcp")
async def mcp_post(request: Request):
    try:
        user, groups = authenticate(request.headers.get("Authorization"))
    except (PermissionError, jwt.PyJWTError) as e:
        return JSONResponse({"error": str(e)}, status_code=401)
    try:
        msg = await request.json()
        if isinstance(msg, list):   # TODO: batch support before production
            return JSONResponse({"error": "batch unsupported"}, status_code=400)
        result = await handle(user, groups, msg)
        if result is None:
            return Response(status_code=202)
        return JSONResponse(result)
    except PermissionError as e:
        return JSONResponse({"error": str(e)}, status_code=403)
    except (httpx.HTTPError, ValueError, KeyError) as e:
        return JSONResponse({"error": f"upstream/protocol error: {e}"},
                            status_code=502)


@app.get("/mcp")
async def mcp_get():
    # SSE streaming of server-initiated messages is TODO (skeleton: none).
    return Response(status_code=405)
