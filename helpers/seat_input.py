# noqa: SIZE_OK — one file by contract: it runs as `python3 -I`, which keeps the
# script directory off sys.path, so the helper cannot import a sibling module.
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Tandem seat input helper: a virtual pointer on one seat of the nested compositor.

How to run (standard library only, isolated mode):

    python3 -I helpers/seat_input.py --display <nested socket> --socket <control socket>
        [--seat tandem] [--keyboard] [--runtime-dir DIR] [--width N --height N]

It connects only to the display recorded in `<runtime>/seat/display` and never to
the host display in `WAYLAND_DISPLAY`; anything else exits 2 before a socket is
opened. The virtual pointer exists for as long as this process is connected.

Once the devices exist it prints one JSON line (the state object below) on stdout
and serves one-line JSON requests on the control socket:

    {"cmd": "move", "x": N, "y": N}          absolute output pixels, 0 <= x < width
    {"cmd": "button", "button": "left"|"right"|"middle"|<BTN_* code>,
     "state": "pressed"|"released"|1|0}
    {"cmd": "axis", "dy": N}                 vertical scroll, 15 per wheel notch, down is positive
    {"cmd": "release_all"}
    {"cmd": "ping"}

Every request, `ping` included, ends with a `frame` and a `wl_display.sync` round
trip before the reply. A reply is `{"ok": true, "seat", "width", "height", "pressed", "keyboard"}`
or `{"ok": false, "error": <code>, "message": <text>}`. SIGTERM and SIGINT release
every pressed button, remove the control socket and exit 0. `--keyboard` adds one
virtual keyboard that never sends a key.
"""

import argparse
import contextlib
import enum
import json
import math
import os
import select
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Generator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal, TypedDict, assert_never, final

REFUSAL: Final = "refused: not the nested display"
EXIT_FAILURE: Final = 1
EXIT_REFUSED: Final = 2

WAYLAND_TIMEOUT_S: Final = 5.0
CLIENT_TIMEOUT_S: Final = 2.0
KEYMAP_TIMEOUT_S: Final = 10.0
MAX_LINE: Final = 65536

POINTER_MANAGER: Final = "zwlr_virtual_pointer_manager_v1"
POINTER: Final = "zwlr_virtual_pointer_v1"
KEYBOARD_MANAGER: Final = "zwp_virtual_keyboard_manager_v1"
KEYBOARD: Final = "zwp_virtual_keyboard_v1"

DISPLAY_ID: Final = 1
OUTPUT_MODE_CURRENT: Final = 1
KEYMAP_FORMAT_XKB_V1: Final = 1
AXIS_VERTICAL: Final = 0
AXIS_SOURCE_WHEEL: Final = 0
AXIS_SOURCE_CONTINUOUS: Final = 2
WHEEL_NOTCH: Final = 15.0
FIXED_MAX: Final = 8_388_607
NUMBER_MAX: Final = 2**31

BUTTON_CODES: Final[Mapping[str, int]] = {"left": 0x110, "right": 0x111, "middle": 0x112}
BTN_MOUSE_FIRST: Final = 0x110
BTN_MOUSE_LAST: Final = 0x117


class SetupError(Exception):
    """The helper could not create its devices or its control socket."""


class WaylandError(Exception):
    """The compositor connection can no longer be trusted; the helper exits."""


class ErrorCode(enum.StrEnum):
    """Why a control request was answered with `ok: false`."""

    INVALID_JSON = "invalid_json"
    INVALID_REQUEST = "invalid_request"
    UNKNOWN_COMMAND = "unknown_command"
    OUT_OF_RANGE = "out_of_range"
    REQUEST_TOO_LONG = "request_too_long"


class RequestError(Exception):
    """A control request that is refused without touching the compositor."""

    def __init__(self, code: ErrorCode, message: str) -> None:
        super().__init__(message)
        self.code: Final = code
        self.message: Final = message


def default_runtime_dir(env: Mapping[str, str]) -> Path:
    """Tandem's runtime directory, resolved the way src/core/paths.ts resolves it."""
    if override := env.get("TANDEM_RUNTIME_DIR"):
        return Path(override)
    fallback = Path(tempfile.gettempdir()) / f"tandem-runtime-{os.getuid()}"
    return Path(env.get("XDG_RUNTIME_DIR") or fallback) / "tandem"


