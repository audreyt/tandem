# noqa: SIZE_OK — one file by contract: the plan names exactly this test file,
# and `python3 -I` keeps a sibling support module unimportable.
"""Contract tests for helpers/seat_input.py, offline against a fake compositor.

`python3 -I` keeps the working directory off sys.path, so run this file directly
or through discovery:

    python3 -I helpers/test_seat_input.py
    python3 -I -B -m unittest discover -s helpers -p 'test_seat_input.py'

`python3 -I -m unittest helpers/test_seat_input.py` cannot work: unittest turns the
path into the module name `helpers.test_seat_input`, which isolated mode cannot import.
"""

import contextlib
import importlib.util
import json
import os
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from types import ModuleType

HELPER = Path(__file__).resolve().with_name("seat_input.py")
PROTOCOLS = HELPER.parent.parent / "protocols"
VENDORED = ("wlr-virtual-pointer-unstable-v1.xml", "virtual-keyboard-unstable-v1.xml")
SYSTEM_WAYLAND_XML = Path("/usr/share/wayland/wayland.xml")
TIMEOUT_S = 10.0

POINTER_MANAGER = "zwlr_virtual_pointer_manager_v1"
POINTER = "zwlr_virtual_pointer_v1"
KEYBOARD_MANAGER = "zwp_virtual_keyboard_manager_v1"
KEYBOARD = "zwp_virtual_keyboard_v1"
FRAME = (POINTER, "frame", ())
SYNC = ("wl_display", "sync", ())
OWNER_SEAT, OUTPUT, TANDEM_SEAT, POINTER_GLOBAL, KEYBOARD_GLOBAL = 1, 2, 3, 4, 5

type Json = bool | int | float | str | list[Json] | dict[str, Json] | None
type Recorded = tuple[str, str, tuple[int | float | str | bytes, ...]]
type WireMessages = list[tuple[str, tuple[str, ...]]]


def load_helper() -> ModuleType:
    spec = importlib.util.spec_from_file_location("seat_input", HELPER)
    if spec is None or spec.loader is None:
        raise ImportError(str(HELPER))
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    sys.dont_write_bytecode = True  # keep helpers/__pycache__ out of the working tree
    spec.loader.exec_module(module)
    return module


seat_input = load_helper()


def interfaces(path: Path) -> dict[str, ET.Element]:
    return {element.get("name", ""): element for element in ET.parse(path).getroot().findall("interface")}


def wire_messages(interface: ET.Element, kind: str) -> WireMessages:
    """Message names and wire argument types in opcode order, as the XML declares them."""
    messages: WireMessages = []
    for message in interface.findall(kind):
        types: list[str] = []
        for arg in message.findall("arg"):
            if arg.get("type") == "new_id" and arg.get("interface") is None:
                types += ["string", "uint"]
            types.append(arg.get("type", ""))
        messages.append((message.get("name", ""), tuple(types)))
    return messages


def table(interface: str, kind: str) -> WireMessages:
    tables = seat_input.REQUESTS if kind == "request" else seat_input.EVENTS
    return [(message.name, tuple(str(arg) for arg in message.args)) for message in tables[interface]]


class ProtocolTableTest(unittest.TestCase):
    def test_vendored_interfaces_match_the_protocol_xml_exactly(self) -> None:
        for file_name in VENDORED:
            for name, element in interfaces(PROTOCOLS / file_name).items():
                for kind in ("request", "event"):
                    with self.subTest(interface=name, kind=kind):
                        self.assertEqual(table(name, kind), wire_messages(element, kind))

    @unittest.skipUnless(SYSTEM_WAYLAND_XML.is_file(), "wayland.xml is not installed here")
    def test_core_interfaces_are_opcode_prefixes_of_wayland_xml(self) -> None:
        core = interfaces(SYSTEM_WAYLAND_XML)
        for name in ("wl_display", "wl_registry", "wl_callback", "wl_seat", "wl_output"):
            for kind in ("request", "event"):
                with self.subTest(interface=name, kind=kind):
                    ours = table(name, kind)
                    self.assertEqual(ours, wire_messages(core[name], kind)[: len(ours)])

    def test_encoder_refuses_to_type_on_the_keyboard(self) -> None:
        for name, values in (("key", (0, 30, 1)), ("modifiers", (0, 0, 0, 0))):
            with self.subTest(request=name), self.assertRaises(seat_input.WaylandError):
                seat_input.encode_request(7, KEYBOARD, name, values)


