# noqa: SIZE_OK — one file by contract: it runs as `python3 -I`, which keeps the
# script directory off sys.path, so the helper cannot import a sibling module.
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Tandem accessibility helper: snapshots and drives the AT-SPI tree of one application.

How to run (standard library plus `gi`, isolated mode): one JSON request as the only
argument, one JSON reply on stdout.

    python3 -I helpers/atspi_helper.py '{"op": "tree", "pid": PID, "max_depth": 20}'
    python3 -I helpers/atspi_helper.py '{"op": "find", "pid": PID, "role": "button", "name": "Toggle"}'
    python3 -I helpers/atspi_helper.py '{"op": "press", "snapshot": S, "ref": R, "toolkits": ["gtk4"]}'
    python3 -I helpers/atspi_helper.py '{"op": "set_text", "snapshot": S, "ref": R, "text": T, "toolkits": [...]}'
    python3 -I helpers/atspi_helper.py '{"op": "extents", "snapshot": S, "ref": R, "toolkits": [...]}'
    python3 -I helpers/atspi_helper.py '{"op": "count"}'      (also: count --json)

`tree` walks the application whose process is PID to at most `max_depth` levels
(default and maximum 20) and records a snapshot: its id (`s<pid>-<hex>`), the pid's
start time (field 22 of /proc/<pid>/stat), the toolkit and every node by its ref
(`r`, `r.0`, `r.0.3`: child indices from the application). A new snapshot of a pid
replaces the previous one, so every ref of the old snapshot becomes stale. `find`
takes the same snapshot and returns the nodes whose role name contains `role`
(any case) and whose name equals `name`. The press, set_text and extents ops accept a ref only
from the current snapshot of its pid, only while that pid's start time is the
recorded one, and only while the node at that path still has the recorded role
and name; otherwise they reply `stale_ref`. They run only for a toolkit listed in
`toolkits` (the caller's capability table), otherwise `unsupported`. Snapshots
live in $TANDEM_AX_STATE_DIR/snapshots.json (default
$XDG_RUNTIME_DIR/tandem/ax).

The registry is asked for its applications and each one for its pid; nothing else
reaches an application whose pid is not PID. A node whose role is password text,
or whose role name mentions a password, is listed as `secret: true` with its role
and nothing more: its name, text, value, interfaces and children are never read,
and every op on its ref is refused.

A failure replies `{"ok": false, "error": <token>, "message": <text>}` and exits
1 (atspi_error, not_applied), 2 (usage), 4 (refused), 5 (stale_ref) or 7 (no_app,
no_tree, unsupported, atspi_unavailable).
"""

import contextlib
import fcntl
import json
import os
import secrets
import sys
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, assert_never

MAX_DEPTH: Final = 20
STORE: Final = "snapshots.json"
ROOT: Final = "r"

EXIT_FAILURE: Final = 1
EXIT_USAGE: Final = 2
EXIT_REFUSED: Final = 4
EXIT_STALE: Final = 5
EXIT_UNAVAILABLE: Final = 7

type Json = bool | int | str | list[Json] | dict[str, Json] | None


class Failure(Exception):
    """A reply with `ok: false`; `code` is the token callers read, `status` the exit status."""

    def __init__(self, code: str, status: int, message: str) -> None:
        super().__init__(message)
        self.code: Final = code
        self.status: Final = status
        self.message: Final = message


def stale(message: str) -> Failure:
    return Failure("stale_ref", EXIT_STALE, message)


@dataclass(frozen=True, slots=True)
class Bus:
    """The `gi.repository.Atspi` namespace and the exception its calls raise."""

    ax: Any
    error: type[Exception]


@dataclass(frozen=True, slots=True)
class Deps:
    connect: Callable[[], Bus]
    start_ticks: Callable[[int], str | None]
    state_dir: Path | None
    new_id: Callable[[int], str]


@dataclass(frozen=True, slots=True)
class Tree:
    pid: int
    max_depth: int


@dataclass(frozen=True, slots=True)
class Find:
    tree: Tree
    role: str | None
    name: str | None


@dataclass(frozen=True, slots=True)
class Target:
    snapshot: str
    ref: str
    pid: int | None
    toolkits: frozenset[str]


@dataclass(frozen=True, slots=True)
class Press:
    target: Target


@dataclass(frozen=True, slots=True)
class SetText:
    target: Target
    text: str


@dataclass(frozen=True, slots=True)
class Extents:
    target: Target


@dataclass(frozen=True, slots=True)
class Count:
    pass


type Request = Tree | Find | Press | SetText | Extents | Count


def _usage(message: str) -> Failure:
    return Failure("usage", EXIT_USAGE, message)


def _field[T](body: dict[str, Any], key: str, kind: type[T], required: bool) -> T | None:
    value = body.get(key)
    if value is None:
        if required:
            raise _usage(f"{key} is required")
        return None
    if not isinstance(value, kind) or isinstance(value, bool) != (kind is bool):
        raise _usage(f"{key} must be a {kind.__name__}")
    return value


def _pid(body: dict[str, Any], required: bool) -> int | None:
    pid = _field(body, "pid", int, required)
    if pid is not None and pid <= 1:
        raise _usage("pid must be a process id above 1")
    return pid


def _target(body: dict[str, Any]) -> Target:
    toolkits = _field(body, "toolkits", list, True) or []
    if not all(isinstance(name, str) for name in toolkits):
        raise _usage("toolkits must be a list of strings")
    snapshot, ref = _field(body, "snapshot", str, True), _field(body, "ref", str, True)
    assert snapshot is not None and ref is not None
    return Target(snapshot, ref, _pid(body, False), frozenset(toolkits))


KEYS: Final = {
    "tree": {"op", "pid", "max_depth"},
    "find": {"op", "pid", "max_depth", "role", "name"},
    "press": {"op", "snapshot", "ref", "pid", "toolkits"},
    "set_text": {"op", "snapshot", "ref", "pid", "toolkits", "text"},
    "extents": {"op", "snapshot", "ref", "pid", "toolkits"},
    "count": {"op"},
}


def parse_request(argv: Sequence[str]) -> Request:
    if list(argv) in (["count"], ["count", "--json"]):
        return Count()
    if len(argv) != 1:
        raise _usage("expected one JSON request as the only argument")
    try:
        body = json.loads(argv[0])
    except json.JSONDecodeError as error:
        raise _usage(f"the request is not JSON: {error}") from error
    if not isinstance(body, dict) or body.get("op") not in KEYS:
        raise _usage(f"the request must be an object whose op is one of {', '.join(KEYS)}")
    op: str = body["op"]
    if unknown := sorted(set(body) - KEYS[op]):
        raise _usage(f"{op} does not take {', '.join(unknown)}")
    match op:
        case "tree" | "find":
            depth = _field(body, "max_depth", int, False)
            if depth is not None and not 0 <= depth <= MAX_DEPTH:
                raise _usage(f"max_depth must be between 0 and {MAX_DEPTH}")
            pid = _pid(body, True)
            assert pid is not None
            tree = Tree(pid, MAX_DEPTH if depth is None else depth)
            return tree if op == "tree" else Find(tree, _field(body, "role", str, False), _field(body, "name", str, False))
        case "press":
            return Press(_target(body))
        case "set_text":
            text = _field(body, "text", str, True)
            assert text is not None
            return SetText(_target(body), text)
        case "extents":
            return Extents(_target(body))
        case _:
            return Count()


def is_password(bus: Bus, role: Any) -> bool:
    """Whether a role marks a secret; only the role itself is looked at."""
    return role == bus.ax.Role.PASSWORD_TEXT or "password" in (bus.ax.role_get_name(role) or "").lower()


def find_application(bus: Bus, pid: int) -> Any | None:
    """The registered application whose process is `pid`, asking nothing else of any other."""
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


def toolkit_key(name: str, version: str) -> str:
    """The name the capability table (config/defaults/ax.json) uses for a toolkit."""
    lowered = name.lower()
    if lowered.startswith("gtk"):
        return f"gtk{version.split('.')[0]}"
    if lowered.startswith("qt"):
        return "qt"
    if "chrom" in lowered:
        return "chromium"
    return lowered or "unknown"


def rect_json(rect: Any) -> dict[str, Json]:
    return {"x": int(rect.x), "y": int(rect.y), "width": int(rect.width), "height": int(rect.height)}


def describe(bus: Bus, node: Any, ref: str, role_name: str) -> dict[str, Json]:
    ax = bus.ax
    interfaces = set(ax.Accessible.get_interfaces(node))
    actions: list[Json] = []
    if "Action" in interfaces:
        actions = [ax.Action.get_action_name(node, index) or "" for index in range(ax.Action.get_n_actions(node))]
    states: list[Json] = [state.value_nick for state in ax.Accessible.get_state_set(node).get_states()]
    extents = rect_json(ax.Component.get_extents(node, ax.CoordType.WINDOW)) if "Component" in interfaces else None
    return {"ref": ref, "role": role_name, "name": ax.Accessible.get_name(node) or "", "states": states,
            "actions": actions, "editable": "EditableText" in interfaces, "extents_window": extents}


def secret_node(ref: str, role_name: str) -> dict[str, Json]:
    return {"ref": ref, "role": role_name, "name": "", "states": [], "actions": [], "editable": False,
            "extents_window": None, "secret": True}


def walk(bus: Bus, app: Any, max_depth: int) -> tuple[list[dict[str, Json]], bool]:
    """Every node down to `max_depth` levels below `app`, in document order."""
    accessible = bus.ax.Accessible
    nodes: list[dict[str, Json]] = []
    truncated = False
    stack: list[tuple[Any, str, int]] = [(app, ROOT, 0)]
    while stack:
        current, ref, depth = stack.pop()
        role = accessible.get_role(current)
        role_name = bus.ax.role_get_name(role) or ""
        if is_password(bus, role):
            nodes.append(secret_node(ref, role_name))
            continue
        nodes.append(describe(bus, current, ref, role_name))
        count = accessible.get_child_count(current)
        if depth == max_depth:
            truncated = truncated or count > 0
            continue
        children = [(accessible.get_child_at_index(current, index), f"{ref}.{index}") for index in range(count)]
        stack.extend((child, child_ref, depth + 1) for child, child_ref in reversed(children) if child is not None)
    return nodes, truncated


def _state_dir(deps: Deps) -> Path:
    if deps.state_dir is None:
        raise _usage("neither TANDEM_AX_STATE_DIR nor XDG_RUNTIME_DIR is set")
    deps.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    return deps.state_dir


@contextlib.contextmanager
def store_lock(deps: Deps) -> Iterator[Path]:
    """Holds the snapshot store's lock; the kernel drops it if this process dies."""
    directory = _state_dir(deps)
    fd = os.open(directory / "snapshots.lock", os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield directory
    finally:
        os.close(fd)


def load_store(directory: Path) -> dict[str, Any]:
    try:
        store = json.loads((directory / STORE).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except json.JSONDecodeError:
        # An unreadable store holds no valid snapshot; the next tree replaces it.
        return {}
    return store if isinstance(store, dict) else {}


def save_store(directory: Path, store: dict[str, Any]) -> None:
    temp = directory / f"{STORE}.{os.getpid()}.tmp"
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        json.dump(store, file)
    os.replace(temp, directory / STORE)


def snapshot(bus: Bus, deps: Deps, tree: Tree) -> dict[str, Json]:
    app = find_application(bus, tree.pid)
    ticks = deps.start_ticks(tree.pid)
    if app is None or ticks is None:
        raise Failure("no_app", EXIT_UNAVAILABLE, f"no application with pid {tree.pid} is on the accessibility bus")
    nodes, truncated = walk(bus, app, tree.max_depth)
    if len(nodes) <= 1:
        raise Failure("no_tree", EXIT_UNAVAILABLE, f"the application with pid {tree.pid} exposes no accessible children")
    toolkit = toolkit_key(bus.ax.Accessible.get_toolkit_name(app) or "", bus.ax.Accessible.get_toolkit_version(app) or "")
    snapshot_id = deps.new_id(tree.pid)
    record = {"snapshot": snapshot_id, "pid": tree.pid, "start_ticks": ticks, "toolkit": toolkit,
              "nodes": {node["ref"]: {key: node[key] for key in ("role", "name", "editable", "actions")}
                        | {"secret": node.get("secret") is True, "component": node["extents_window"] is not None}
                        for node in nodes}}
    with store_lock(deps) as directory:
        store = load_store(directory)
        store[str(tree.pid)] = record
        save_store(directory, store)
    return {"ok": True, "snapshot": snapshot_id, "pid": tree.pid, "start_ticks": ticks, "toolkit": toolkit,
            "truncated": truncated, "nodes": nodes}


def matches(node: dict[str, Json], role: str | None, name: str | None) -> bool:
    if role is not None and role.lower() not in str(node["role"]).lower():
        return False
    return name is None or (node.get("secret") is not True and node["name"] == name)


def recorded(directory: Path, target: Target) -> tuple[dict[str, Any], dict[str, Any]]:
    """The snapshot entry and node record a ref names, read from the store alone."""
    entry = next((app for app in load_store(directory).values()
                  if isinstance(app, dict) and app.get("snapshot") == target.snapshot), None)
    if entry is None:
        raise stale(f"snapshot {target.snapshot} is not the current snapshot of any application")
    if target.pid is not None and entry["pid"] != target.pid:
        raise stale(f"snapshot {target.snapshot} belongs to pid {entry['pid']}, not {target.pid}")
    record = entry["nodes"].get(target.ref)
    if record is None:
        raise stale(f"snapshot {target.snapshot} has no node {target.ref}")
    if record["secret"]:
        raise Failure("refused", EXIT_REFUSED, f"node {target.ref} is secret")
    if entry["toolkit"] not in target.toolkits:
        raise Failure("unsupported", EXIT_UNAVAILABLE, f"toolkit {entry['toolkit']} does not support this op")
    return entry, record


def resolve(bus: Bus, deps: Deps, entry: dict[str, Any], record: dict[str, Any], target: Target) -> Any:
    """The live node a recorded ref names, or stale_ref when anything on its way changed."""
    pid = entry["pid"]
    if deps.start_ticks(pid) != entry["start_ticks"]:
        raise stale(f"process {pid} is not the one snapshot {target.snapshot} was taken of")
    accessible = bus.ax.Accessible
    node = find_application(bus, pid)
    for index in [int(part) for part in target.ref.split(".")[1:]]:
        if node is None or is_password(bus, accessible.get_role(node)) or index >= accessible.get_child_count(node):
            raise stale(f"the path to node {target.ref} changed")
        node = accessible.get_child_at_index(node, index)
    if node is None:
        raise stale(f"node {target.ref} is gone")
    role = accessible.get_role(node)
    if is_password(bus, role) or bus.ax.role_get_name(role) != record["role"] or accessible.get_name(node) != record["name"]:
        raise stale(f"node {target.ref} no longer matches the snapshot")
    return node


def with_bus[T](deps: Deps, use: Callable[[Bus], T]) -> T:
    bus = deps.connect()
    try:
        return use(bus)
    except bus.error as error:
        raise Failure("atspi_error", EXIT_FAILURE, str(error)) from error


def act(deps: Deps, request: Press | SetText | Extents) -> dict[str, Json]:
    target = request.target
    with store_lock(deps) as directory:
        entry, record = recorded(directory, target)
        # Refusals read the store alone: a stale, secret or unsupported ref never reaches the bus.
        match request:
            case Press() if not record["actions"]:
                raise Failure("unsupported", EXIT_UNAVAILABLE, f"node {target.ref} offers no action")
            case SetText() if not record["editable"]:
                raise Failure("unsupported", EXIT_UNAVAILABLE, f"node {target.ref} is not editable text")
            case Extents() if not record["component"]:
                raise Failure("unsupported", EXIT_UNAVAILABLE, f"node {target.ref} has no extents")
        reply: dict[str, Json] = {"ok": True, "snapshot": target.snapshot, "ref": target.ref, "pid": entry["pid"],
                                  "toolkit": entry["toolkit"]}
        return reply | with_bus(deps, lambda bus: dispatch(bus, resolve(bus, deps, entry, record, target), request))


def dispatch(bus: Bus, node: Any, request: Press | SetText | Extents) -> dict[str, Json]:
    ref = request.target.ref
    match request:
        case Press():
            if not bus.ax.Action.do_action(node, 0):
                raise Failure("not_applied", EXIT_FAILURE, f"node {ref} refused action 0")
            return {"pressed": True}
        case SetText(text=text):
            if not bus.ax.EditableText.set_text_contents(node, text):
                raise Failure("not_applied", EXIT_FAILURE, f"node {ref} refused the new contents")
            return {"set": True}
        case Extents():
            return {"extents_window": rect_json(bus.ax.Component.get_extents(node, bus.ax.CoordType.WINDOW))}
        case unreachable:
            assert_never(unreachable)


def find(bus: Bus, deps: Deps, request: Find) -> dict[str, Json]:
    taken = snapshot(bus, deps, request.tree)
    nodes = taken["nodes"]
    assert isinstance(nodes, list)
    return taken | {"nodes": [node for node in nodes if isinstance(node, dict) and matches(node, request.role, request.name)]}


def handle(request: Request, deps: Deps) -> dict[str, Json]:
    match request:
        case Tree():
            return with_bus(deps, lambda bus: snapshot(bus, deps, request))
        case Find():
            return with_bus(deps, lambda bus: find(bus, deps, request))
        case Press() | SetText() | Extents():
            return act(deps, request)
        case Count():
            return with_bus(deps, lambda bus: {"ok": True, "applications": bus.ax.Accessible.get_child_count(bus.ax.get_desktop(0))})
        case unreachable:
            assert_never(unreachable)


def import_atspi() -> Bus:
    """The Atspi 2.0 namespace, imported without connecting to any bus."""
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, GLib

    return Bus(Atspi, GLib.Error)


def connect() -> Bus:
    try:
        bus = import_atspi()
    except (ImportError, ValueError) as error:
        raise Failure("atspi_unavailable", EXIT_UNAVAILABLE, f"AT-SPI 2.0 cannot be imported: {error}") from error
    # 0: connected, 1: already connected; anything else is a failure.
    if bus.ax.init() not in (0, 1):
        raise Failure("atspi_unavailable", EXIT_UNAVAILABLE, "cannot connect to the accessibility bus")
    return bus


def start_ticks(pid: int) -> str | None:
    """Field 22 of /proc/<pid>/stat, or None when the process is gone or a zombie."""
    try:
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
    except (FileNotFoundError, ProcessLookupError):
        return None
    fields = stat[stat.rfind(")") + 2:].split(" ")
    return None if fields[0] == "Z" or len(fields) < 20 else fields[19]


def state_dir_from(environ: dict[str, str]) -> Path | None:
    if environ.get("TANDEM_AX_STATE_DIR"):
        return Path(environ["TANDEM_AX_STATE_DIR"])
    if environ.get("XDG_RUNTIME_DIR"):
        return Path(environ["XDG_RUNTIME_DIR"]) / "tandem" / "ax"
    return None


def real_deps() -> Deps:
    return Deps(connect, start_ticks, state_dir_from(dict(os.environ)), lambda pid: f"s{pid}-{secrets.token_hex(6)}")


def main(argv: Sequence[str], deps: Deps | None = None) -> int:
    try:
        reply, status = handle(parse_request(argv), deps or real_deps()), 0
    except Failure as failure:
        reply, status = {"ok": False, "error": failure.code, "message": failure.message}, failure.status
    sys.stdout.write(json.dumps(reply) + "\n")
    return status


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