def display_socket(display: str, xdg_runtime_dir: str | None) -> Path | None:
    """The socket a display name denotes (libwayland's rule), with symlinks resolved."""
    if Path(display).is_absolute():
        return Path(display).resolve()
    if not xdg_runtime_dir:
        return None
    return (Path(xdg_runtime_dir) / display).resolve()


def _same_file(first: Path, second: Path) -> bool:
    try:
        return first.samefile(second)
    except OSError:
        return False


def nested_display_socket(requested: str, runtime_dir: Path, env: Mapping[str, str]) -> Path | None:
    """The socket to connect to, or None unless `requested` is provably the nested display.

    It must be the display recorded in `<runtime>/seat/display` and must not be
    the host display named by `WAYLAND_DISPLAY`, whichever path reaches it.
    """
    try:
        recorded = (runtime_dir / "seat" / "display").read_text(encoding="utf-8").strip()
    except (OSError, UnicodeDecodeError):
        return None
    if not recorded or not requested:
        return None
    xdg_runtime_dir = env.get("XDG_RUNTIME_DIR")
    target = display_socket(requested, xdg_runtime_dir)
    if target is None or target != display_socket(recorded, xdg_runtime_dir):
        return None
    if host := env.get("WAYLAND_DISPLAY"):
        host_socket = display_socket(host, xdg_runtime_dir)
        if host_socket is None or host_socket == target or _same_file(host_socket, target):
            return None
    return target


class ArgType(enum.StrEnum):
    """Wire argument types, named as the protocol XML names them."""

    INT = "int"
    UINT = "uint"
    FIXED = "fixed"
    STRING = "string"
    OBJECT = "object"
    NEW_ID = "new_id"
    FD = "fd"


@dataclass(frozen=True, slots=True)
class Message:
    """One request or event; its index in an interface's tuple is its opcode."""

    name: str
    args: tuple[ArgType, ...]


def _msg(name: str, *args: str) -> Message:
    return Message(name, tuple(ArgType(arg) for arg in args))


# Core interfaces list only the leading messages this helper uses; the four
# vendored interfaces are listed in full, in protocols/*.xml order. A new_id
# without an interface (wl_registry.bind) travels as string, uint, new_id.
REQUESTS: Final[Mapping[str, tuple[Message, ...]]] = {
    "wl_display": (_msg("sync", "new_id"), _msg("get_registry", "new_id")),
    "wl_registry": (_msg("bind", "uint", "string", "uint", "new_id"),),
    "wl_callback": (),
    "wl_seat": (),
    "wl_output": (),
    POINTER_MANAGER: (
        _msg("create_virtual_pointer", "object", "new_id"),
        _msg("destroy"),
        _msg("create_virtual_pointer_with_output", "object", "object", "new_id"),
    ),
    POINTER: (
        _msg("motion", "uint", "fixed", "fixed"),
        _msg("motion_absolute", "uint", "uint", "uint", "uint", "uint"),
        _msg("button", "uint", "uint", "uint"),
        _msg("axis", "uint", "uint", "fixed"),
        _msg("frame"),
        _msg("axis_source", "uint"),
        _msg("axis_stop", "uint", "uint"),
        _msg("axis_discrete", "uint", "uint", "fixed", "int"),
        _msg("destroy"),
    ),
    KEYBOARD_MANAGER: (_msg("create_virtual_keyboard", "object", "new_id"),),
    KEYBOARD: (
        _msg("keymap", "uint", "fd", "uint"),
        _msg("key", "uint", "uint", "uint"),
        _msg("modifiers", "uint", "uint", "uint", "uint"),
        _msg("destroy"),
    ),
}

