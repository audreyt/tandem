-- The reload half of a fake compositor for test/install.test.ts: loads the
-- config under arg[1] (an XDG_CONFIG_HOME) the way Hyprland does on reload,
-- with `hypr.host` last, against stand-ins for `hl` and `o`. Prints one
-- tab-separated line per finding: `error` for a raise that reached the top
-- (a config error), `bind` per registered bind description, and `version`
-- for o.tandem_version after loading.
local config = arg[1]
package.path = config .. "/?.lua;" .. package.path

local function emit(kind, value)
  io.write(kind, "\t", (tostring(value):gsub("[\t\n]", " ")), "\n")
end

local function ignore() end
local dsp = setmetatable({}, {
  __index = function(self)
    return self
  end,
  __call = ignore,
})

hl = {
  config = ignore,
  exec_cmd = ignore,
  on = ignore,
  layer_rule = ignore,
  dispatch = ignore,
  get_windows = function()
    return {}
  end,
  get_active_window = ignore,
  dsp = dsp,
}

o = {
  bind = function(_, description)
    emit("bind", description)
  end,
  bind_hold = function(_, press_description, _, release_description)
    emit("bind", press_description)
    emit("bind", release_description)
  end,
}

-- The module logs through print; findings own standard output.
print = ignore

local loaded, failure = pcall(require, "hypr.host")
if not loaded then
  emit("error", failure)
end
if o.tandem_version ~= nil then
  emit("version", o.tandem_version)
end