def u32(value: int) -> bytes:
    return struct.pack("=I", value)


def i32(value: int) -> bytes:
    return struct.pack("=i", value)


def wl_string(text: str) -> bytes:
    raw = text.encode() + b"\0"
    return u32(len(raw)) + raw + bytes(-len(raw) % 4)


def event(object_id: int, opcode: int, *parts: bytes) -> bytes:
    body = b"".join(parts)
    return struct.pack("=II", object_id, (8 + len(body)) << 16 | opcode) + body


def request_signatures() -> dict[str, list[tuple[str, list[tuple[str, str | None]]]]]:
    """How the fake compositor decodes requests: core by hand, the rest from the vendored XML."""
    signatures: dict[str, list[tuple[str, list[tuple[str, str | None]]]]] = {
        "wl_display": [
            ("sync", [("new_id", "wl_callback")]),
            ("get_registry", [("new_id", "wl_registry")]),
        ],
        "wl_registry": [("bind", [("uint", None), ("string", None), ("uint", None), ("new_id", None)])],
    }
    for file_name in VENDORED:
        for name, element in interfaces(PROTOCOLS / file_name).items():
            signatures[name] = [
                (
                    request.get("name", ""),
                    [(arg.get("type", ""), arg.get("interface")) for arg in request.findall("arg")],
                )
                for request in element.findall("request")
            ]
    return signatures


