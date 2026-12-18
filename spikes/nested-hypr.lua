-- Config of the nested Hyprland that spikes/keys.ts starts for its collateral
-- trial (Hyprland 0.57 Lua config; `Hyprland --config spikes/nested-hypr.lua`).
--
-- No binds and no autostart: the only clients are the two fixtures the spike
-- launches, and the only input is what the spike dispatches. Input and focus
-- settings stay at their defaults, because the trial measures what a default
-- compositor does to its focused window.

hl.monitor({
  output = "",
  mode = "preferred",
  position = "auto",
  scale = 1,
})

hl.config({
  -- Nothing here may open a window of its own or wait on a frame.
  animations = { enabled = false },
  ecosystem = { no_update_news = true, no_donation_nag = true },
  misc = {
    disable_hyprland_logo = true,
    disable_splash_rendering = true,
    force_default_wallpaper = 0,
    disable_hyprland_guiutils_check = true,
    disable_watchdog_warning = true,
  },
  xwayland = { enabled = false },
})
