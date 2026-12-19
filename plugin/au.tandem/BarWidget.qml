import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// The Tandem pill: the phase as a glyph and a word, and a card with the last
// actions, a pending approval, the seat and the chords. It reads nothing
// itself; what it shows comes from the plugin's service.
BarWidget {
  id: root
  moduleName: "au.tandem"
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  // For looking at a state without the service: a phase name, a state file's
  // text or decoded content, and a language code.
  property string phase: ""
  property var stateJson: undefined
  property string locale: ""

  readonly property var service: bar && bar.shell && typeof bar.shell.serviceFor === "function"
    ? bar.shell.serviceFor("au.tandem") : null
  readonly property bool injected: phase !== "" || stateJson !== undefined
  readonly property var view: {
    if (!injected && service) return service.view
    // Alone, a phase stands on the idle default; with neither, nothing is known.
    return Model.view(stateJson !== undefined ? stateJson : (phase !== "" ? null : ""), null, phase)
  }
  readonly property var hints: service ? service.hints : []
  readonly property color barText: bar ? bar.barForeground : Commons.Color.bar.text

  property bool popupOpen: false
  function close() { popupOpen = false }

  Strings { id: strings; locale: root.locale }
  Roles { id: roles }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    // Idle is the glyph alone; anything else says what is going on.
    text: root.view.phase === "idle" ? root.view.glyph : root.view.glyph + " " + strings.t(root.view.labelKey)
    foreground: roles.color(root.view.role, root.barText)
    useActiveColor: false
    centerFigures: false
    tooltipText: strings.t(root.view.labelKey)
    onPressed: root.popupOpen = !root.popupOpen
  }

  PopupCard {
    id: popup
    anchorItem: root
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: popup.fittedContentWidth(Style.space(340))
    contentHeight: popup.fittedContentHeight(column.implicitHeight)

    Column {
      id: column
      width: parent.width
      spacing: Style.spacing.panelGap

      Column {
        width: parent.width
        spacing: Style.spacing.labelGap

        Row {
          spacing: Style.spacing.lg
          PlainText {
            text: root.view.glyph
            color: roles.color(root.view.role, Commons.Color.popups.text)
            font.pixelSize: Style.font.heading
          }
          PlainText {
            text: strings.t(root.view.labelKey)
            font.pixelSize: Style.font.heading
            font.bold: true
          }
        }
        PlainText {
          width: parent.width
          visible: !root.view.valid
          text: strings.t("unknown.detail")
          secondary: true
          wrapMode: Text.Wrap
        }
      }

      Column {
        width: parent.width
        visible: root.view.approval !== null
        spacing: Style.spacing.md

        PlainText {
          text: strings.t("popup.approval")
          color: Commons.Color.warning
          font.pixelSize: Style.font.bodySmall
        }
        PlainText {
          width: parent.width
          visible: text !== ""
          text: root.view.approval ? root.view.approval.summary : ""
          wrapMode: Text.Wrap
          font.pixelSize: Style.font.subtitle
        }
        PayloadBox {
          width: parent.width
          text: root.view.approval ? root.view.approval.payload : ""
        }
      }

      Column {
        width: parent.width
        spacing: Style.spacing.md

        PlainText {
          text: strings.t("popup.last")
          secondary: true
          font.pixelSize: Style.font.bodySmall
        }
        PlainText {
          visible: root.view.last.length === 0
          text: strings.t("popup.last.empty")
        }
        Repeater {
          model: root.view.last

          Item {
            required property var modelData
            width: column.width
            implicitHeight: tool.implicitHeight

            PlainText {
              id: time
              anchors.left: parent.left
              text: modelData.time
              secondary: true
              font.pixelSize: Style.font.bodySmall
              anchors.baseline: tool.baseline
            }
            PlainText {
              id: tool
              anchors.left: time.right
              anchors.leftMargin: Style.spacing.lg
              anchors.right: outcome.left
              anchors.rightMargin: Style.spacing.lg
              text: modelData.tool
              elide: Text.ElideRight
            }
            PlainText {
              id: outcome
              anchors.right: parent.right
              anchors.baseline: tool.baseline
              text: modelData.outcome
              secondary: true
            }
          }
        }
      }

      Column {
        width: parent.width
        spacing: Style.spacing.md

        PlainText {
          text: strings.t("popup.seat")
          secondary: true
          font.pixelSize: Style.font.bodySmall
        }
        PlainText {
          width: parent.width
          wrapMode: Text.Wrap
          text: !root.view.seat.up ? strings.t("popup.seat.down")
            : root.view.seat.backend !== "" ? strings.t("popup.seat.upBackend").arg(root.view.seat.backend)
            : strings.t("popup.seat.up")
        }
        // The still is read only while the card is open and the seat is up.
        Image {
          id: still
          width: parent.width
          height: status === Image.Ready ? Math.round(width * implicitHeight / Math.max(1, implicitWidth)) : 0
          visible: status === Image.Ready
          source: popup.visible && root.service && root.view.seat.up ? Util.fileUrl(root.service.seatStillPath) : ""
          sourceSize.width: width
          fillMode: Image.PreserveAspectFit
          asynchronous: true
          cache: false
        }
        PlainText {
          visible: root.view.seat.up && still.status !== Image.Ready
          text: strings.t("popup.seat.noStill")
          secondary: true
        }
      }

      Column {
        width: parent.width
        spacing: Style.spacing.md

        PlainText {
          text: strings.t("popup.chords")
          secondary: true
          font.pixelSize: Style.font.bodySmall
        }
        PlainText {
          visible: root.hints.length === 0
          text: strings.t("popup.chords.empty")
        }
        Repeater {
          model: root.hints

          ChordRow {
            required property var modelData
            width: column.width
            label: strings.t("chord." + modelData.action)
            chord: modelData.chord
          }
        }
      }
    }
  }
}
