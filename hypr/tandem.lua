-- Tandem's Hyprland module: the owner's chords, the functions behind them on
-- the global `o`, the time of her last key press, and the layer rules that
-- keep Tandem's own surfaces out of screen shares.
--
-- Returns a function that takes the generated table `g`, which `tandem
-- install` renders because Hyprland's Lua has no JSON decoder:
--   binds            action -> { chord, mode }, nil for an action with no chord
--   paths            { tandem, omarchy_shell }, both absolute
--   runtime          Tandem's runtime directory, home of the stop latch
--   os_rename        false when this Lua has no os.rename (hypr.json)
--   quiet_s, tag_suffix, synthetic_fires   read by the tandem program
--
-- The logic lives in tandem_core.lua, which runs without Hyprland.
local core = require("tandem_core")

local VERSION = "0.1.0"

local function log(message)
  print("tandem: " .. message)
end

return function(g)
  local tandem, omarchy_shell = g.paths.tandem, g.paths.omarchy_shell
  local atomic = g.os_rename ~= false

  local function run(...)
    hl.exec_cmd(core.quote({ ... }))
  end

  -- Stopping must not depend on this write: the runtime directory is gone
  -- after a reboot until the tandem program runs once, and `tandem stop`
  -- creates it and sets the latch itself.
  function o.tandem_stop()
    local written, failure = pcall(core.advance_latch, g.runtime, true, atomic)
    if written then
      run(tandem, "stop", "--effects-only")
    else
      log("stop: latch not written here, tandem stop writes it: " .. tostring(failure))
      run(tandem, "stop")
    end
  end

  function o.tandem_resume()
    core.advance_latch(g.runtime, false, atomic)
    run(tandem, "caption", "已恢復")
  end

  function o.tandem_approve()
    run(omarchy_shell, "tandem", "approve")
  end

  function o.tandem_deny()
    run(omarchy_shell, "tandem", "deny")
  end

  -- The tag is what grants; the note only journals the change.
  local function set_handed(window, handed)
    hl.dispatch(hl.dsp.window.tag({ tag = (handed and "+" or "-") .. core.HANDED_TAG, window = window }))
    run(tandem, "_note", "handed", tostring(window.stable_id), handed and "on" or "off")
  end

  local function set_handed_by_id(stable_id, handed)
    local wanted = tostring(stable_id)
    for _, window in ipairs(hl.get_windows()) do
      if tostring(window.stable_id) == wanted then
        set_handed(window, handed)
        return
      end
    end
    error("tandem: no window with stable id " .. wanted, 0)
  end

  local function set_active_handed(handed)
    local window = hl.get_active_window()
    if window then
      set_handed(window, handed)
    end
  end

  function o.tandem_give_id(stable_id)
    set_handed_by_id(stable_id, true)
  end

  function o.tandem_take_id(stable_id)
    set_handed_by_id(stable_id, false)
  end

  function o.tandem_give()
    set_active_handed(true)
  end

  function o.tandem_take()
    set_active_handed(false)
  end

  -- Only the time of the owner's last key is kept, never which key it was.
  -- 0 means no key has been seen since this module loaded.
  o.tandem_last_key = 0
  hl.on("input.keyboard.key", function()
    if not o.tandem_sending then
      o.tandem_last_key = os.time()
    end
  end)

  local function register(spec)
    if spec.hold then
      local hold = spec.hold
      o.bind_hold(spec.chord, hold.press_description, hold.press, hold.release_description, hold.release)
    else
      o.bind(spec.chord, spec.description, spec.command or o[spec.call])
    end
  end

  local specs, rejected = core.bind_specs(g)
  for _, bind in ipairs(rejected) do
    log("bind " .. bind.action .. " (" .. bind.chord .. ") skipped: unsupported mode " .. tostring(bind.mode))
  end
  for _, spec in ipairs(specs) do
    local bound, failure = pcall(register, spec)
    if not bound then
      log("bind " .. spec.action .. " (" .. spec.chord .. ") failed: " .. tostring(failure))
    end
  end

  hl.layer_rule({ match = { namespace = "^tandem-approval$" }, no_screen_share = true })
  hl.layer_rule({ match = { namespace = "^tandem-captions$" }, no_screen_share = true })

  -- Set last: reading it back proves the whole module loaded.
  o.tandem_version = VERSION
end
