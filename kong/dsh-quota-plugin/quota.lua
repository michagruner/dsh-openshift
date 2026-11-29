local M = {}

M.windows = {
  { name = "rolling", seconds = 5 * 60 * 60, request_limit = "request_limit_5h", token_limit = "token_limit_5h" },
  { name = "weekly", seconds = 7 * 24 * 60 * 60, request_limit = "request_limit_weekly", token_limit = "token_limit_weekly" },
  { name = "monthly", seconds = 30 * 24 * 60 * 60, request_limit = "request_limit_monthly", token_limit = "token_limit_monthly" },
}

function M.prefix(user, scope)
  return string.format("{dsh-quota:%s:%s}:", user, scope)
end

function M.window_keys(user, scope, starts)
  local keys = {}
  local prefix = M.prefix(user, scope)
  for i, window in ipairs(M.windows) do
    local slot = starts[i]
    keys[#keys + 1] = prefix .. "requests:" .. window.name .. ":" .. slot
    keys[#keys + 1] = prefix .. "tokens-used:" .. window.name .. ":" .. slot
    keys[#keys + 1] = prefix .. "tokens-reserved:" .. window.name .. ":" .. slot
  end
  return keys
end

M.admit_script = [[
local t = redis.call('TIME')
local now = tonumber(t[1])
local now_ms = now * 1000
local starts = { tonumber(ARGV[13]), tonumber(ARGV[14]), tonumber(ARGV[15]) }
local reserve = tonumber(ARGV[3])
for i = 1, 3 do
  local request_key = KEYS[1 + (i - 1) * 3]
  local used_key = KEYS[2 + (i - 1) * 3]
  local reserved_key = KEYS[3 + (i - 1) * 3]
  local request_limit = tonumber(ARGV[5 + (i - 1) * 3])
  local token_limit = tonumber(ARGV[6 + (i - 1) * 3])
  local requests = tonumber(redis.call('GET', request_key) or '0')
  local used = tonumber(redis.call('GET', used_key) or '0')
  local reserved = tonumber(redis.call('GET', reserved_key) or '0')
  if request_limit > 0 and requests >= request_limit then
    return {0, tostring(i), 'requests', tostring(starts[i] + tonumber(ARGV[4 + (i - 1) * 3])), tostring(now)}
  end
  if token_limit > 0 and used + reserved + reserve > token_limit then
    return {0, tostring(i), 'tokens', tostring(starts[i] + tonumber(ARGV[4 + (i - 1) * 3])), tostring(now)}
  end
end
for i = 1, 3 do
  local seconds = tonumber(ARGV[4 + (i - 1) * 3])
  local request_key = KEYS[1 + (i - 1) * 3]
  local reserved_key = KEYS[3 + (i - 1) * 3]
  redis.call('INCR', request_key)
  redis.call('INCRBY', reserved_key, reserve)
  redis.call('EXPIRE', request_key, seconds + 7200)
  redis.call('EXPIRE', reserved_key, seconds + 7200)
end
redis.call('HSET', KEYS[10], 'state', 'reserved', 'reserve', ARGV[3],
  'start_rolling', starts[1], 'start_weekly', starts[2], 'start_monthly', starts[3],
  'created_at', now_ms, 'expires_at', now_ms + tonumber(ARGV[2]))
redis.call('EXPIRE', KEYS[10], tonumber(ARGV[2]))
redis.call('ZADD', KEYS[11], now_ms + tonumber(ARGV[2]), ARGV[1])
return {1, tostring(starts[1]), tostring(starts[2]), tostring(starts[3])}
]]

M.status_script = [[
local t = redis.call('TIME')
local now = tonumber(t[1])
local out = {tostring(now)}
for i = 1, 3 do
  local seconds = tonumber(ARGV[1 + (i - 1) * 3])
  local start = math.floor(now / seconds) * seconds
  out[#out + 1] = tostring(redis.call('GET', KEYS[1 + (i - 1) * 3]) or '0')
  out[#out + 1] = tostring(redis.call('GET', KEYS[2 + (i - 1) * 3]) or '0')
  out[#out + 1] = tostring(redis.call('GET', KEYS[3 + (i - 1) * 3]) or '0')
  out[#out + 1] = tostring(start + seconds)
end
return out
]]

M.settle_script = [[
local state = redis.call('HGET', KEYS[10], 'state')
if not state or state ~= 'reserved' then return {state or 'missing'} end
local reserve = tonumber(redis.call('HGET', KEYS[10], 'reserve'))
local actual = tonumber(ARGV[1])
if actual < 0 then actual = reserve end
local durations = { 18000, 604800, 2592000 }
for i = 1, 3 do
  local used_key = KEYS[1 + (i - 1) * 3 + 1]
  local reserved_key = KEYS[1 + (i - 1) * 3 + 2]
  if redis.call('EXISTS', reserved_key) == 1 then
    redis.call('DECRBY', reserved_key, reserve)
    if actual > 0 then
      redis.call('INCRBY', used_key, actual)
      redis.call('EXPIRE', used_key, durations[i] + 7200)
    end
  end
end
local final_state = ARGV[2]
redis.call('HSET', KEYS[10], 'state', final_state, 'actual', actual, 'settled_at', ARGV[3])
redis.call('ZREM', KEYS[11], ARGV[4])
return {final_state, tostring(actual)}
]]

return M
