# noqa: SIZE_OK — one file by contract: it runs as `python3 -I`, which keeps the
# script directory off sys.path, so the probe cannot import a sibling module.
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Tandem AT-SPI probe: reads and drives the accessibility tree of one application.

How to run (standard library plus `gi`, isolated mode):

    python3 -I helpers/atspi_probe.py find      --pid PID [--max-depth N]
    python3 -I helpers/atspi_probe.py action    --pid PID [--max-depth N]
    python3 -I helpers/atspi_probe.py set-text  --pid PID --text TEXT [--max-depth N]
    python3 -I helpers/atspi_probe.py read-text --pid PID [--max-depth N]
    python3 -I helpers/atspi_probe.py extents   --pid PID [--max-depth N]

The application is found by its process id alone. The registry is asked for
its list of applications and the bus daemon for each one's pid; no other call
reaches an application whose pid is not PID. The tree is walked depth first to
at most N levels below the application (default and maximum 20).

A node whose role is password text, or whose role name mentions a password, is
counted and nothing more: its name, text, value, interfaces and children are
never read, so it can be neither reported nor chosen as a target.

Targets: the button is the first push or toggle button named `Toggle` that
offers an action; the entry is the first entry or text node that offers
EditableText. `action` runs the button's action 0, `set-text` replaces the
entry's contents, `read-text` returns them, and `extents` returns the button's
rectangle relative to its window (and, for diagnosis, to the screen).

On success one JSON object goes to stdout and the exit status is 0. A failure
prints `{"ok": false, "error": <token>, "message": <text>}` on stderr and exits
1 (the probe failed: no_app, no_tree, no_target, refused, atspi_error), 2 (bad
arguments, before the bus is touched) or 7 (AT-SPI is not available).
"""

import argparse
import enum
import json
import sys
import warnings
from collections import Counter
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Any, Final, NoReturn, assert_never

MAX_DEPTH: Final = 20
BUTTON_NAME: Final = "Toggle"
BUTTON_ROLES: Final = frozenset({"push button", "toggle button", "button"})
ENTRY_ROLES: Final = frozenset({"entry", "text"})
STATE_NAMES: Final = frozenset({"on", "off"})

EXIT_FAILURE: Final = 1
EXIT_USAGE: Final = 2
EXIT_UNAVAILABLE: Final = 7

type Json = bool | int | str | list[Json] | dict[str, Json] | None


class Command(enum.StrEnum):
    FIND = "find"
    ACTION = "action"
    SET_TEXT = "set-text"
    READ_TEXT = "read-text"
    EXTENTS = "extents"


class ProbeError(Exception):
    """The probe could not do what it was asked; `code` is the token callers read."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code: Final = code
        self.message: Final = message


class UsageError(Exception):
    pass


@dataclass(frozen=True, slots=True)
class Request:
    command: Command
    pid: int
    max_depth: int
    text: str | None


@dataclass(frozen=True, slots=True)
class Bus:
    """The `gi.repository.Atspi` namespace and the exception its calls raise."""

    ax: Any
    error: type[Exception]


@dataclass(frozen=True, slots=True)
class Node:
    accessible: Any
    depth: int
    role_name: str
    # None for a password node: nothing of it is read.
    name: str | None


@dataclass(frozen=True, slots=True)
class Tree:
    nodes: tuple[Node, ...]
    truncated: bool
    password_nodes: int

    def readable(self) -> Iterator[Node]:
        return (node for node in self.nodes if node.name is not None)


def is_password(bus: Bus, role: Any) -> bool:
    """Whether a role marks a secret; only the role itself is looked at."""
    return role == bus.ax.Role.PASSWORD_TEXT or "password" in (bus.ax.role_get_name(role) or "").lower()


def find_application(bus: Bus, pid: int) -> Any | None:
    """The registered application whose process is `pid`, asking nothing of any other."""
    accessible = bus.ax.Accessible
    desktop = bus.ax.get_desktop(0)
    for index in range(accessible.get_child_count(desktop)):
        app = accessible.get_child_at_index(desktop, index)
        if app is None:
            continue
        try:
            app_pid = accessible.get_process_id(app)
        except bus.error:
            continue
        if app_pid == pid:
            return app
    return None