# wl_seat is bound at version 2 and wl_output at version 1, so these are all
# the events the compositor may send to them.
EVENTS: Final[Mapping[str, tuple[Message, ...]]] = {
    "wl_display": (_msg("error", "object", "uint", "string"), _msg("delete_id", "uint")),
    "wl_registry": (_msg("global", "uint", "string", "uint"), _msg("global_remove", "uint")),
    "wl_callback": (_msg("done", "uint"),),
    "wl_seat": (_msg("capabilities", "uint"), _msg("name", "string")),
    "wl_output": (
        _msg("geometry", "int", "int", "int", "int", "int", "string", "string", "int"),
        _msg("mode", "uint", "int", "int", "int"),
    ),
    POINTER_MANAGER: (),
    POINTER: (),
    KEYBOARD_MANAGER: (),
    KEYBOARD: (),
}

# The keyboard only keeps the seat's keyboard capability: it never types.
NEVER_SENT: Final = frozenset({(KEYBOARD, "key"), (KEYBOARD, "modifiers")})

type WireValue = int | float | str

WORD_SIZE: Final = 4
HEADER_SIZE: Final = 2 * WORD_SIZE


@dataclass(frozen=True, slots=True)
class Request:
    data: bytes
    fds: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class Event:
    object_id: int
    interface: str
    name: str
    args: tuple[WireValue, ...]


def _padding(length: int) -> int:
    return -length % WORD_SIZE


def _pack(value: int, *, signed: bool = False) -> bytes:
    return value.to_bytes(WORD_SIZE, sys.byteorder, signed=signed)


def _word(data: bytes | bytearray, offset: int, *, signed: bool = False) -> int:
    """One 32-bit word in host byte order, which is what Wayland puts on the wire."""
    if offset + WORD_SIZE > len(data):
        raise WaylandError("the compositor sent a truncated message")
    return int.from_bytes(data[offset : offset + WORD_SIZE], sys.byteorder, signed=signed)


def encode_request(object_id: int, interface: str, name: str, values: Sequence[WireValue]) -> Request:
    if (interface, name) in NEVER_SENT:
        raise WaylandError(f"{interface}.{name} must never be sent by this helper")
    opcode, message = next(
        (index, candidate)
        for index, candidate in enumerate(REQUESTS[interface])
        if candidate.name == name
    )
    body = bytearray()
    fds: list[int] = []
    for kind, value in zip(message.args, values, strict=True):
        match kind, value:
            case (ArgType.UINT | ArgType.OBJECT | ArgType.NEW_ID, int()):
                body += _pack(value)
            case (ArgType.INT, int()):
                body += _pack(value, signed=True)
            case (ArgType.FIXED, int() | float()):
                body += _pack(round(value * 256), signed=True)
            case (ArgType.STRING, str()):
                raw = value.encode() + b"\0"
                body += _pack(len(raw)) + raw + bytes(_padding(len(raw)))
            case (ArgType.FD, int()):
                fds.append(value)
            case _:
                raise WaylandError(f"{interface}.{name}: {value!r} is not a valid {kind}")
    size = HEADER_SIZE + len(body)
    return Request(_pack(object_id) + _pack(size << 16 | opcode) + bytes(body), tuple(fds))


def decode_args(types: Sequence[ArgType], body: bytes) -> tuple[WireValue, ...]:
    values: list[WireValue] = []
    offset = 0
    for kind in types:
        match kind:
            case ArgType.UINT | ArgType.OBJECT | ArgType.NEW_ID:
                values.append(_word(body, offset))
                offset += WORD_SIZE
            case ArgType.INT:
                values.append(_word(body, offset, signed=True))
                offset += WORD_SIZE
            case ArgType.FIXED:
                values.append(_word(body, offset, signed=True) / 256)
                offset += WORD_SIZE
            case ArgType.STRING:
                length = _word(body, offset)
                offset += WORD_SIZE
                if offset + length > len(body):
                    raise WaylandError("the compositor sent a truncated string")
                values.append(body[offset : offset + max(length - 1, 0)].decode(errors="replace"))
                offset += length + _padding(length)
            case ArgType.FD:
                raise WaylandError("events that carry a file descriptor are not supported")
            case unreachable:
                assert_never(unreachable)
    return tuple(values)


