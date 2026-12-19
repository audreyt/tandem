import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "../au.tandem" as Tandem
import "../au.tandem/Model.js" as Model
import "Samples.js" as Samples

// Development only. au.tandem draws its caption and its approval card on
// overlay windows, which `omarchy agent look plugin` cannot render; this
// widget holds the same two cards so it can. It reads no file: what it shows
// is the fixture in Samples.js, or the state handed to it.
BarWidget {
  id: root
  moduleName: "au.tandem-preview"

  // "caption" or "approval".
  property string mode: "caption"
  // A state file's text or decoded content; the fixture when not given.
  property var stateJson: undefined
  property string locale: ""

  readonly property var view: Model.view(stateJson !== undefined ? stateJson : Samples.state(strings.language), null, "")
  readonly property Item card: mode === "approval" ? approvalCard : captionCard

  implicitWidth: card.implicitWidth
  implicitHeight: barSize

  // The look tool captures a bar-high strip around the widget. A card is
  // taller than a bar, so off a real bar the strip is grown to hold it.
  readonly property real stripHeight: card.implicitHeight + Style.space(16)
  function growStrip() {
    var strip = !root.bar && root.parent ? root.parent.parent : null
    if (strip && strip.height < root.stripHeight) strip.height = root.stripHeight
  }
  onStripHeightChanged: growStrip()
  onParentChanged: growStrip()
  Component.onCompleted: growStrip()

  Tandem.Strings { id: strings; locale: root.locale }
  Tandem.Roles { id: roles }

  Tandem.CaptionCard {
    id: captionCard
    anchors.centerIn: parent
    visible: root.mode !== "approval"
    text: root.view.caption.text !== "" ? root.view.caption.text : strings.t("caption.empty")
    glyph: root.view.glyph
    glyphColor: roles.color(root.view.role, Commons.Color.popups.text)
  }

  Tandem.ApprovalCard {
    id: approvalCard
    anchors.centerIn: parent
    visible: root.mode === "approval"
    approval: root.view.approval
    secondsLeft: root.view.approval ? Model.secondsLeft(root.view.approval.expiresMs, Samples.NOW_MS) : -1
    hints: Model.hints(Samples.GENERATED)
    strings: strings
  }
}
