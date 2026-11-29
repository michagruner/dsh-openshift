local cjson = require "cjson.safe"
local redis = require "resty.redis"
local quota = require "kong.plugins.dsh-quota.quota"
local sse = require "kong.plugins.dsh-quota.sse"

local DshQuota = { PRIORITY = 800, VERSION = "2.0.0" }

local function connect(conf)
  local red = redis:new()
  red:set_timeout(conf.redis_timeout_ms)
  local ok, err = red:connect(conf.redis_host, conf.redis_port)
  if not ok then return nil, err end
  if conf.redis_password ~= "" then
    ok, err = red:auth(conf.redis_password)
    if not ok then return nil, err end
  end
  if conf.redis_database ~= 0 then
    ok, err = red:select(conf.redis_database)
    if not ok then return nil, err end
  end
  return red
end

local function close(red)
  if red then red:set_keepalive(10000, 100) end
end

local function claims()
  local auth = kong.request.get_header("Authorization")
  if not auth then return nil end
  local payload = auth:match("^Bearer [^.]+%.([^.]+)%.")
  if not payload then return nil end
  payload = payload:gsub("%-", "+"):gsub("_", "/") .. string.rep("=", (4 - #payload % 4) % 4)
  local decoded = ngx.decode_base64(payload)
  if not decoded then return nil end
  return cjson.decode(decoded)
end

local function identity(conf)
  local jwt = claims()
  if type(jwt) ~= "table" or jwt.iss ~= conf.expected_issuer then return nil end
  local azp = jwt.azp
  if type(azp) ~= "string" or azp:sub(1, #conf.client_prefix) ~= conf.client_prefix then return nil end
  local user = azp:sub(#conf.client_prefix + 1)
  if user == "" or not user:match("^[%w_.:-]+$") then return nil end
  return user
end

local function limits(conf)
  local argv = {}
  for _, window in ipairs(quota.windows) do
    argv[#argv + 1] = window.seconds
    argv[#argv + 1] = conf[window.request_limit]
    argv[#argv + 1] = conf[window.token_limit]
  end
  return argv
end

local function reservation_id()
  return tostring(ngx.ctx.request_id or ngx.now()) .. ":" .. tostring(ngx.worker.pid())
end

local function exit_error(status, message, code, retry)
  local body = { message = message, code = code }
  local headers = {}
  if retry ~= nil then
    body.retry_after = retry
    headers["Retry-After"] = tostring(retry)
  end
  return kong.response.exit(status, body, headers)
end

local function settle(conf, item)
  local red, err = connect(conf)
  if not red then return nil, err end
  local starts = { item.start_rolling, item.start_weekly, item.start_monthly }
  local keys = quota.window_keys(item.user, item.scope, starts)
  keys[10] = quota.prefix(item.user, item.scope) .. "reservation:" .. item.id
  keys[11] = quota.prefix(item.user, item.scope) .. "pending"
  local result, eval_err = red:eval(quota.settle_script, #keys, unpack(keys),
    item.actual, item.state, ngx.now() * 1000, item.id)
  close(red)
  if not result then return nil, eval_err end
  return result
end

local function schedule(conf, ctx, state)
  if ctx.scheduled then return end
  ctx.scheduled = true
  local ok, err = ngx.timer.at(0, function(premature)
    if premature then return end
    for attempt = 1, 3 do
      local result, settle_err = settle(conf, {
        id = ctx.id, user = ctx.user, scope = ctx.scope,
        start_rolling = ctx.starts[1], start_weekly = ctx.starts[2], start_monthly = ctx.starts[3],
        actual = state == "released" and 0 or (ctx.usage == nil and -1 or ctx.usage), state = state,
      })
      if result then return end
      kong.log.err("dsh-quota: settlement failed: ", settle_err or "unknown")
      if attempt < 3 then ngx.sleep(0.05 * attempt) end
    end
  end)
  if not ok then
    ctx.scheduled = false
    kong.log.err("dsh-quota: could not schedule settlement: ", err)
  end
end

local function status_json(conf, user)
  local red, err = connect(conf)
  if not red then return nil, err end
  -- Status uses exact current-window keys, never wildcard keys.
  local time = red:time()
  if not time then close(red); return nil, "Redis TIME failed" end
  local now = tonumber(time[1])
  keys = {}
  local starts = {}
  for i, window in ipairs(quota.windows) do
    starts[i] = math.floor(now / window.seconds) * window.seconds
  end
  keys = quota.window_keys(user, conf.scope, starts)
  local result, eval_err = red:eval(quota.status_script, #keys, unpack(keys), unpack(limits(conf)))
  close(red)
  if not result then return nil, eval_err end
  local usage = {}
  for i, window in ipairs(quota.windows) do
    local base = 2 + (i - 1) * 4
    local request_used = tonumber(result[base])
    local token_used = tonumber(result[base + 1])
    local token_reserved = tonumber(result[base + 2])
    local reset = tonumber(result[base + 3])
    local request_limit = conf[window.request_limit]
    local token_limit = conf[window.token_limit]
    local request_percent = request_limit > 0 and math.min(100, request_used / request_limit * 100) or 0
    local token_percent = token_limit > 0 and math.min(100, (token_used + token_reserved) / token_limit * 100) or 0
    usage[window.name] = {
      percent = math.max(request_percent, token_percent),
      resetsAt = os.date("!%Y-%m-%dT%H:%M:%SZ", reset),
      status = math.max(request_percent, token_percent) >= 100 and "exhausted" or "active",
      requests = {
        percent = request_percent, used = request_used, limit = request_limit,
        remaining = request_limit > 0 and math.max(0, request_limit - request_used) or 0,
      },
      tokens = {
        percent = token_percent, used = token_used, reserved = token_reserved, limit = token_limit,
        remaining = token_limit > 0 and math.max(0, token_limit - token_used - token_reserved) or 0,
      },
    }
  end
  return { usage = usage }
end

function DshQuota:access(conf)
  local user = identity(conf)
  if not user then return exit_error(401, "invalid quota identity", "INVALID_QUOTA_IDENTITY") end
  kong.service.request.set_header("X-AD-User", user)
  if conf.mode == "status" then
    local body, err = status_json(conf, user)
    if not body then
      kong.log.err("dsh-quota: status Redis failure: ", err)
      return exit_error(503, "quota status unavailable", "QUOTA_UNAVAILABLE")
    end
    return kong.response.exit(200, body, { ["Cache-Control"] = "no-store" })
  end

  local raw, err = kong.request.get_raw_body()
  if not raw then return exit_error(400, "JSON body required: " .. (err or "missing"), "BAD_REQUEST") end
  local request = cjson.decode(raw)
  if type(request) ~= "table" or request.stream ~= true
    or type(request.stream_options) ~= "table" or request.stream_options.include_usage ~= true
    or (request.n ~= nil and request.n ~= 1)
    or type(request.max_tokens) ~= "number" or request.max_tokens <= 0
    or request.max_tokens > conf.max_output_tokens_ceiling then
    return exit_error(400, "streaming with include_usage, n=1 and an explicit max_tokens cap is required", "UNSUPPORTED_QUOTA_REQUEST")
  end
  local reserve = math.ceil(#raw / conf.input_bytes_per_token)
    + math.floor(request.max_tokens) + conf.template_overhead_tokens
  local red, redis_err = connect(conf)
  if not red then
    kong.log.err("dsh-quota: admission Redis failure: ", redis_err)
    return exit_error(503, "quota service unavailable", "QUOTA_UNAVAILABLE")
  end
  local id = reservation_id()
  local redis_time = red:time()
  if not redis_time then close(red); return exit_error(503, "quota service unavailable", "QUOTA_UNAVAILABLE") end
  local now = tonumber(redis_time[1])
  local starts = {}
  for i, window in ipairs(quota.windows) do starts[i] = math.floor(now / window.seconds) * window.seconds end
  local keys = quota.window_keys(user, conf.scope, starts)
  keys[10] = quota.prefix(user, conf.scope) .. "reservation:" .. id
  keys[11] = quota.prefix(user, conf.scope) .. "pending"
  local argv = { id, conf.reservation_ttl_seconds * 1000, reserve }
  for _, value in ipairs(limits(conf)) do argv[#argv + 1] = value end
  for _, value in ipairs(starts) do argv[#argv + 1] = value end
  local result, eval_err = red:eval(quota.admit_script, #keys, unpack(keys), unpack(argv))
  if result and result[1] == 1 then
    local registered, registry_err = red:sadd("dsh-quota:pending-users", user .. ":" .. conf.scope)
    if not registered then kong.log.err("dsh-quota: pending-user registry failed: ", registry_err) end
  end
  close(red)
  if not result then
    kong.log.err("dsh-quota: admission script failed: ", eval_err)
    return exit_error(503, "quota service unavailable", "QUOTA_UNAVAILABLE")
  end
  if result[1] ~= 1 then
    if conf.mode == "observe" then
      kong.service.request.set_header("X-Quota-Would-Deny", result[3])
      return
    end
    local retry = math.max(1, tonumber(result[4]) - tonumber(result[5]))
    if result[3] == "requests" then
      return exit_error(429, "request quota exceeded", "request_limit_exceeded", retry)
    end
    return exit_error(402, "token quota exceeded", "token_quota_exceeded", retry)
  end
  starts = { tonumber(result[2]), tonumber(result[3]), tonumber(result[4]) }
  kong.ctx.plugin = {
    id = id, user = user, scope = conf.scope, starts = starts, reserve = reserve,
    parser = sse.new(), scheduled = false,
  }
end

function DshQuota:header_filter(conf)
  local ctx = kong.ctx.plugin
  if not ctx then return end
  local status = ngx.status
  if status == 400 or status == 404 or status == 422 then schedule(conf, ctx, "released") end
end

function DshQuota:body_filter(conf)
  local ctx = kong.ctx.plugin
  if not ctx then return end
  local chunk, eof = ngx.arg[1], ngx.arg[2]
  ctx.parser:feed(chunk, eof)
  if ctx.parser.usage ~= nil then
    ctx.usage = ctx.parser.usage
    schedule(conf, ctx, "settled")
  end
end

function DshQuota:log(conf)
  local ctx = kong.ctx.plugin
  if not ctx then return end
  schedule(conf, ctx, ctx.usage == nil and "charged" or "settled")
end

local function reaper(premature, conf)
  if premature or conf.mode == "status" then return end
  local red, err = connect(conf)
  if not red then kong.log.err("dsh-quota: reaper Redis failure: ", err); return end
  local members = red:smembers("dsh-quota:pending-users")
  local now = ngx.now() * 1000
  for _, member in ipairs(members or {}) do
    local user, scope = member:match("^(.*):([^:]+)$")
    if user and scope then
      local prefix = quota.prefix(user, scope)
      local ids = red:zrangebyscore(prefix .. "pending", "-inf", now, "LIMIT", 0, 100)
      for _, id in ipairs(ids or {}) do
        local row = red:hgetall(prefix .. "reservation:" .. id)
        local fields = {}
        for i = 1, #row, 2 do fields[row[i]] = row[i + 1] end
        if fields.state == "reserved" then
          settle(conf, {
            id = id, user = user, scope = scope,
            start_rolling = tonumber(fields.start_rolling),
            start_weekly = tonumber(fields.start_weekly),
            start_monthly = tonumber(fields.start_monthly),
            actual = -1, state = "charged",
          })
        else
          red:zrem(prefix .. "pending", id)
        end
      end
      -- Keep the registry member: removing it races with a concurrent admission
      -- and could make a newly pending reservation invisible to the reaper.
    end
  end
  close(red)
  local ok, schedule_err = ngx.timer.at(conf.reaper_interval_seconds, reaper, conf)
  if not ok then kong.log.err("dsh-quota: reaper reschedule failed: ", schedule_err) end
end

function DshQuota:init_worker(conf)
  local ok, err = ngx.timer.at(conf.reaper_interval_seconds, reaper, conf)
  if not ok then kong.log.err("dsh-quota: reaper schedule failed: ", err) end
end

DshQuota.schema = require "kong.plugins.dsh-quota.schema"
return DshQuota
