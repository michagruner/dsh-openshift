local cjson = require "cjson.safe"
local M = {}
M.__index = M

function M.new()
  return setmetatable({ buffer = "", usage = nil, error = nil }, M)
end

function M:feed(chunk, eof)
  if self.error then return end
  self.buffer = self.buffer .. (chunk or "")
  while true do
    local newline = self.buffer:find("\n", 1, true)
    if not newline then break end
    local line = self.buffer:sub(1, newline - 1)
    self.buffer = self.buffer:sub(newline + 1)
    line = line:gsub("\r$", "")
    if line:sub(1, 5) == "data:" then
      local data = line:sub(6):gsub("^%s+", "")
      if data ~= "[DONE]" then
        local event = cjson.decode(data)
        if type(event) == "table" and type(event.choices) == "table" and #event.choices == 0
          and type(event.usage) == "table" then
          local prompt = tonumber(event.usage.prompt_tokens)
          local completion = tonumber(event.usage.completion_tokens)
          if prompt and completion and prompt >= 0 and completion >= 0 then
            self.usage = math.floor(prompt + completion)
          end
        end
      end
    end
  end
  if #self.buffer > 1024 * 1024 then
    self.error = "SSE line exceeded 1 MiB"
    self.buffer = ""
  elseif eof and self.buffer ~= "" then
    local line = self.buffer:gsub("\r$", "")
    self.buffer = ""
    if line:sub(1, 5) == "data:" then
      local event = cjson.decode(line:sub(6):gsub("^%s+", ""))
      if type(event) == "table" and type(event.choices) == "table" and #event.choices == 0
        and type(event.usage) == "table" then
        local prompt = tonumber(event.usage.prompt_tokens)
        local completion = tonumber(event.usage.completion_tokens)
        if prompt and completion and prompt >= 0 and completion >= 0 then
          self.usage = math.floor(prompt + completion)
        end
      end
    end
  end
end

return M