class FakeCompositor(threading.Thread):
    """A one-client Wayland server that records every request it decodes.

    It advertises seat `owner` before seat `tandem`, and an output whose current
    mode is 1280x800 followed by a 640x480 mode that is not current.
    """

    def __init__(self, path: Path, pointer_manager_version: int) -> None:
        super().__init__(daemon=True)
        self.globals = [
            (OWNER_SEAT, "wl_seat", 9),
            (OUTPUT, "wl_output", 4),
            (TANDEM_SEAT, "wl_seat", 9),
            (POINTER_GLOBAL, POINTER_MANAGER, pointer_manager_version),
            (KEYBOARD_GLOBAL, KEYBOARD_MANAGER, 1),
        ]
        self.seat_names = {OWNER_SEAT: "owner", TANDEM_SEAT: "tandem"}
        self.signatures = request_signatures()
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(str(path))
        self.listener.listen(1)
        self.connection: socket.socket | None = None
        self.objects = {1: "wl_display"}
        self.bound: dict[int, int] = {}
        self.fds: list[int] = []
        self.serial = 0
        self.next_mode: tuple[int, int] | None = None
        self.failure: Exception | None = None
        self._lock = threading.Lock()
        self._requests: list[Recorded] = []
        self._taken = 0

    def take_new_requests(self) -> list[Recorded]:
        with self._lock:
            fresh = self._requests[self._taken :]
            self._taken = len(self._requests)
        return fresh

    def drop_client(self) -> None:
        if self.connection is not None:
            self.connection.shutdown(socket.SHUT_RDWR)

    def close(self) -> None:
        for sock in (self.listener, self.connection):
            if sock is not None:
                with contextlib.suppress(OSError):
                    sock.shutdown(socket.SHUT_RDWR)
        self.join(TIMEOUT_S)
        self.listener.close()
        if self.connection is not None:
            self.connection.close()
        if self.failure is not None:
            raise self.failure

    def run(self) -> None:
        try:
            self.connection, _ = self.listener.accept()
            buffer = b""
            while True:
                data, fds, _, _ = socket.recv_fds(self.connection, 65536, 4)
                self.fds += fds
                if not data:
                    return
                buffer += data
                while len(buffer) >= 8:
                    object_id, word = struct.unpack_from("=II", buffer)
                    size = word >> 16
                    if size < 8:
                        raise AssertionError(f"request with impossible size {size}")
                    if len(buffer) < size:
                        break
                    self._handle(object_id, word & 0xFFFF, buffer[8:size])
                    buffer = buffer[size:]
        except OSError:
            return
        except Exception as error:  # noqa: BROAD_EXCEPT_OK — re-raised on the test thread by close()
            self.failure = error
            self.drop_client()

    def _send(self, *events: bytes) -> None:
        if self.connection is not None:
            self.connection.sendall(b"".join(events))

    def _handle(self, object_id: int, opcode: int, body: bytes) -> None:
        interface = self.objects[object_id]
        name, signature = self.signatures[interface][opcode]
        args: list[int | float | str | bytes] = []
        offset = 0
        for kind, target in signature:
            if kind == "fd":
                with os.fdopen(self.fds.pop(0), "rb") as shared:
                    args.append(os.pread(shared.fileno(), 1 << 20, 0))
                continue
            if kind == "string":
                (length,) = struct.unpack_from("=I", body, offset)
                args.append(body[offset + 4 : offset + 3 + length].decode())
                offset += 4 + length + (-length % 4)
                continue
            (raw,) = struct.unpack_from("=i" if kind in ("int", "fixed") else "=I", body, offset)
            offset += 4
            args.append(raw / 256 if kind == "fixed" else raw)
            if kind == "new_id":
                self.objects[raw] = target or str(args[1])
        if offset != len(body):
            raise AssertionError(f"{interface}.{name} has {len(body) - offset} unexpected bytes")
        with self._lock:
            self._requests.append((interface, name, tuple(args)))
        self._respond(interface, name, args)

    def _respond(self, interface: str, name: str, args: list[int | float | str | bytes]) -> None:
        match interface, name, args:
            case ("wl_display", "get_registry", [int() as registry]):
                self._send(
                    *(
                        event(registry, 0, u32(global_name), wl_string(global_interface), u32(version))
                        for global_name, global_interface, version in self.globals
                    )
                )
            case ("wl_display", "sync", [int() as callback]):
                announced = b""
                if self.next_mode is not None:
                    width, height = self.next_mode
                    self.next_mode = None
                    announced = event(self.bound[OUTPUT], 1, u32(1), i32(width), i32(height), i32(60000))
                self.serial += 1
                del self.objects[callback]
                self._send(announced, event(callback, 0, u32(self.serial)), event(1, 1, u32(callback)))
            case ("wl_registry", "bind", [int() as global_name, "wl_seat", int() as version, int() as seat]):
                self.bound[global_name] = seat
                named = event(seat, 1, wl_string(self.seat_names[global_name])) if version >= 2 else b""
                self._send(event(seat, 0, u32(0)), named)
            case ("wl_registry", "bind", [int() as global_name, "wl_output", int() as version, int() as output]):
                self.bound[global_name] = output
                geometry = event(
                    output, 0, i32(0), i32(0), i32(340), i32(210), i32(0), wl_string("Fake"), wl_string("One"), i32(0)
                )
                current = event(output, 1, u32(1), i32(1280), i32(800), i32(60000))
                other = event(output, 1, u32(0), i32(640), i32(480), i32(60000))
                since_2 = event(output, 3, i32(1)) + event(output, 2) if version >= 2 else b""
                self._send(geometry, current, other, since_2)
            case ("wl_registry", "bind", [int() as global_name, _, _, int() as bound]):
                self.bound[global_name] = bound
            case _:
                pass


def read_line(fd: int) -> bytes:
    """One line from a pipe; fails instead of hanging when it never arrives."""
    line = b""
    while not line.endswith(b"\n"):
        ready, _, _ = select.select([fd], [], [], TIMEOUT_S)
        if not ready:
            raise AssertionError("timed out waiting for a line")
        chunk = os.read(fd, 4096)
        if not chunk:
            raise AssertionError(f"stream closed after {line!r}")
        line += chunk
    return line


