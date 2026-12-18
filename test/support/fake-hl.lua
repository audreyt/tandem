-- The Lua side of the fake compositor in fake-hypr.ts. It evaluates one
-- dispatched expression the way the compositor does, as
-- `return hl.dispatch(<expression>)`, against the window table in the file
-- arg[1], and prints one JSON object: the reply and the dispatchers that ran.
-- The expression is read from standard input.

local windows = dofile(arg[1])
local expression = io.read("a")
local actions = {}
local DISPATCHER = {}

-- hl.dsp.<a>.<b>(...) builds a dispatcher named "a.b"; no list of names is kept.
local function namespace(prefix)
  return setmetatable({}, {
    __index = function(_, key)
      return namespace(prefix == "" and key or prefix .. "." .. key)
    end,
    __call = function(_, ...)
      return setmetatable({ name = prefix, args = { ... } }, DISPATCHER)
    end,
  })
end

hl = {
  dsp = namespace(""),
  get_windows = function()
    return windows
  end,
  get_window = function(selector)
    for _, window in ipairs(windows) do
      if selector == window or selector == "address:" .. window.address then
        return window
      end
    end
    return nil
  end,
  dispatch = function(what)
    if type(what) == "function" then
      return what()
    end
    if getmetatable(what) ~= DISPATCHER then
      error("hl.dispatch: expected a dispatcher (e.g. hl.dsp.window.close()) or a lua function", 2)
    end
    actions[#actions + 1] = { name = what.name, args = what.args }
  end,
}

local function json(value)
  local kind = type(value)
  if kind == "string" then
    local escaped = value:gsub('[%c"\\]', function(char)
      return string.format("\\u%04x", char:byte())
    end)
    return '"' .. escaped .. '"'
  elseif kind == "number" or kind == "boolean" then
    return tostring(value)
  elseif kind ~= "table" then
    return "null"
  end
  local parts = {}
  if #value > 0 or next(value) == nil then
    for index, item in ipairs(value) do
      parts[index] = json(item)
    end
    return "[" .. table.concat(parts, ",") .. "]"
  end
  local keys = {}
  for key in pairs(value) do
    keys[#keys + 1] = tostring(key)
  end
  table.sort(keys)
  for index, key in ipairs(keys) do
    parts[index] = json(key) .. ":" .. json(value[key])
  end
  return "{" .. table.concat(parts, ",") .. "}"
end

local reply = "ok"
local chunk, problem = load("return hl.dispatch(" .. expression .. ")", "=dispatch")
if chunk == nil then
  reply = "error: " .. tostring(problem)
else
  local ran, raised = pcall(chunk)
  if not ran then
    reply = "error: " .. tostring(raised)
  end
end

io.write(json({ reply = reply, actions = actions }))
