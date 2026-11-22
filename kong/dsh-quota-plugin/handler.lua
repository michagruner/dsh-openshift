# OSS Kong: per-user quota keyed by the JWT's preferred_username claim.
# Fixed-window counter per user per hour in Redis; deny with 429 when the
# limit is exceeded. This is a compact, reviewable skeleton — treat it as a
# starting point, not production-hardened code (consider sliding windows,
# burst allowance and Redis failure mode before shipping).
#
# Install: copy the directory to Kong's plugins path on each node,
# set KONG_PLUGINS=bundled,dsh-quota, then:
#   curl -X POST :8001/plugins -d name=dsh-quota -d route=r-llm-openai \
#     -d 'config.limit=5000' -d 'config.window_seconds=3600' \
#     -d 'config.redis_host=redis.redis.svc.cluster.local'

local cjson = require "cjson.safe"
local redis = require "resty.redis"

local DshQuota = {
  -- PRIORITY must be LOWER than the jwt plugin's 1450, so the token is
  -- already validated when this runs.
  PRIORITY = 800,
  VERSION = "1.0.0",
}

-- JWT payload: base64url-decode the middle segment (signature was already
-- verified by the jwt plugin when it ran at a higher priority).
local function jwt_claims()
  local auth = kong.request.get_header("Authorization")
  if not auth or not auth:find("^Bearer ") then return nil end
  local b64 = auth:sub(8):match("[^.]+%.([^.]+)%.")   -- payload segment
  if not b64 then return nil end
  local json_str = kong.tools and require("kong.tools.base64").decode_base64url(b64)
                  or ngx.decode_base64(b64:gsub("%-", "+"):gsub("_", "/"))
  local claims = cjson.decode(json_str or "")
  return claims
end

function DshQuota:access(config)
  local claims = jwt_claims()
  local user = claims and (claims.preferred_username or claims.sub)
  if not user then
    return kong.response.exit(401, { message = "no user claim" })
  end
  kong.service.request.set_header("X-AD-User", user)   -- for logs/upstreams

  local r = redis:new()
  r:set_timeout(500)
  local ok = r:connect(config.redis_host, config.redis_port or 6379)
  if not ok then
    kong.log.err("dsh-quota: redis unreachable — failing OPEN (allow)")
    return  -- decide deliberately: fail open (availability) or closed (cost)
  end
  local slot = math.floor(os.time() / config.window_seconds)
  local key = ("dsh-quota:%s:%d"):format(user, slot)
  local count = tonumber(r:incr(key) or 0)
  if count == 1 then
    r:expire(key, config.window_seconds * 2)
  end
  local remaining = config.limit - count
  kong.service.request.set_header("X-Quota-Remaining", math.max(remaining, 0))
  if count > config.limit then
    return kong.response.exit(429, {
      message = "user quota exceeded",
      user = user,
      retry_after = config.window_seconds,
    })
  end
end

DshQuota.schema = require "kong.plugins.dsh-quota.schema"

return DshQuota
