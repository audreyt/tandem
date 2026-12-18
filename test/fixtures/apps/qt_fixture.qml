// Qt Quick fixture window for qml6: a text field, a Toggle button and a label.
// Run as `qml6 qt_fixture.qml -- --id ID`. It logs the same JSON lines as the
// GTK fixture through console.log; launch.sh sets QT_MESSAGE_PATTERN to the
// bare message and sends the output to the fixture's log file.
import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

ApplicationWindow {
    id: win

    readonly property string fixtureId: {
        const args = Qt.application.arguments
        const at = args.indexOf("--id")
        return at >= 0 && at + 1 < args.length ? args[at + 1] : "unnamed"
    }
    property bool allocLogged: false

    function emit(event, fields) {
        console.log(JSON.stringify(Object.assign({ event: event }, fields)))
    }

    function logKey(event) {
        const modifiers = []
        if (event.modifiers & Qt.ShiftModifier) modifiers.push("shift")
        if (event.modifiers & Qt.ControlModifier) modifiers.push("ctrl")
        if (event.modifiers & Qt.AltModifier) modifiers.push("alt")
        if (event.modifiers & Qt.MetaModifier) modifiers.push("super")
        emit("key", { key: event.text, code: event.key, modifiers: modifiers })
        event.accepted = false
    }

    function logClick(item, x, y, widget) {
        const at = item.mapToItem(null, x, y)
        emit("click", { x: Math.round(at.x), y: Math.round(at.y), widget: widget })
    }

    function logAlloc(item, widget) {
        const at = item.mapToItem(null, 0, 0)
        emit("alloc", {
            widget: widget,
            x: Math.round(at.x),
            y: Math.round(at.y),
            width: Math.round(item.width),
            height: Math.round(item.height)
        })
    }

    visible: true
    width: 640
    height: 480
    title: "tandem-fixture-" + fixtureId

    onActiveChanged: emit(active ? "focus_gained" : "focus_lost", {})

    // The first swapped frame is the first moment the layout is final.
    onFrameSwapped: {
        if (allocLogged || toggle.width <= 0) return
        allocLogged = true
        logAlloc(toggle, "button")
        logAlloc(field, "entry")
    }

    TapHandler {
        parent: win.contentItem
        onTapped: (point) => win.logClick(win.contentItem, point.position.x, point.position.y, "window")
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: 24
        spacing: 12

        TextField {
            id: field
            Layout.fillWidth: true
            focus: true
            Keys.onPressed: (event) => win.logKey(event)
            onPressed: (event) => win.logClick(field, event.x, event.y, "entry")
            onTextChanged: win.emit("text", { text: text })
        }

        Button {
            id: toggle
            text: "Toggle"
            Keys.onPressed: (event) => win.logKey(event)
            onClicked: {
                win.logClick(toggle, pressX, pressY, "button")
                state.text = state.text === "off" ? "on" : "off"
                win.emit("toggle", { state: state.text })
            }
        }

        Label {
            id: state
            text: "off"
        }

        Item {
            Layout.fillHeight: true
        }
    }
}