@final
class WaylandConnection:
    """One client connection: object ids, message framing and round trips.

    Mutable by purpose: it owns the socket, the id allocator and the receive buffer.
    """

    def __init__(self, sock: socket.socket, on_event: Callable[[Event], None]) -> None:
        self._sock = sock
        self._on_event = on_event
        self._objects: dict[int, str] = {DISPLAY_ID: "wl_display"}
        self._free_ids: list[int] = []
        self._next_id = DISPLAY_ID + 1
        self._buffer = bytearray()
        self._answered: set[int] = set()

    def fileno(self) -> int:
        return self._sock.fileno()

    def create(self, interface: str) -> int:
        """Allocate a client object id, reusing ids the compositor has released."""
        if self._free_ids:
            object_id = self._free_ids.pop()
        else:
            object_id = self._next_id
            self._next_id += 1
        self._objects[object_id] = interface
        return object_id

    def send(self, object_id: int, name: str, *values: WireValue) -> None:
        request = encode_request(object_id, self._objects[object_id], name, values)
        try:
            if request.fds:
                sent = socket.send_fds(self._sock, [request.data], list(request.fds))
                if sent != len(request.data):
                    raise WaylandError("a request carrying a file descriptor was cut short")
            else:
                self._sock.sendall(request.data)
        except OSError as error:
            raise WaylandError(f"sending to the compositor failed: {error}") from error

    def dispatch(self) -> None:
        """Read once from the socket and deliver every complete event."""
        try:
            chunk = self._sock.recv(65536)
        except OSError as error:
            raise WaylandError(f"reading from the compositor failed: {error}") from error
        if not chunk:
            raise WaylandError("the compositor closed the connection")
        self._buffer += chunk
        while len(self._buffer) >= HEADER_SIZE:
            object_id, word = _word(self._buffer, 0), _word(self._buffer, WORD_SIZE)
            size, opcode = word >> 16, word & 0xFFFF
            if size < HEADER_SIZE:
                raise WaylandError("the compositor sent a malformed message")
            if len(self._buffer) < size:
                break
            body = bytes(self._buffer[HEADER_SIZE:size])
            del self._buffer[:size]
            self._deliver(object_id, opcode, body)

    def _deliver(self, object_id: int, opcode: int, body: bytes) -> None:
        interface = self._objects.get(object_id)
        events = EVENTS[interface] if interface is not None else ()
        if interface is None or opcode >= len(events):
            raise WaylandError(f"unexpected event {opcode} on object {object_id}")
        message = events[opcode]
        args = decode_args(message.args, body)
        match interface, message.name, args:
            case ("wl_display", "error", (int() as target, int() as code, str() as text)):
                raise WaylandError(f"compositor error {code} on object {target}: {text}")
            case ("wl_display", "delete_id", (int() as released,)):
                if self._objects.pop(released, None) is not None:
                    self._free_ids.append(released)
            case ("wl_callback", "done", _):
                self._answered.add(object_id)
            case _:
                self._on_event(Event(object_id, interface, message.name, args))

    def roundtrip(self) -> None:
        """Send `wl_display.sync` and block until the compositor has answered it."""
        callback = self.create("wl_callback")
        self.send(DISPLAY_ID, "sync", callback)
        while callback not in self._answered:
            self.dispatch()
        self._answered.discard(callback)


@dataclass(frozen=True, slots=True)
class Move:
    x: int
    y: int


@dataclass(frozen=True, slots=True)
class Button:
    """Press or release one button, by Linux input event code."""

    code: int
    pressed: bool


@dataclass(frozen=True, slots=True)
class Axis:
    """Scroll vertically by `dy` wl_pointer axis units; one wheel notch is 15."""

    dy: float


@dataclass(frozen=True, slots=True)
class ReleaseAll:
    """Release every button this helper is holding."""


