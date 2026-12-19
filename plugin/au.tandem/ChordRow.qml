import QtQuick
import qs.Commons
import qs.Commons as Commons

// One chord hint: what it does at the leading edge, the chord in a keycap at
// the trailing edge.
Item {
  id: root

  property string glyph: ""
  property color glyphColor: Commons.Color.popups.text
  property string label: ""
  property string chord: ""

  implicitHeight: Math.max(name.implicitHeight, keycap.height)

  Row {
    id: name
    anchors.left: parent.left
    anchors.verticalCenter: parent.verticalCenter
    spacing: Style.spacing.md

    PlainText {
      visible: root.glyph !== ""
      text: root.glyph
      color: root.glyphColor
    }
    PlainText {
      text: root.label
    }
  }

  Rectangle {
    id: keycap
    anchors.right: parent.right
    anchors.verticalCenter: parent.verticalCenter
    width: chordText.implicitWidth + Style.spacing.controlPaddingX * 2
    height: chordText.implicitHeight + Style.spacing.sm * 2
    radius: Style.spacing.labelGap
    color: Style.normalFill
    border.color: Style.normalBorderColor
    border.width: Style.spacing.hairline

    PlainText {
      id: chordText
      anchors.centerIn: parent
      text: root.chord
      font.pixelSize: Style.font.bodySmall
    }
  }
}
