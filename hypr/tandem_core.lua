-- Pure Lua core of the Tandem Hyprland module: no `hl`, no `o`.
-- Runs inside Hyprland's Lua runtime and standalone under lua, where
-- test/lua/tandem_core_test.lua exercises it.
local M = {}

M.HANDED_TAG = "tandem-handed"

--- One shell command line for an argv list. Every word is single-quoted, so
--- no character of an argument reaches the shell as syntax.
function M.quote(argv)
  local words = {}
  for index, value in ipairs(argv) do
    words[index] = "'" .. tostring(value):gsub("'", "'\\''") .. "'"
  end
  return table.concat(words, " ")
end

-- The stop latch is the one line "<epoch> <0|1>" in <runtime>/ctl, the format
-- of src/core/latch.ts. That file refuses this epoch and every larger one.
local EPOCH_LIMIT = 9007199254740991
local ENOENT = 2

function M.latch_path(runtime)
  return runtime .. "/ctl"
end

--- The latch a text holds, or nil when the text is not a latch line.
function M.parse_latch(text)
  local digits, flag = text:match("^(%d+) ([01])\n?$")
  if not digits or (#digits > 1 and digits:sub(1, 1) == "0") then
    return nil
  end

  local epoch = tonumber(digits)
  if epoch >= EPOCH_LIMIT then
    return nil
  end

  return { epoch = epoch, stopped = flag == "1" }
end

--- The latch on disk. A missing file is "0 0". A file that is not a latch
--- line reads as epoch 0 and stopped, so the next stop writes "1 1".
function M.read_latch(path)
  local file, _, code = io.open(path, "r")
  if not file then
    return { epoch = 0, stopped = code ~= ENOENT }
  end

  local text = file:read("a")
  file:close()

  return text and M.parse_latch(text) or { epoch = 0, stopped = true }
end

local function write_file(path, text)
  local file = assert(io.open(path, "w"))
  local written, write_error = file:write(text)
  local closed, close_error = file:close()
  assert(written, write_error)
  assert(closed, close_error)
end

--- Writes the latch line. With `atomic` the line goes to a temp file that is
--- renamed onto the latch, so a reader sees the old line or the new one.
function M.write_latch(path, latch, atomic)
  local line = string.format("%d %d\n", latch.epoch, latch.stopped and 1 or 0)
  if not atomic then
    write_file(path, line)
    return
  end

  -- Hyprland's Lua is the only writer of this name; the tandem program names
  -- its own temp files by pid.
  local temp = path .. ".hypr.tmp"
  local ok, failure = pcall(function()
    write_file(temp, line)
    assert(os.rename(temp, path))
  end)
  if not ok then
    os.remove(temp)
    error(failure, 0)
  end
end

function M.advance_latch(runtime, stopped, atomic)
  local path = M.latch_path(runtime)
  local latch = { epoch = M.read_latch(path).epoch + 1, stopped = stopped }
  M.write_latch(path, latch, atomic)
  return latch
end

-- Each owner action bound to a plain press, with the function on `o` it calls.
local PRESS_ACTIONS = {
  { action = "stop", description = "Tandem: stop", call = "tandem_stop" },
  { action = "resume", description = "Tandem: resume", call = "tandem_resume" },
  { action = "approve", description = "Tandem: approve", call = "tandem_approve" },
  { action = "deny", description = "Tandem: deny", call = "tandem_deny" },
  { action = "give", description = "Tandem: give window", call = "tandem_give" },
  { action = "take", description = "Tandem: take window back", call = "tandem_take" },
}

local function talk_spec(bind, tandem)
  if bind.mode == "hold" then
    return {
      action = "talk",
      chord = bind.chord,
      hold = {
        press_description = "Tandem: start talking",
        press = M.quote({ tandem, "listen", "start" }),
        release_description = "Tandem: stop talking",
        release = M.quote({ tandem, "listen", "stop" }),
      },
    }
  elseif bind.mode == "press" then
    return {
      action = "talk",
      chord = bind.chord,
      description = "Tandem: toggle talking",
      command = M.quote({ tandem, "listen", "toggle" }),
    }
  end
end

local function press_spec(entry, bind)
  if bind.mode == "press" then
    return { action = entry.action, chord = bind.chord, description = entry.description, call = entry.call }
  end
end

--- The binds the generated table asks for, in a fixed order: `specs` to
--- register and `rejected` actions whose mode this module does not bind. An
--- action without a chord yields neither. A spec carries one of `hold` (the
--- arguments of o.bind_hold), `command` (a command line) or `call` (the name
--- of a function on `o`).
function M.bind_specs(g)
  local specs, rejected = {}, {}

  local function add(action, spec_for)
    local bind = g.binds[action]
    if not bind or not bind.chord then
      return
    end

    local spec = spec_for(bind)
    if spec then
      specs[#specs + 1] = spec
    else
      rejected[#rejected + 1] = { action = action, chord = bind.chord, mode = bind.mode }
    end
  end

  add("talk", function(bind)
    return talk_spec(bind, g.paths.tandem)
  end)
  for _, entry in ipairs(PRESS_ACTIONS) do
    add(entry.action, function(bind)
      return press_spec(entry, bind)
    end)
  end

  return specs, rejected
end

return M