@dataclass(frozen=True, slots=True)
class Ping:
    """Prove the compositor connection is alive: an empty frame and a round trip."""


type Command = Move | Button | Axis | ReleaseAll | Ping
type Json = bool | int | float | str | list[Json] | dict[str, Json] | None


def _number(value: Json, field: str) -> float:
    match value:
        case bool():
            pass
        case int() if abs(value) <= NUMBER_MAX:
            return float(value)
        case float() if math.isfinite(value) and abs(value) <= NUMBER_MAX:
            return value
        case _:
            pass
    raise RequestError(ErrorCode.INVALID_REQUEST, f"{field} must be a number within ±2^31")


def _button_code(value: Json) -> int:
    match value:
        case str() if value in BUTTON_CODES:
            return BUTTON_CODES[value]
        case bool():
            pass
        case int() if BTN_MOUSE_FIRST <= value <= BTN_MOUSE_LAST:
            return value
        case int():
            raise RequestError(ErrorCode.OUT_OF_RANGE, f"button code {value} is not a mouse button")
        case _:
            pass
    raise RequestError(ErrorCode.INVALID_REQUEST, "button must be left, right, middle or a code")


def _button_pressed(value: Json) -> bool:
    match value:
        case "pressed" | 1:
            return True
        case "released" | 0:
            return False
        case _:
            raise RequestError(ErrorCode.INVALID_REQUEST, "state must be pressed, released, 1 or 0")


def parse_command(line: bytes) -> Command:
    try:
        request: Json = json.loads(line)
    except (ValueError, RecursionError) as error:
        raise RequestError(ErrorCode.INVALID_JSON, "request is not one line of JSON") from error
    match request:
        case {"cmd": "move", "x": x, "y": y}:
            return Move(math.floor(_number(x, "x") + 0.5), math.floor(_number(y, "y") + 0.5))
        case {"cmd": "button", "button": button, "state": state}:
            return Button(_button_code(button), _button_pressed(state))
        case {"cmd": "axis", "dy": dy}:
            distance = _number(dy, "dy")
            if distance == 0 or abs(distance) > FIXED_MAX:
                raise RequestError(ErrorCode.OUT_OF_RANGE, "dy must be non-zero and within ±8388607")
            return Axis(distance)
        case {"cmd": "release_all"}:
            return ReleaseAll()
        case {"cmd": "ping"}:
            return Ping()
        case {"cmd": "move" | "button" | "axis" as cmd}:
            raise RequestError(ErrorCode.INVALID_REQUEST, f"{cmd} is missing a field")
        case {"cmd": str() as cmd}:
            raise RequestError(ErrorCode.UNKNOWN_COMMAND, f"unknown cmd {cmd!r}")
        case _:
            raise RequestError(ErrorCode.INVALID_REQUEST, 'request must be an object with "cmd"')


@dataclass(frozen=True, slots=True)
class Options:
    display: str
    seat: str
    socket: Path
    keyboard: bool
    runtime_dir: Path
    extent: tuple[int, int] | None


@dataclass(frozen=True, slots=True)
class Global:
    name: int
    interface: str
    version: int


class SeatState(TypedDict):
    """The reply to every accepted request, and the ready line on stdout."""

    ok: Literal[True]
    seat: str
    width: int
    height: int
    pressed: list[int]
    keyboard: bool


class Rejection(TypedDict):
    ok: Literal[False]
    error: str
    message: str


