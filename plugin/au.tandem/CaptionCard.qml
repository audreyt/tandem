import QtQuick
import qs.Commons
import qs.Commons as Commons

CardSurface {
  id: root

  property string text: ""
  property string glyph: ""
  property color glyphColor: Commons.Color.accent
  property real maxTextWidth: Style.space(400)

  contentWidth: row.implicitWidth
  contentHeight: row.implicitHeight

  Row {
    id: row
    spacing: Style.spacing.xl

    PlainText {
      text: root.glyph
      color: root.glyphColor
      font.pixelSize: Style.font.heading
    }

    PlainText {
      text: root.text
      width: Math.min(implicitWidth, root.maxTextWidth)
      wrapMode: Text.Wrap
      maximumLineCount: 4
      elide: Text.ElideRight
      lineHeight: 1.25
      font.pixelSize: Style.font.heading
    }
  }
}
