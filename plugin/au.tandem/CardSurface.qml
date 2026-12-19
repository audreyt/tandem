import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// The surface both overlay cards sit on: a popup card's colours, border,
// radius and padding, sized to its content.
BorderSurface {
  id: root

  property real contentWidth: 0
  property real contentHeight: 0
  default property alias content: holder.data

  color: Commons.Color.popups.background
  borderSpec: Border.localOrSurfaceSpec("popups", "border", Commons.Color.popups.border, Commons.Color.popups.border, Math.max(1, Style.space(2)))
  padding: Style.spacing.popupPadding
  radius: Style.cornerRadius
  implicitWidth: contentWidth + contentLeftInset + contentRightInset
  implicitHeight: contentHeight + contentTopInset + contentBottomInset

  Item {
    id: holder
    x: root.contentLeftInset
    y: root.contentTopInset
    width: root.contentWidth
    height: root.contentHeight
  }
}