def compile_keymap() -> bytes:
    """The default XKB keymap as NUL-terminated text, from `xkbcli compile-keymap`."""
    try:
        result = subprocess.run(
            ["xkbcli", "compile-keymap"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
            timeout=KEYMAP_TIMEOUT_S,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise SetupError(f"xkbcli compile-keymap failed: {error}") from error
    if not result.stdout.strip():
        raise SetupError("xkbcli compile-keymap printed no keymap")
    return result.stdout + b"\0"


@final
class SeatSession:
    """The virtual pointer, and optional idle keyboard, on one named seat.

    Mutable by purpose: it tracks the output size and the buttons it holds down.
    """

    def __init__(self, sock: socket.socket, options: Options) -> None:
        self._conn = WaylandConnection(sock, self._on_event)
        self._globals: list[Global] = []
        self._seat_names: dict[int, str] = {}
        self._follows_output = options.extent is None
        self._extent = options.extent or (0, 0)
        self._pressed: set[int] = set()
        self._seat = options.seat
        self._keyboard = options.keyboard
        self._pointer = self._attach()
        if 0 in self._extent:
            raise SetupError("the output size is unknown; pass --width and --height")

    def fileno(self) -> int:
        return self._conn.fileno()

    def dispatch(self) -> None:
        self._conn.dispatch()

    def _on_event(self, event: Event) -> None:
        match event.interface, event.name, event.args:
            case ("wl_registry", "global", (int() as name, str() as interface, int() as version)):
                self._globals.append(Global(name, interface, version))
            case ("wl_seat", "name", (str() as seat_name,)):
                self._seat_names[event.object_id] = seat_name
            case ("wl_output", "mode", (int() as flags, int() as width, int() as height, _)):
                if self._follows_output and flags & OUTPUT_MODE_CURRENT:
                    self._extent = (width, height)
            case _:
                # wl_seat.capabilities, wl_output.geometry, wl_registry.global_remove:
                # decoded so the stream stays in step, not needed here.
                pass

    def _bind(self, registry: int, found: Global, max_version: int) -> int:
        object_id = self._conn.create(found.interface)
        version = min(found.version, max_version)
        self._conn.send(registry, "bind", found.name, found.interface, version, object_id)
        return object_id

    def _first(self, interface: str) -> Global | None:
        return next((found for found in self._globals if found.interface == interface), None)

    def _require(self, interface: str) -> Global:
        found = self._first(interface)
        if found is None:
            raise SetupError(f"the compositor does not advertise {interface}")
        return found

    def _attach(self) -> int:
        """Create the devices on the named seat and return the pointer's object id."""
        registry = self._conn.create("wl_registry")
        self._conn.send(DISPLAY_ID, "get_registry", registry)
        self._conn.roundtrip()
        for found in self._globals:
            if found.interface == "wl_seat" and found.version >= 2:
                self._bind(registry, found, 2)
        output_global = self._first("wl_output")
        output = None if output_global is None else self._bind(registry, output_global, 1)
        manager_global = self._require(POINTER_MANAGER)
        manager = self._bind(registry, manager_global, 2)
        self._conn.roundtrip()
        seat = next((oid for oid, name in self._seat_names.items() if name == self._seat), None)
        if seat is None:
            advertised = ", ".join(sorted(self._seat_names.values())) or "none"
            raise SetupError(f"no wl_seat named {self._seat!r} (advertised: {advertised})")
        pointer = self._conn.create(POINTER)
        if output is not None and manager_global.version >= 2:
            self._conn.send(manager, "create_virtual_pointer_with_output", seat, output, pointer)
        else:
            self._conn.send(manager, "create_virtual_pointer", seat, pointer)
        if self._keyboard:
            self._attach_idle_keyboard(registry, seat)
        self._conn.roundtrip()
        return pointer

    def _attach_idle_keyboard(self, registry: int, seat: int) -> None:
        manager = self._bind(registry, self._require(KEYBOARD_MANAGER), 1)
        keyboard = self._conn.create(KEYBOARD)
        self._conn.send(manager, "create_virtual_keyboard", seat, keyboard)
        keymap = compile_keymap()
        with os.fdopen(os.memfd_create("tandem-keymap", os.MFD_CLOEXEC), "wb") as memfd:
            memfd.write(keymap)
            memfd.flush()
            self._conn.send(keyboard, "keymap", KEYMAP_FORMAT_XKB_V1, memfd.fileno(), len(keymap))

    def _button(self, now: int, code: int, *, pressed: bool) -> None:
        self._conn.send(self._pointer, "button", now, code, int(pressed))
        if pressed:
            self._pressed.add(code)
        else:
            self._pressed.discard(code)

    def apply(self, command: Command) -> None:
        """Send one command's events, close them with a frame, and wait for the compositor."""
        now = time.monotonic_ns() // 1_000_000 % 2**32
        match command:
            case Ping():
                pass
            case Move(x=x, y=y):
                width, height = self._extent
                if not (0 <= x < width and 0 <= y < height):
                    raise RequestError(
                        ErrorCode.OUT_OF_RANGE, f"({x}, {y}) is outside the {width}x{height} output"
                    )
                self._conn.send(self._pointer, "motion_absolute", now, x, y, width, height)
            case Button(code=code, pressed=pressed):
                if pressed != (code in self._pressed):
                    self._button(now, code, pressed=pressed)
            case Axis(dy=dy):
                notches = dy / WHEEL_NOTCH
                if notches.is_integer():
                    self._conn.send(
                        self._pointer, "axis_discrete", now, AXIS_VERTICAL, dy, int(notches)
                    )
                    self._conn.send(self._pointer, "axis_source", AXIS_SOURCE_WHEEL)
                else:
                    self._conn.send(self._pointer, "axis", now, AXIS_VERTICAL, dy)
                    self._conn.send(self._pointer, "axis_source", AXIS_SOURCE_CONTINUOUS)
            case ReleaseAll():
                for code in sorted(self._pressed):
                    self._button(now, code, pressed=False)
            case unreachable:
                assert_never(unreachable)
        self._conn.send(self._pointer, "frame")
        self._conn.roundtrip()

    def state(self) -> SeatState:
        width, height = self._extent
        return {
            "ok": True,
            "seat": self._seat,
            "width": width,
            "height": height,
            "pressed": sorted(self._pressed),
            "keyboard": self._keyboard,
        }


def _remove_stale_socket(path: Path) -> None:
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(mode):
        raise SetupError(f"{path} exists and is not a socket")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
        probe.settimeout(CLIENT_TIMEOUT_S)
        try:
            probe.connect(str(path))
        except ConnectionRefusedError:
            path.unlink(missing_ok=True)
            return
        except OSError as error:
            raise SetupError(f"cannot check {path}: {error}") from error
    raise SetupError(f"{path} is already served by another process")


@contextlib.contextmanager
def control_listener(path: Path) -> Generator[socket.socket]:
    """Listen on `path` with mode 0600 and remove it again on the way out."""
    _remove_stale_socket(path)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        previous_umask = os.umask(0o177)
        try:
            listener.bind(str(path))
        except OSError as error:
            raise SetupError(f"cannot bind {path}: {error}") from error
        finally:
            os.umask(previous_umask)
        try:
            listener.listen()
            yield listener
        finally:
            path.unlink(missing_ok=True)


def _answer(session: SeatSession, line: bytes) -> SeatState | Rejection:
    try:
        session.apply(parse_command(line))
    except RequestError as rejected:
        return {"ok": False, "error": rejected.code, "message": rejected.message}
    return session.state()


def _send_reply(client: socket.socket, reply: SeatState | Rejection) -> bool:
    try:
        client.sendall(json.dumps(reply).encode() + b"\n")
    except OSError:
        return False
    return True


def _serve_client(session: SeatSession, client: socket.socket, pending: bytearray) -> bool:
    """Answer every complete line the client has sent; False once it is finished."""
    try:
        chunk = client.recv(4096)
    except OSError:
        return False
    if not chunk:
        return False
    pending += chunk
    while (end := pending.find(b"\n")) >= 0:
        line = bytes(pending[:end])
        del pending[: end + 1]
        if not _send_reply(client, _answer(session, line)):
            return False
    if len(pending) > MAX_LINE:
        _send_reply(
            client,
            {"ok": False, "error": ErrorCode.REQUEST_TOO_LONG, "message": "request line is too long"},
        )
        return False
    return True


def serve(session: SeatSession, listener: socket.socket, wake: socket.socket) -> None:
    """Answer control clients and drain compositor events until a signal arrives."""
    clients: dict[int, tuple[socket.socket, bytearray]] = {}
    poller = select.poll()
    for fd in (session.fileno(), listener.fileno(), wake.fileno()):
        poller.register(fd, select.POLLIN)
    try:
        while True:
            for fd, _ in poller.poll():
                if fd == wake.fileno():
                    return
                if fd == session.fileno():
                    session.dispatch()
                elif fd == listener.fileno():
                    client, _ = listener.accept()
                    client.settimeout(CLIENT_TIMEOUT_S)
                    clients[client.fileno()] = (client, bytearray())
                    poller.register(client.fileno(), select.POLLIN)
                elif not _serve_client(session, *clients[fd]):
                    poller.unregister(fd)
                    clients.pop(fd)[0].close()
    finally:
        for client, _ in clients.values():
            client.close()


class _Arguments(argparse.Namespace):
    display: str
    seat: str
    socket: Path
    keyboard: bool
    runtime_dir: Path
    width: int | None
    height: int | None


def parse_options(argv: Sequence[str], env: Mapping[str, str]) -> Options:
    parser = argparse.ArgumentParser(description="Virtual pointer for Tandem's nested seat.")
    parser.add_argument("--display", required=True, help="nested Wayland display name or socket path")
    parser.add_argument("--seat", default="tandem", help="wl_seat name to attach to")
    parser.add_argument("--socket", required=True, type=Path, help="control socket path")
    parser.add_argument("--keyboard", action="store_true", help="also attach an idle keyboard")
    parser.add_argument(
        "--runtime-dir",
        type=Path,
        default=default_runtime_dir(env),
        help="Tandem runtime directory holding seat/display",
    )
    parser.add_argument("--width", type=int, help="output width in pixels, overriding wl_output")
    parser.add_argument("--height", type=int, help="output height in pixels, overriding wl_output")
    parsed = parser.parse_args(argv, namespace=_Arguments())
    extent = None
    if parsed.width is not None or parsed.height is not None:
        if parsed.width is None or parsed.height is None:
            parser.error("--width and --height must be given together")
        extent = (parsed.width, parsed.height)
        if not 1 <= min(extent) <= max(extent) <= NUMBER_MAX:
            parser.error("--width and --height must be between 1 and 2^31")
    return Options(
        parsed.display, parsed.seat, parsed.socket, parsed.keyboard, parsed.runtime_dir, extent
    )


@contextlib.contextmanager
def termination_wake() -> Generator[socket.socket]:
    """A socket that becomes readable when SIGTERM or SIGINT arrives."""
    reader, writer = socket.socketpair()
    with reader, writer:
        writer.setblocking(False)
        signal.set_wakeup_fd(writer.fileno(), warn_on_full_buffer=False)
        for signum in (signal.SIGTERM, signal.SIGINT):
            signal.signal(signum, lambda _signum, _frame: None)
        try:
            yield reader
        finally:
            signal.set_wakeup_fd(-1)


def connect_display(path: Path) -> socket.socket:
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(WAYLAND_TIMEOUT_S)
    try:
        sock.connect(str(path))
    except OSError as error:
        sock.close()
        raise SetupError(f"cannot connect to {path}: {error}") from error
    return sock


def main(argv: Sequence[str]) -> int:
    options = parse_options(argv, os.environ)
    target = nested_display_socket(options.display, options.runtime_dir, os.environ)
    if target is None:
        print(REFUSAL, file=sys.stderr)
        return EXIT_REFUSED
    try:
        with termination_wake() as wake, connect_display(target) as wayland:
            session = SeatSession(wayland, options)
            with control_listener(options.socket) as listener:
                print(json.dumps(session.state()), flush=True)
                serve(session, listener, wake)
                session.apply(ReleaseAll())
    except (SetupError, WaylandError) as failure:
        print(f"seat_input: {failure}", file=sys.stderr)
        return EXIT_FAILURE
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
