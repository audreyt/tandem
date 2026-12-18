-- Shared helpers for the Lua tests: repository paths, files, temp
-- directories, a JSON reader for the repository's own decision files, and a
-- case runner. Stock Lua only.
local S = {}

local here = debug.getinfo(1, "S").source:match("^@(.*)/[^/]*$") or "."
S.root = here .. "/../.."

function S.read(path)
  local file = assert(io.open(path, "rb"))
  local text = file:read("a")
  file:close()
  return text
end

function S.write(path, text)
  local file = assert(io.open(path, "wb"))
  assert(file:write(text))
  assert(file:close())
end

function S.exists(path)
  local file = io.open(path, "rb")
  if file then
    file:close()
  end
  return file ~= nil
end

--- Runs `fn` with a fresh temp directory and removes it afterwards.
function S.with_tmpdir(fn)
  local pipe = assert(io.popen("mktemp -d"))
  local dir = pipe:read("l")
  pipe:close()
  assert(dir and dir ~= "", "mktemp -d printed no directory")

  local ok, failure = xpcall(fn, debug.traceback, dir)
  os.execute("rm -rf '" .. dir .. "'")
  if not ok then
    error(failure, 0)
  end
end

local ESCAPES = { ['"'] = '"', ["\\"] = "\\", ["/"] = "/", b = "\b", f = "\f", n = "\n", r = "\r", t = "\t" }

--- Decodes JSON text. `null` becomes nil, so a null member is an absent key.
function S.json_decode(text)
  local pos = 1
  local value

  local function fail(what)
    error(string.format("json: %s at byte %d", what, pos), 0)
  end

  local function skip_space()
    pos = text:find("[^ \t\r\n]", pos) or #text + 1
  end

  local function literal(word, result)
    if text:sub(pos, pos + #word - 1) ~= word then
      fail("unexpected token")
    end
    pos = pos + #word
    return result
  end

  local function string_value()
    local parts = {}
    pos = pos + 1
    while true do
      local char = text:sub(pos, pos)
      if char == "" then
        fail("unterminated string")
      elseif char == '"' then
        pos = pos + 1
        return table.concat(parts)
      elseif char == "\\" then
        local escape = text:sub(pos + 1, pos + 1)
        if escape == "u" then
          local code = tonumber(text:sub(pos + 2, pos + 5), 16) or fail("bad \\u escape")
          parts[#parts + 1] = utf8.char(code)
          pos = pos + 6
        else
          parts[#parts + 1] = ESCAPES[escape] or fail("bad escape")
          pos = pos + 2
        end
      else
        parts[#parts + 1] = char
        pos = pos + 1
      end
    end
  end

  local function members(close, read_member)
    pos = pos + 1
    skip_space()
    if text:sub(pos, pos) == close then
      pos = pos + 1
      return
    end
    while true do
      skip_space()
      read_member()
      skip_space()
      local char = text:sub(pos, pos)
      pos = pos + 1
      if char == close then
        return
      elseif char ~= "," then
        fail("expected , or " .. close)
      end
    end
  end

  function value()
    skip_space()
    local char = text:sub(pos, pos)
    if char == "{" then
      local object = {}
      members("}", function()
        if text:sub(pos, pos) ~= '"' then
          fail("expected a member name")
        end
        local key = string_value()
        skip_space()
        literal(":")
        object[key] = value()
      end)
      return object
    elseif char == "[" then
      local array = {}
      members("]", function()
        array[#array + 1] = value()
      end)
      return array
    elseif char == '"' then
      return string_value()
    elseif char == "t" then
      return literal("true", true)
    elseif char == "f" then
      return literal("false", false)
    elseif char == "n" then
      return literal("null", nil)
    end

    local number = text:match("^-?%d+%.?%d*[eE]?[+-]?%d*", pos)
    if not number then
      fail("unexpected token")
    end
    pos = pos + #number
    return tonumber(number) or fail("bad number")
  end

  local result = value()
  skip_space()
  if pos <= #text then
    fail("trailing text")
  end
  return result
end

function S.read_json(path)
  return S.json_decode(S.read(path))
end

function S.real_binds()
  return S.read_json(S.root .. "/config/defaults/binds.json")
end

--- Runs every `{ name, fn }` case and raises once at the end, naming the
--- failed cases, so one failure does not hide the others.
function S.run(cases)
  local failed = {}
  for _, case in ipairs(cases) do
    local ok, failure = xpcall(case[2], debug.traceback)
    if ok then
      print("  ok   " .. case[1])
    else
      failed[#failed + 1] = case[1]
      print("  FAIL " .. case[1] .. ": " .. tostring(failure))
    end
  end
  if #failed > 0 then
    error(#failed .. " case(s) failed: " .. table.concat(failed, "; "), 0)
  end
end

return S
