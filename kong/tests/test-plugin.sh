#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
python3 "$ROOT/tests/test-quota.py"
docker run --rm -v "$ROOT/dsh-quota-plugin:/work:ro" openresty/openresty:jammy \
  luajit -e 'assert(loadfile("/work/quota.lua")); assert(loadfile("/work/sse.lua")); assert(loadfile("/work/handler.lua")); assert(loadfile("/work/schema.lua")); print("Lua syntax checks passed")'
docker run --rm -v "$ROOT/dsh-quota-plugin:/work:ro" openresty/openresty:jammy \
  resty -e 'package.path="/work/?.lua;"..package.path; local s=require("sse").new(); s:feed("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":5}}\r", false); s:feed("\n\ndata: [DONE]\n\n", true); assert(s.usage==12, tostring(s.usage)); print("Incremental SSE usage check passed")'
