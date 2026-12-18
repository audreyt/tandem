-- A fake `hl` and a fake `o` for hypr/tandem.lua, and the generated table the
-- tests hand it. Nothing here talks to a compositor.
local S = require("support")

local M = {}

M.TANDEM = "/opt/tandem fixture/bin/tandem"
M.OMARCHY_SHELL = "/opt/omarchy fixture/bin/omarchy-shell"

--- The table `tandem install` renders. `binds` defaults to the repository's
--- binds.json; `runtime` defaults to a directory that does not exist.
function M.generated(runtime, binds)
  return {
    binds = binds or S.real_binds(),
    paths = { tandem = M.TANDEM, omarchy_shell = M.OMARCHY_SHELL },
    runtime = runtime or "/nonexistent/tandem-runtime",
    quiet_s = 2,
    tag_suffix = "",
    synthetic_fires = false,
  }
end

--- Loads the module the way the installed loader does, with fakes standing in
--- for the globals `hl`, `o` and `print`, and hands `fn` the fake `o` and a
--- record of every call the module made. `fakes` may name `windows`, the
--- `active` window and a `failing_chord` that the fake o.bind refuses.
function M.with_module(g, fakes, fn)
  local seen = { execs = {}, binds = {}, holds = {}, handlers = {}, rules = {}, dispatched = {}, logs = {} }

  local fake_hl = {
    exec_cmd = function(command)
      seen.execs[#seen.execs + 1] = command
    end,
    on = function(event, handler)
      seen.handlers[#seen.handlers + 1] = { event = event, handler = handler }
    end,
    layer_rule = function(spec)
      seen.rules[#seen.rules + 1] = spec
    end,
    dispatch = function(dispatcher)
      seen.dispatched[#seen.dispatched + 1] = dispatcher
    end,
    get_windows = function()
      return fakes.windows or {}
    end,
    get_active_window = function()
      return fakes.active
    end,
    dsp = {
      window = {
        tag = function(spec)
          return { tag = spec.tag, window = spec.window }
        end,
      },
    },
  }

  local fake_o = {
    bind = function(keys, description, dispatcher)
      if keys == fakes.failing_chord then
        error("bind refused " .. keys)
      end
      seen.binds[#seen.binds + 1] = { keys = keys, description = description, dispatcher = dispatcher }
    end,
    bind_hold = function(keys, press_description, press, release_description, release)
      seen.holds[#seen.holds + 1] = {
        keys = keys,
        press_description = press_description,
        press = press,
        release_description = release_description,
        release = release,
      }
    end,
  }

  local saved = { hl = _G.hl, o = _G.o, print = _G.print }
  _G.hl, _G.o = fake_hl, fake_o
  _G.print = function(...)
    seen.logs[#seen.logs + 1] = table.concat({ ... }, " ")
  end

  local ok, failure = xpcall(function()
    dofile(S.root .. "/hypr/tandem.lua")(g)
    fn(fake_o, seen)
  end, debug.traceback)

  _G.hl, _G.o, _G.print = saved.hl, saved.o, saved.print
  if not ok then
    error(failure, 0)
  end
end

function M.with_clock(now, fn)
  local real = os.time
  os.time = function()
    return now
  end
  local ok, failure = xpcall(fn, debug.traceback)
  os.time = real
  if not ok then
    error(failure, 0)
  end
end

function M.bind_for(seen, chord)
  for _, bind in ipairs(seen.binds) do
    if bind.keys == chord then
      return bind
    end
  end
end

return M
