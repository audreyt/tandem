-- The compositor side of test/key.test.ts. It evaluates one dispatched
-- expression as the compositor does, `return hl.dispatch(<expression>)`, with
-- the parts of `hl` a targeted key uses, a global `o` and a fixed `os.time`;
-- then it fires the timers the expression set, as the compositor does after
-- the call returns. The expression is read from standard input; arg[1] names
-- a Lua file returning { windows = {...}, o = {...} or nil, now = <seconds> }.
--
-- It prints one tab-separated line per dispatcher sent: when (`call`, or
-- `timer <timeout> <type>`), name, mods, key, state, window selector and
-- o.tandem_sending at that moment; and a last line `end` with the flag after
-- everything ran.

local state = dofile(arg[1])
local expression = io.read("a")
local DISPATCHER = {}
local lines = {}
local timers = {}
local phase = "call"

local function sending()
  return tostring(o and o.tandem_sending)
end

local function dispatcher(name)
  return function(spec)
    return setmetatable({ name = name, spec = type(spec) == "table" and spec or {} }, DISPATCHER)
  end
end

o = state.o
os.time = function()
  return state.now
end

hl = {
  dsp = {
    exec_cmd = dispatcher("exec_cmd"),
    send_shortcut = dispatcher("send_shortcut"),
    send_key_state = dispatcher("send_key_state"),
  },
  get_windows = function()
    return state.windows
  end,
  get_window = function(selector)
    for _, window in ipairs(state.windows) do
      if selector == "address:" .. window.address then
        return window
      end
    end
    return nil
  end,
  timer = function(callback, options)
    timers[#timers + 1] = { callback = callback, options = options }
  end,
  dispatch = function(what)
    assert(getmetatable(what) == DISPATCHER, "hl.dispatch: expected a dispatcher")
    local spec = what.spec
    lines[#lines + 1] = table.concat({
      phase, what.name, tostring(spec.mods), tostring(spec.key), tostring(spec.state), tostring(spec.window), sending(),
    }, "\t")
  end,
}

assert(load("return hl.dispatch(" .. expression .. ")", "=dispatch"))()
for _, timer in ipairs(timers) do
  phase = "timer " .. tostring(timer.options.timeout) .. " " .. tostring(timer.options.type)
  timer.callback()
end
lines[#lines + 1] = "end\t" .. sending()
io.write(table.concat(lines, "\n"))
