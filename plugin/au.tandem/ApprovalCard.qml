import QtQuick
import qs.Commons
import qs.Commons as Commons
import "Model.js" as Model

// What the owner is asked to approve: the summary, the whole payload, the
// time left and the two chords. It shows; it takes no input of its own.
CardSurface {
  id: root

  // A Model.view() approval, or null when nothing is waiting.
  property var approval: null
  property int secondsLeft: -1
  property var hints: []
  required property var strings

  contentWidth: Style.space(440)
  contentHeight: column.implicitHeight

  Column {
    id: column
    width: parent.width
    spacing: Style.spacing.xxl

    Item {
      width: parent.width
      implicitHeight: Math.max(heading.implicitHeight, countdown.implicitHeight)

      Row {
        id: heading
        anchors.left: parent.left
        anchors.verticalCenter: parent.verticalCenter
        spacing: Style.spacing.lg

        PlainText {
          text: Model.PHASE_VIEW.awaiting_approval.glyph
          color: Commons.Color.warning
          font.pixelSize: Style.font.heading
        }
        PlainText {
          text: root.approval ? root.strings.t("approval.title") : root.strings.t("approval.none")
          font.pixelSize: Style.font.heading
          font.bold: true
        }
      }

      PlainText {
        id: countdown
        anchors.right: parent.right
        anchors.verticalCenter: parent.verticalCenter
        visible: root.approval !== null && root.secondsLeft >= 0
        text: root.strings.t("approval.countdown").arg(Commons.I18n.formatNumber(root.secondsLeft))
        color: Commons.Color.warning
        font.pixelSize: Style.font.subtitle
      }
    }

    PlainText {
      width: parent.width
      visible: root.approval !== null && text !== ""
      text: root.approval ? root.approval.summary : ""
      wrapMode: Text.Wrap
      lineHeight: 1.25
      font.pixelSize: Style.font.title
    }

    Column {
      width: parent.width
      visible: root.approval !== null
      spacing: Style.spacing.md

      PlainText {
        text: root.strings.t("approval.payload")
        secondary: true
        font.pixelSize: Style.font.bodySmall
      }
      PayloadBox {
        width: parent.width
        text: root.approval ? root.approval.payload : ""
      }
    }

    Column {
      width: parent.width
      visible: root.approval !== null
      spacing: Style.spacing.lg

      ChordRow {
        width: parent.width
        glyph: "\u{F012C}"
        glyphColor: Commons.Color.accent
        label: root.strings.t("chord.approve")
        chord: Model.chordFor(root.hints, "approve") || root.strings.t("chord.unset")
      }
      ChordRow {
        width: parent.width
        glyph: "\u{F0156}"
        glyphColor: Commons.Color.urgent
        label: root.strings.t("chord.deny")
        chord: Model.chordFor(root.hints, "deny") || root.strings.t("chord.unset")
      }
    }
  }
}
