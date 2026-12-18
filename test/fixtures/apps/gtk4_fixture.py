#!/usr/bin/env python3
"""GTK 4 fixture window: an entry, a Toggle button and a label.

Everything that happens to it is appended to --log as one JSON object per
line, flushed at once, so a test can assert what the window received.
"""

import argparse
import json
import signal
import sys

import gi

gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
from gi.repository import Gdk, Gio, GLib, Gtk  # noqa: E402

MODIFIERS = (
    (Gdk.ModifierType.SHIFT_MASK, "shift"),
    (Gdk.ModifierType.CONTROL_MASK, "ctrl"),
    (Gdk.ModifierType.ALT_MASK, "alt"),
    (Gdk.ModifierType.SUPER_MASK, "super"),
)

CSS = b"window.signalled { background-color: #7a1f1f; }"


class Fixture:
    def __init__(self, fixture_id, log):
        self.fixture_id = fixture_id
        self.log = log
        self.window = None
        self.entry = None
        self.button = None
        self.logged_bounds = None

    def emit(self, event, **fields):
        self.log.write(json.dumps({"event": event, **fields}) + "\n")
        self.log.flush()

    def build(self, app):
        self.window = Gtk.ApplicationWindow(application=app)
        self.window.set_title(f"tandem-fixture-{self.fixture_id}")
        self.window.set_default_size(640, 480)

        provider = Gtk.CssProvider()
        provider.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )

        self.entry = Gtk.Entry()
        self.button = Gtk.Button(label="Toggle")
        label = Gtk.Label(label="off")
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        for side in ("top", "bottom", "start", "end"):
            getattr(box, f"set_margin_{side}")(24)
        for child in (self.entry, self.button, label):
            box.append(child)
        self.window.set_child(box)

        self.entry.connect("changed", lambda entry: self.emit("text", text=entry.get_text()))
        self.button.connect("clicked", lambda _button: self.toggle(label))

        keys = Gtk.EventControllerKey()
        keys.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        keys.connect("key-pressed", self.on_key)
        self.window.add_controller(keys)

        clicks = Gtk.GestureClick(button=0)
        clicks.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        clicks.connect("pressed", self.on_click)
        self.window.add_controller(clicks)

        self.window.connect("notify::is-active", self.on_active)
        # The compositor may resize the window after it opens; each layout
        # that moves a widget is logged, so the last alloc lines are current.
        self.window.add_tick_callback(self.on_layout)
        self.window.present()
        self.window.get_surface().connect("layout", self.on_resized)

    def toggle(self, label):
        state = "on" if label.get_text() == "off" else "off"
        label.set_text(state)
        self.emit("toggle", state=state)

    def on_key(self, _controller, keyval, _keycode, state):
        modifiers = [name for mask, name in MODIFIERS if state & mask]
        self.emit("key", key=Gdk.keyval_name(keyval), modifiers=modifiers)
        return False

    def widget_name(self, widget):
        while widget is not None:
            if widget is self.button:
                return "button"
            if widget is self.entry:
                return "entry"
            widget = widget.get_parent()
        return "window"

    def on_click(self, _gesture, _presses, x, y):
        picked = self.window.pick(x, y, Gtk.PickFlags.DEFAULT)
        self.emit("click", x=round(x), y=round(y), widget=self.widget_name(picked))

    def on_active(self, window, _param):
        self.emit("focus_gained" if window.is_active() else "focus_lost")

    def on_resized(self, _surface, _width, _height):
        self.window.add_tick_callback(self.on_layout)

    def on_layout(self, _widget, _clock):
        named = (("button", self.button), ("entry", self.entry))
        # Before the first size allocation every widget reports a width of 0.
        if any(widget.get_width() <= 0 for _name, widget in named):
            return GLib.SOURCE_CONTINUE
        bounds = []
        for name, widget in named:
            _ok, rect = widget.compute_bounds(self.window)
            box = (rect.get_x(), rect.get_y(), rect.get_width(), rect.get_height())
            bounds.append((name, *map(round, box)))
        if bounds != self.logged_bounds:
            self.logged_bounds = bounds
            for name, x, y, width, height in bounds:
                self.emit("alloc", widget=name, x=x, y=y, width=width, height=height)
        return GLib.SOURCE_REMOVE

    def on_usr1(self):
        self.window.add_css_class("signalled")
        self.emit("signal", name="SIGUSR1")
        return GLib.SOURCE_CONTINUE

    def on_usr2(self):
        self.window.set_title(self.window.get_title() + "-retitled")
        self.emit("signal", name="SIGUSR2")
        return GLib.SOURCE_CONTINUE


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--id", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--app-id", default="org.tandem.fixture")
    args = parser.parse_args()

    with open(args.log, "a", encoding="utf-8") as log:
        fixture = Fixture(args.id, log)
        # NON_UNIQUE: every launch is its own process with its own window.
        app = Gtk.Application(application_id=args.app_id, flags=Gio.ApplicationFlags.NON_UNIQUE)
        app.connect("activate", fixture.build)

        def on_term():
            app.quit()
            return GLib.SOURCE_REMOVE

        # GLib delivers these in the main loop, where touching widgets is safe.
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR1, fixture.on_usr1)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR2, fixture.on_usr2)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, on_term)
        return app.run(None)


if __name__ == "__main__":
    sys.exit(main())