def wire(requests: list[Recorded]) -> list[Recorded]:
    """Recorded requests without the fields that differ per run: timestamps and callback ids."""
    comparable: list[Recorded] = []
    for interface, name, args in requests:
        if name in ("motion_absolute", "button", "axis", "axis_discrete"):
            comparable.append((interface, name, args[1:]))
        elif name == "sync":
            comparable.append((interface, name, ()))
        else:
            comparable.append((interface, name, args))
    return comparable


class HelperCase(unittest.TestCase):
    """A scratch XDG runtime directory whose host display is `wayland-host`."""

    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory(prefix="seat-input-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.control = self.root / "control.sock"
        self.env = {
            "PATH": os.environ["PATH"],
            "XDG_RUNTIME_DIR": str(self.root),
            "WAYLAND_DISPLAY": "wayland-host",
        }

    def record_display(self, runtime: Path, name: str) -> None:
        (runtime / "seat").mkdir(parents=True, exist_ok=True)
        (runtime / "seat" / "display").write_text(name + "\n", encoding="utf-8")

    def spawn(self, *arguments: str) -> subprocess.Popen[bytes]:
        process = subprocess.Popen(
            [sys.executable, "-I", str(HELPER), *arguments],
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.addCleanup(self._reap, process)
        return process

    def _reap(self, process: subprocess.Popen[bytes]) -> None:
        if process.poll() is None:
            process.kill()
        process.wait(TIMEOUT_S)
        for pipe in (process.stdout, process.stderr):
            if pipe is not None:
                pipe.close()


class RefusalTest(HelperCase):
    def setUp(self) -> None:
        super().setUp()
        self.runtime = self.root / "runtime"
        self.displays: list[socket.socket] = []
        for name in ("wayland-host", "wayland-nested"):
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.addCleanup(listener.close)
            listener.bind(str(self.root / name))
            listener.listen()
            self.displays.append(listener)

    def assert_refused(self, display: str) -> None:
        arguments = ["--display", display, "--seat", "tandem", "--socket", str(self.control)]
        process = self.spawn(*arguments, "--runtime-dir", str(self.runtime))
        stdout, stderr = process.communicate(timeout=TIMEOUT_S)
        self.assertEqual(
            (process.returncode, stdout, stderr), (2, b"", b"refused: not the nested display\n")
        )
        connected, _, _ = select.select(self.displays, [], [], 0)
        self.assertEqual(connected, [], "the helper opened a Wayland connection")
        self.assertFalse(self.control.exists())

    def test_refuses_host_display_given_as_a_path(self) -> None:
        self.record_display(self.runtime, "wayland-nested")
        self.assert_refused(str(self.root / "wayland-host"))

    def test_refuses_host_display_given_as_a_name(self) -> None:
        self.record_display(self.runtime, "wayland-nested")
        self.assert_refused("wayland-host")

    def test_refuses_host_display_even_when_it_is_the_recorded_one(self) -> None:
        self.record_display(self.runtime, "wayland-host")
        for host in ("wayland-host", str(self.root / "wayland-host")):
            with self.subTest(WAYLAND_DISPLAY=host):
                self.env["WAYLAND_DISPLAY"] = host
                self.assert_refused("wayland-host")

    def test_refuses_when_no_display_is_recorded(self) -> None:
        self.assert_refused("wayland-nested")

    def test_refuses_when_the_recorded_display_is_empty(self) -> None:
        self.record_display(self.runtime, "")
        self.assert_refused(str(self.root))

    def test_refuses_a_display_other_than_the_recorded_one(self) -> None:
        self.record_display(self.runtime, "wayland-other")
        self.assert_refused("wayland-nested")

    def test_refuses_a_symlink_to_the_host_display(self) -> None:
        (self.root / "alias").symlink_to(self.root / "wayland-host")
        self.record_display(self.runtime, "alias")
        self.assert_refused("alias")

    def test_refuses_a_hard_link_to_the_host_display(self) -> None:
        (self.root / "hard").hardlink_to(self.root / "wayland-host")
        self.record_display(self.runtime, "hard")
        self.assert_refused("hard")


class WireCase(HelperCase):
    """The helper attached to a fake compositor on `wayland-nested`."""

    def launch(
        self,
        *arguments: str,
        display: str | None = None,
        runtime: Path | None = None,
        pointer_manager_version: int = 2,
    ) -> subprocess.Popen[bytes]:
        self.compositor = FakeCompositor(self.root / "wayland-nested", pointer_manager_version)
        self.addCleanup(self.compositor.close)
        self.compositor.start()
        self.record_display(runtime or self.root / "tandem", "wayland-nested")
        nested = display or str(self.root / "wayland-nested")
        self.process = self.spawn("--display", nested, "--socket", str(self.control), *arguments)
        return self.process

    def ready_line(self) -> dict[str, Json]:
        stdout = self.process.stdout
        if stdout is None:
            raise AssertionError("helper has no stdout pipe")
        return json.loads(read_line(stdout.fileno()))

    def ask(self, request: dict[str, Json] | bytes) -> dict[str, Json]:
        payload = request if isinstance(request, bytes) else json.dumps(request).encode()
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(TIMEOUT_S)
            client.connect(str(self.control))
            client.sendall(payload + b"\n")
            with client.makefile("rb") as replies:
                return json.loads(replies.readline())

    def stop_with_sigterm(self) -> None:
        """Terminate the helper and wait until the compositor has seen everything it sent."""
        self.process.send_signal(signal.SIGTERM)
        self.assertEqual(self.process.wait(TIMEOUT_S), 0)
        self.compositor.join(TIMEOUT_S)


class PointerTest(WireCase):
    def setUp(self) -> None:
        super().setUp()
        self.launch()
        self.ready = self.ready_line()
        self.startup = self.compositor.take_new_requests()

    def test_attaches_one_pointer_to_the_named_seat_and_its_output(self) -> None:
        created = [(name, args[:-1]) for interface, name, args in self.startup if interface == POINTER_MANAGER]
        self.assertEqual(
            created,
            [
                (
                    "create_virtual_pointer_with_output",
                    (self.compositor.bound[TANDEM_SEAT], self.compositor.bound[OUTPUT]),
                )
            ],
        )
        self.assertEqual(
            self.ready,
            {"ok": True, "seat": "tandem", "width": 1280, "height": 800, "pressed": [], "keyboard": False},
        )
        self.assertEqual(stat.S_IMODE(self.control.stat().st_mode), 0o600)
        self.assertNotIn(KEYBOARD_GLOBAL, self.compositor.bound)

    def test_move_sends_output_pixels_then_frame_and_sync(self) -> None:
        reply = self.ask({"cmd": "move", "x": 640, "y": 399.6})
        self.assertEqual(
            wire(self.compositor.take_new_requests()), [(POINTER, "motion_absolute", (640, 400, 1280, 800)), FRAME, SYNC]
        )
        self.assertIs(reply["ok"], True)

    def test_move_outside_the_output_is_rejected_and_sends_nothing(self) -> None:
        for x, y in ((1280, 0), (0, 800), (-1, 5)):
            with self.subTest(x=x, y=y):
                self.assertEqual(self.ask({"cmd": "move", "x": x, "y": y})["error"], "out_of_range")
        self.ask({"cmd": "ping"})
        self.assertEqual(wire(self.compositor.take_new_requests()), [FRAME, SYNC])

    def test_button_press_and_release_are_sent_once_each(self) -> None:
        pressed = self.ask({"cmd": "button", "button": "left", "state": "pressed"})
        self.assertEqual(wire(self.compositor.take_new_requests()), [(POINTER, "button", (272, 1)), FRAME, SYNC])
        self.assertEqual(pressed["pressed"], [272])
        repeated = self.ask({"cmd": "button", "button": 272, "state": 1})
        self.assertEqual(wire(self.compositor.take_new_requests()), [FRAME, SYNC])
        self.assertEqual(repeated["pressed"], [272])
        released = self.ask({"cmd": "button", "button": "left", "state": 0})
        self.assertEqual(wire(self.compositor.take_new_requests()), [(POINTER, "button", (272, 0)), FRAME, SYNC])
        self.assertEqual(released["pressed"], [])

    def test_axis_sends_whole_notches_as_wheel_steps_and_the_rest_as_continuous(self) -> None:
        self.ask({"cmd": "axis", "dy": 30})
        self.assertEqual(
            wire(self.compositor.take_new_requests()),
            [(POINTER, "axis_discrete", (0, 30.0, 2)), (POINTER, "axis_source", (0,)), FRAME, SYNC],
        )
        self.ask({"cmd": "axis", "dy": -7.5})
        self.assertEqual(
            wire(self.compositor.take_new_requests()),
            [(POINTER, "axis", (0, -7.5)), (POINTER, "axis_source", (2,)), FRAME, SYNC],
        )

    def test_release_all_releases_every_held_button_in_one_frame(self) -> None:
        self.ask({"cmd": "button", "button": "right", "state": "pressed"})
        self.ask({"cmd": "button", "button": "left", "state": "pressed"})
        self.compositor.take_new_requests()
        reply = self.ask({"cmd": "release_all"})
        self.assertEqual(
            wire(self.compositor.take_new_requests()),
            [(POINTER, "button", (272, 0)), (POINTER, "button", (273, 0)), FRAME, SYNC],
        )
        self.assertEqual(reply["pressed"], [])

    def test_reply_waits_for_the_round_trip_and_follows_the_output_mode(self) -> None:
        self.compositor.next_mode = (1920, 1080)
        reply = self.ask({"cmd": "ping"})
        self.assertEqual((reply["width"], reply["height"]), (1920, 1080))
        self.compositor.take_new_requests()
        self.ask({"cmd": "move", "x": 1900, "y": 1000})
        self.assertEqual(
            wire(self.compositor.take_new_requests()), [(POINTER, "motion_absolute", (1900, 1000, 1920, 1080)), FRAME, SYNC]
        )

    def test_bad_requests_are_answered_and_the_helper_keeps_serving(self) -> None:
        cases: list[tuple[dict[str, Json] | bytes, str]] = [
            (b"not json", "invalid_json"),
            (b"[1]", "invalid_request"),
            ({"cmd": "warp"}, "unknown_command"),
            ({"cmd": "move", "x": "1", "y": 2}, "invalid_request"),
            ({"cmd": "move", "x": 1}, "invalid_request"),
            ({"cmd": "button", "button": "left", "state": "held"}, "invalid_request"),
            ({"cmd": "button", "button": 5, "state": 1}, "out_of_range"),
            ({"cmd": "axis", "dy": 0}, "out_of_range"),
        ]
        for request, error in cases:
            with self.subTest(request=request):
                reply = self.ask(request)
                self.assertEqual((reply["ok"], reply["error"]), (False, error))
        self.assertIs(self.ask({"cmd": "ping"})["ok"], True)
        self.assertEqual(wire(self.compositor.take_new_requests()), [FRAME, SYNC])

    def test_serves_clients_that_are_connected_at_the_same_time(self) -> None:
        with (
            socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as first,
            socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as second,
        ):
            for client in (first, second):
                client.settimeout(TIMEOUT_S)
                client.connect(str(self.control))
            second.sendall(b'{"cmd": "ping"}\n')
            with second.makefile("rb") as replies:
                self.assertIs(json.loads(replies.readline())["ok"], True)
            first.sendall(b'{"cmd": "ping"}\n{"cmd": "move", "x": 1, "y": 2}\n')
            with first.makefile("rb") as replies:
                self.assertIs(json.loads(replies.readline())["ok"], True)
                self.assertIs(json.loads(replies.readline())["ok"], True)

    def test_sigterm_releases_held_buttons_and_removes_the_control_socket(self) -> None:
        self.ask({"cmd": "button", "button": "left", "state": "pressed"})
        self.ask({"cmd": "button", "button": "middle", "state": "pressed"})
        self.compositor.take_new_requests()
        self.stop_with_sigterm()
        self.assertEqual(
            wire(self.compositor.take_new_requests()),
            [(POINTER, "button", (272, 0)), (POINTER, "button", (274, 0)), FRAME, SYNC],
        )
        self.assertFalse(self.control.exists())

    def test_exits_1_and_removes_the_control_socket_when_the_compositor_goes_away(self) -> None:
        self.compositor.drop_client()
        self.assertEqual(self.process.wait(TIMEOUT_S), 1)
        self.assertFalse(self.control.exists())


class SetupTest(WireCase):
    def test_keyboard_flag_adds_a_keyboard_with_a_keymap_and_never_types(self) -> None:
        tools = self.root / "bin"
        tools.mkdir()
        (tools / "xkbcli").write_text(
            "#!/bin/sh\n[ \"$1\" = compile-keymap ] || exit 64\nprintf 'xkb_keymap { tandem-test };\\n'\n",
            encoding="utf-8",
        )
        (tools / "xkbcli").chmod(0o755)
        runtime = self.root / "elsewhere"
        self.env |= {"PATH": f"{tools}:{self.env['PATH']}", "TANDEM_RUNTIME_DIR": str(runtime)}
        self.launch("--keyboard", display="wayland-nested", runtime=runtime)
        ready = self.ready_line()
        startup = self.compositor.take_new_requests()
        keymap = b"xkb_keymap { tandem-test };\n\0"
        self.assertEqual(
            [(name, args[:-1]) for interface, name, args in startup if interface == KEYBOARD_MANAGER],
            [("create_virtual_keyboard", (self.compositor.bound[TANDEM_SEAT],))],
        )
        self.assertEqual(
            [(name, args) for interface, name, args in startup if interface == KEYBOARD],
            [("keymap", (1, keymap, len(keymap)))],
        )
        self.assertIs(ready["keyboard"], True)
        self.ask({"cmd": "button", "button": "left", "state": "pressed"})
        self.stop_with_sigterm()
        self.assertEqual([name for interface, name, _ in self.compositor.take_new_requests() if interface == KEYBOARD], [])

    def test_exits_1_without_a_control_socket_when_the_named_seat_is_absent(self) -> None:
        process = self.launch("--seat", "ghost")
        stdout, _ = process.communicate(timeout=TIMEOUT_S)
        self.assertEqual((process.returncode, stdout), (1, b""))
        self.assertFalse(self.control.exists())
        self.assertEqual([name for interface, name, _ in self.compositor.take_new_requests() if interface == POINTER_MANAGER], [])

    def test_uses_the_seat_only_request_when_the_manager_is_version_1(self) -> None:
        self.launch(pointer_manager_version=1)
        self.ready_line()
        self.assertEqual(
            [(name, args[:-1]) for interface, name, args in self.compositor.take_new_requests() if interface == POINTER_MANAGER],
            [("create_virtual_pointer", (self.compositor.bound[TANDEM_SEAT],))],
        )

    def test_width_and_height_override_the_output_mode(self) -> None:
        self.launch("--width", "800", "--height", "600")
        ready = self.ready_line()
        self.assertEqual((ready["width"], ready["height"]), (800, 600))
        self.assertEqual(self.ask({"cmd": "move", "x": 1000, "y": 10})["error"], "out_of_range")

    def test_replaces_a_stale_control_socket(self) -> None:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stale:
            stale.bind(str(self.control))
        self.launch()
        self.ready_line()
        self.assertIs(self.ask({"cmd": "ping"})["ok"], True)

    def test_exits_1_and_leaves_a_control_socket_that_another_process_serves(self) -> None:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as owner:
            owner.bind(str(self.control))
            owner.listen()
            process = self.launch()
            stdout, _ = process.communicate(timeout=TIMEOUT_S)
            self.assertEqual((process.returncode, stdout), (1, b""))
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.connect(str(self.control))


if __name__ == "__main__":
    unittest.main()
