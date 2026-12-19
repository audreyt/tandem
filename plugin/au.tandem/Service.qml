import QtQuick
import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// Tandem's side of the shell. It reads four things and nothing else: the
// state file, the stop latch, the generated chord table and (through the bar
// widget's popup) the seat still. It writes one file, the owner's decision
// on the approval it is displaying. It starts no process, and no timer runs
// unless a caption or an approval is on screen.
Item {
  id: root

  property var shell: null
  property var manifest: null

  readonly property string runtimeBase: Quickshell.env("XDG_RUNTIME_DIR") || ""
  readonly property string runtimeDir: runtimeBase !== "" ? runtimeBase + "/tandem" : ""
  readonly property string stateDir: (Quickshell.env("XDG_STATE_HOME") || Quickshell.env("HOME") + "/.local/state") + "/tandem"
  readonly property string seatStillPath: stateDir + "/captures/seat-latest.png"

  // null while the file is missing, which is the idle default.
  property var stateText: null
  // null while the file is missing, which is "never stopped".
  property var latchText: null
  // A latch that exists but cannot be read is stopped: it fails closed.
  property bool latchUnreadable: false
  property var generatedText: null

  readonly property var latch: Model.parseLatch(latchUnreadable ? "" : latchText)
  readonly property var view: Model.view(stateText, latch, "")
  readonly property var hints: Model.hints(generatedText)
  // The one approval that approve() and deny() can answer: the one on screen.
  readonly property var displayedApproval: view.approval

  property real nowMs: 0
  property bool captionShowing: false
  // The caption already in the state file when the shell starts is old news.
  property bool primed: false
  readonly property string captionKey: view.caption.key
  onCaptionKeyChanged: {
    if (!primed || view.caption.text === "") return
    // Off and on again restarts the four seconds for a caption that replaces one.
    captionShowing = false
    captionShowing = true
  }

  function refresh() {
    stateFile.reload()
    latchFile.reload()
    generatedFile.reload()
  }

  function decide(decision) {
    var content = Model.decisionFor(root.displayedApproval, decision)
    if (content === null) return "no_approval"
    decisionFile.setText(JSON.stringify(content) + "\n")
    return decision
  }

  Strings { id: strings }
  Roles { id: roles }

  FileView {
    id: stateFile
    path: root.runtimeDir !== "" ? root.runtimeDir + "/state.json" : ""
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: {
      root.stateText = text()
      root.primed = true
    }
    onLoadFailed: {
      root.stateText = null
      root.primed = true
    }
  }

  FileView {
    id: latchFile
    path: root.runtimeDir !== "" ? root.runtimeDir + "/ctl" : ""
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: {
      root.latchText = text()
      root.latchUnreadable = false
    }
    onLoadFailed: function(error) {
      root.latchText = null
      root.latchUnreadable = error !== FileViewError.FileNotFound
    }
  }

  FileView {
    id: generatedFile
    path: root.stateDir + "/generated.json"
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: root.generatedText = text()
    onLoadFailed: root.generatedText = null
  }

  // Written, never read: the requester consumes and deletes it.
  FileView {
    id: decisionFile
    path: root.runtimeDir !== "" ? root.runtimeDir + "/approvals/decision.json" : ""
    preload: false
    atomicWrites: true
    printErrors: false
  }

  ShellIpc {
    target: "tandem"

    function ping(): string { return "pong" }
    function refresh(): string {
      root.refresh()
      return "ok"
    }
    function phase(): string { return root.view.phase }
    function approve(): string { return root.decide("approve") }
    function deny(): string { return root.decide("deny") }
  }

  Timer {
    interval: 4000
    running: root.captionShowing
    onTriggered: root.captionShowing = false
  }

  Timer {
    interval: 1000
    repeat: true
    triggeredOnStart: true
    running: root.displayedApproval !== null
    onTriggered: root.nowMs = Date.now()
  }

  OverlayWindow {
    shown: root.captionShowing || captionCard.opacity > 0
    shownKeyboardFocus: WlrKeyboardFocus.None
    WlrLayershell.namespace: "tandem-captions"
    // Nothing here takes the pointer: clicks go to whatever is underneath.
    mask: Region {}

    CaptionCard {
      id: captionCard
      anchors.horizontalCenter: parent.horizontalCenter
      anchors.bottom: parent.bottom
      anchors.bottomMargin: Style.space(72)
      text: root.view.caption.text
      glyph: root.view.glyph
      glyphColor: roles.color(root.view.role, Commons.Color.popups.text)
      opacity: root.captionShowing ? 1 : 0
      scale: root.captionShowing ? 1 : 0.97
      transformOrigin: Item.Bottom

      Behavior on opacity {
        NumberAnimation { duration: Style.duration(root.captionShowing ? 180 : 120); easing.type: Easing.OutCubic }
      }
      Behavior on scale {
        NumberAnimation {
          duration: Style.duration(root.captionShowing ? 180 : 120)
          easing.type: Easing.Bezier
          easing.bezierCurve: Style.easeOut
        }
      }
    }
  }

  OverlayWindow {
    shown: root.displayedApproval !== null
    // The owner answers with her chords; the card never takes the keyboard.
    shownKeyboardFocus: WlrKeyboardFocus.None
    WlrLayershell.namespace: "tandem-approval"
    mask: Region {}

    ApprovalCard {
      anchors.horizontalCenter: parent.horizontalCenter
      anchors.top: parent.top
      anchors.topMargin: Style.space(72)
      approval: root.displayedApproval
      secondsLeft: root.displayedApproval ? Model.secondsLeft(root.displayedApproval.expiresMs, root.nowMs) : -1
      hints: root.hints
      strings: strings
    }
  }
}
