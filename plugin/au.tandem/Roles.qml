import QtQuick
import qs.Commons
import qs.Commons as Commons

// Model.js names a palette role for each phase; this is the colour it takes.
QtObject {
  function color(role, foreground) {
    if (role === "accent") return Commons.Color.accent
    if (role === "warning") return Commons.Color.warning
    if (role === "urgent") return Commons.Color.urgent
    if (role === "muted") return Util.alpha(foreground, 0.66)
    return foreground
  }
}