def walk(bus: Bus, root: Any, max_depth: int) -> Tree:
    """Every node down to `max_depth` levels below `root`, in document order."""
    accessible = bus.ax.Accessible
    nodes: list[Node] = []
    truncated = False
    passwords = 0
    stack: list[tuple[Any, int]] = [(root, 0)]
    while stack:
        current, depth = stack.pop()
        role = accessible.get_role(current)
        role_name = bus.ax.role_get_name(role) or ""
        if is_password(bus, role):
            nodes.append(Node(current, depth, role_name, None))
            passwords += 1
            continue
        nodes.append(Node(current, depth, role_name, accessible.get_name(current) or ""))
        count = accessible.get_child_count(current)
        if depth == max_depth:
            truncated = truncated or count > 0
            continue
        children = [accessible.get_child_at_index(current, index) for index in range(count)]
        stack.extend((child, depth + 1) for child in reversed(children) if child is not None)
    return Tree(tuple(nodes), truncated, passwords)


def _interfaces(bus: Bus, node: Node) -> list[str]:
    return list(bus.ax.Accessible.get_interfaces(node.accessible))


def _action_name(bus: Bus, node: Node, index: int) -> str:
    """The name of action `index`.

    The binding's `get_action_name` is the deprecated `atspi_action_get_name`
    that shadows it, and the one undeprecated alternative, `get_localized_name`,
    fails on Qt 6 (its bridge answers "No such object path", measured
    2026-12-19). So this call stays and only its DeprecationWarning is muted:
    stderr carries nothing but the probe's JSON failure line.
    """
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        return bus.ax.Action.get_action_name(node.accessible, index) or ""


def _action_names(bus: Bus, node: Node) -> list[str]:
    return [_action_name(bus, node, index) for index in range(bus.ax.Action.get_n_actions(node.accessible))]


def select_button(bus: Bus, tree: Tree) -> Node | None:
    for node in tree.readable():
        if node.role_name in BUTTON_ROLES and node.name == BUTTON_NAME and "Action" in _interfaces(bus, node):
            if bus.ax.Action.get_n_actions(node.accessible) > 0:
                return node
    return None


def select_entry(bus: Bus, tree: Tree) -> Node | None:
    for node in tree.readable():
        if node.role_name in ENTRY_ROLES and "EditableText" in _interfaces(bus, node):
            return node
    return None


def state_of(tree: Tree) -> str | None:
    """The fixture's on/off label, read from the name of the node that shows it."""
    for node in tree.readable():
        if node.name in STATE_NAMES and node.role_name not in BUTTON_ROLES | ENTRY_ROLES:
            return node.name
    return None


def rect_json(rect: Any) -> dict[str, Json]:
    return {"x": int(rect.x), "y": int(rect.y), "width": int(rect.width), "height": int(rect.height)}


def survey(bus: Bus, pid: int, max_depth: int) -> dict[str, Json]:
    app = find_application(bus, pid)
    if app is None:
        return {"ok": True, "pid": pid, "found": False, "node_count": 0, "no_tree": True, "truncated": False,
                "password_nodes": 0, "roles": {}, "button": None, "entry": None, "state": None}
    tree = walk(bus, app, max_depth)
    button = select_button(bus, tree)
    entry = select_entry(bus, tree)
    roles = Counter(node.role_name for node in tree.nodes)
    return {
        "ok": True,
        "pid": pid,
        "found": True,
        "node_count": len(tree.nodes),
        "no_tree": len(tree.nodes) <= 1,
        "truncated": tree.truncated,
        "password_nodes": tree.password_nodes,
        "roles": dict(sorted(roles.items())),
        "button": None if button is None else {"role": button.role_name, "depth": button.depth, "actions": _action_names(bus, button)},
        "entry": None if entry is None else {"role": entry.role_name, "depth": entry.depth},
        "state": state_of(tree),
    }


def target_tree(bus: Bus, pid: int, max_depth: int) -> Tree:
    app = find_application(bus, pid)
    if app is None:
        raise ProbeError("no_app", f"no application with pid {pid} is on the accessibility bus")
    tree = walk(bus, app, max_depth)
    if len(tree.nodes) <= 1:
        raise ProbeError("no_tree", f"the application with pid {pid} exposes no accessible children")
    return tree


def _require(node: Node | None, what: str) -> Node:
    if node is None:
        raise ProbeError("no_target", f"no {what} was found in the tree")
    return node


def run(request: Request, bus: Bus) -> dict[str, Json]:
    match request.command:
        case Command.FIND:
            return survey(bus, request.pid, request.max_depth)
        case Command.ACTION:
            tree = target_tree(bus, request.pid, request.max_depth)
            button = _require(select_button(bus, tree), f"button named {BUTTON_NAME}")
            name = _action_name(bus, button, 0)
            if not bus.ax.Action.do_action(button.accessible, 0):
                raise ProbeError("refused", f"the button refused action 0 ({name})")
            return {"ok": True, "action": name}
        case Command.SET_TEXT:
            tree = target_tree(bus, request.pid, request.max_depth)
            entry = _require(select_entry(bus, tree), "editable entry")
            if not bus.ax.EditableText.set_text_contents(entry.accessible, request.text or ""):
                raise ProbeError("refused", "the entry refused the new contents")
            return {"ok": True}
        case Command.READ_TEXT:
            tree = target_tree(bus, request.pid, request.max_depth)
            entry = _require(select_entry(bus, tree), "editable entry")
            count = bus.ax.Text.get_character_count(entry.accessible)
            return {"ok": True, "text": bus.ax.Text.get_text(entry.accessible, 0, count) or ""}
        case Command.EXTENTS:
            tree = target_tree(bus, request.pid, request.max_depth)
            button = _require(select_button(bus, tree), f"button named {BUTTON_NAME}")
            if "Component" not in _interfaces(bus, button):
                raise ProbeError("no_target", "the button has no Component interface")
            component, coords = bus.ax.Component, bus.ax.CoordType
            return {
                "ok": True,
                "window": rect_json(component.get_extents(button.accessible, coords.WINDOW)),
                "screen": rect_json(component.get_extents(button.accessible, coords.SCREEN)),
            }
        case unreachable:
            assert_never(unreachable)


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise UsageError(message)


def _pid(text: str) -> int:
    value = int(text)
    if value <= 1:
        raise ValueError(text)
    return value


def parse_args(argv: Sequence[str]) -> Request:
    parser = _Parser(prog="atspi_probe.py", add_help=False)
    parser.add_argument("command", choices=[command.value for command in Command])
    parser.add_argument("--pid", type=_pid, required=True)
    parser.add_argument("--max-depth", type=int, default=MAX_DEPTH)
    parser.add_argument("--text")
    args = parser.parse_args(argv)
    command = Command(args.command)
    if not 0 <= args.max_depth <= MAX_DEPTH:
        raise UsageError(f"--max-depth must be between 0 and {MAX_DEPTH}")
    if (command is Command.SET_TEXT) != (args.text is not None):
        raise UsageError("--text is required by set-text and accepted by nothing else")
    return Request(command, args.pid, args.max_depth, args.text)


def import_atspi() -> Bus:
    """The Atspi 2.0 namespace, imported without connecting to any bus."""
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, GLib

    return Bus(Atspi, GLib.Error)


def _fail(code: str, message: str, status: int) -> int:
    sys.stderr.write(json.dumps({"ok": False, "error": code, "message": message}) + "\n")
    return status


def main(argv: Sequence[str]) -> int:
    try:
        request = parse_args(argv)
    except UsageError as error:
        return _fail("usage", str(error), EXIT_USAGE)
    try:
        bus = import_atspi()
    except (ImportError, ValueError) as error:
        return _fail("unavailable", f"AT-SPI 2.0 cannot be imported: {error}", EXIT_UNAVAILABLE)
    # 0: connected, 1: already connected; anything else is a failure.
    if bus.ax.init() not in (0, 1):
        return _fail("unavailable", "cannot connect to the accessibility bus", EXIT_UNAVAILABLE)
    try:
        result = run(request, bus)
    except ProbeError as error:
        return _fail(error.code, error.message, EXIT_FAILURE)
    except bus.error as error:
        return _fail("atspi_error", str(error), EXIT_FAILURE)
    sys.stdout.write(json.dumps(result) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
