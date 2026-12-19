# noqa: SIZE_OK — one file by contract: the plan names exactly this test file,
# and `python3 -I` keeps a sibling support module unimportable.
"""Contract tests for helpers/atspi_helper.py, offline against a fake accessibility bus.

    python3 -I -B -m unittest discover -s helpers -p 'test_*.py'

The fake keeps the real Atspi role enum, coordinate types and role names, which
the library computes locally; only the calls that would reach a bus are faked,
and every one of them is recorded on the node it was made on.
"""

import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

HELPER = Path(__file__).resolve().with_name("atspi_helper.py")


def load_helper() -> ModuleType:
    spec = importlib.util.spec_from_file_location("atspi_helper", HELPER)
    if spec is None or spec.loader is None:
        raise ImportError(str(HELPER))
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    sys.dont_write_bytecode = True  # keep helpers/__pycache__ out of the working tree
    spec.loader.exec_module(module)
    return module


helper = load_helper()
Atspi = helper.import_atspi().ax
Role = Atspi.Role
WINDOW = Atspi.CoordType.WINDOW
# A role the library knows that the fake names like a secret, to prove the
# helper also honours a role name that mentions a password.
CUSTOM_PASSWORD_ROLE = Role.EXTENDED
PID = 200
TICKS = "4242"


class FakeError(Exception):
    pass


class FakeNode:
    def __init__(self, label: str, role: Any, *, name: str = "", children: tuple["FakeNode | None", ...] = (),
                 interfaces: tuple[str, ...] = (), actions: tuple[str, ...] = (), pid: int | None = None,
                 toolkit: tuple[str, str] = ("GTK", "4.20.1"), extents: tuple[int, int, int, int] = (0, 0, 0, 0)) -> None:
        self.label = label
        self.role = role
        self.name = name
        self.children = children
        self.interfaces = interfaces
        self.actions = actions
        self.pid = pid
        self.toolkit = toolkit
        self.extents = extents
        self.text = ""
        self.calls: list[tuple[str, tuple[Any, ...]]] = []

    def methods(self) -> list[str]:
        return [method for method, _args in self.calls]

    def args_of(self, method: str) -> list[tuple[Any, ...]]:
        return [args for called, args in self.calls if called == method]

    def call(self, method: str, *args: Any) -> Any:
        self.calls.append((method, args))
        if method == "get_process_id" and self.pid is None:
            raise FakeError(f"{self.label} has no pid")
        x, y, width, height = self.extents
        behaviour: dict[str, Callable[[], Any]] = {
            "get_role": lambda: self.role,
            "get_name": lambda: self.name,
            "get_child_count": lambda: len(self.children),
            "get_child_at_index": lambda: self.children[args[0]],
            "get_process_id": lambda: self.pid,
            "get_interfaces": lambda: list(self.interfaces),
            "get_state_set": lambda: SimpleNamespace(get_states=lambda: [Atspi.StateType.ENABLED]),
            "get_toolkit_name": lambda: self.toolkit[0],
            "get_toolkit_version": lambda: self.toolkit[1],
            "get_n_actions": lambda: len(self.actions),
            "get_action_name": lambda: self.actions[args[0]],
            "do_action": lambda: True,
            "set_text_contents": lambda: setattr(self, "text", args[0]) or True,
            "get_text": lambda: self.text,
            "get_current_value": lambda: 0.0,
            "get_extents": lambda: SimpleNamespace(x=x, y=y, width=width, height=height),
        }
        return behaviour[method]()


def _namespace(*methods: str) -> SimpleNamespace:
    return SimpleNamespace(**{method: (lambda m: lambda node, *args: node.call(m, *args))(method) for method in methods})


class FakeAtspi:
    Role = Role
    CoordType = Atspi.CoordType
    Accessible = _namespace("get_role", "get_name", "get_child_count", "get_child_at_index", "get_process_id",
                            "get_interfaces", "get_state_set", "get_toolkit_name", "get_toolkit_version")
    Action = _namespace("get_n_actions", "get_action_name", "do_action")
    EditableText = _namespace("set_text_contents")
    Text = _namespace("get_text")
    Value = _namespace("get_current_value")
    Component = _namespace("get_extents")

    def __init__(self, *apps: FakeNode | None) -> None:
        self.desktop = FakeNode("desktop", Role.DESKTOP_FRAME, children=apps)

    def get_desktop(self, _index: int) -> FakeNode:
        return self.desktop

    @staticmethod
    def role_get_name(role: Any) -> str:
        return "secure password field" if role == CUSTOM_PASSWORD_ROLE else Atspi.role_get_name(role)


def button(name: str = "Toggle") -> FakeNode:
    return FakeNode(f"button-{name}", Role.PUSH_BUTTON, name=name, interfaces=("Action", "Component"),
                    actions=("click",), extents=(24, 72, 592, 34))


def entry() -> FakeNode:
    return FakeNode("entry", Role.TEXT, interfaces=("Text", "EditableText", "Component"), extents=(24, 120, 592, 34))


def secret(role: Any = Role.PASSWORD_TEXT, name: str = "hunter2") -> FakeNode:
    reveal = FakeNode("secret-child", Role.LABEL, name="hunter2")
    return FakeNode("secret", role, name=name, children=(reveal,), interfaces=("Text", "EditableText", "Action"),
                    actions=("activate",))


def app(pid: int, *children: FakeNode) -> FakeNode:
    frame = FakeNode(f"frame-{pid}", Role.FRAME, name="fixture", children=children)
    return FakeNode(f"app-{pid}", Role.APPLICATION, name="fixture", pid=pid, children=(frame,))


class World:
    def __init__(self, test: unittest.TestCase, *apps: FakeNode | None) -> None:
        self.fake = FakeAtspi(*apps)
        self.ticks: dict[int, str] = {PID: TICKS}
        self.connects = 0
        self.ids = 0
        directory = tempfile.TemporaryDirectory()
        test.addCleanup(directory.cleanup)
        self.state_dir = Path(directory.name) / "ax"

    def _connect(self) -> Any:
        self.connects += 1
        return helper.Bus(self.fake, FakeError)

    def _new_id(self, pid: int) -> str:
        self.ids += 1
        return f"s{pid}-{self.ids:012x}"

    def deps(self) -> Any:
        return helper.Deps(self._connect, self.ticks.get, self.state_dir, self._new_id)

    def call(self, request: dict[str, Any] | list[str]) -> tuple[int, dict[str, Any]]:
        argv = request if isinstance(request, list) else [json.dumps(request)]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            status = helper.main(argv, self.deps())
        lines = out.getvalue().splitlines()
        self.assert_one_line(lines)
        return status, json.loads(lines[0])

    @staticmethod
    def assert_one_line(lines: list[str]) -> None:
        if len(lines) != 1:
            raise AssertionError(f"expected one reply line, got {lines!r}")

    def tree(self, **extra: Any) -> dict[str, Any]:
        status, reply = self.call({"op": "tree", "pid": PID, **extra})
        if status != 0:
            raise AssertionError(f"tree failed: {reply}")
        return reply


def node_of(reply: dict[str, Any], ref: str) -> dict[str, Any]:
    return next(node for node in reply["nodes"] if node["ref"] == ref)


def act(world: World, op: str, snapshot: str, ref: str, **extra: Any) -> tuple[int, dict[str, Any]]:
    return world.call({"op": op, "snapshot": snapshot, "ref": ref, "toolkits": ["gtk4"], **extra})


class TreeTest(unittest.TestCase):
    def test_nodes_carry_refs_roles_actions_and_window_extents(self) -> None:
        world = World(self, app(PID, button(), entry()))
        reply = world.tree()
        self.assertTrue(reply["snapshot"].startswith(f"s{PID}-"))
        self.assertEqual((reply["pid"], reply["start_ticks"], reply["toolkit"]), (PID, TICKS, "gtk4"))
        self.assertEqual([node["ref"] for node in reply["nodes"]], ["r", "r.0", "r.0.0", "r.0.1"])
        toggle = node_of(reply, "r.0.0")
        self.assertEqual((toggle["role"], toggle["name"], toggle["actions"], toggle["editable"]),
                         (Atspi.role_get_name(Role.PUSH_BUTTON), "Toggle", ["click"], False))
        self.assertEqual(toggle["extents_window"], {"x": 24, "y": 72, "width": 592, "height": 34})
        self.assertEqual(toggle["states"], ["enabled"])
        self.assertTrue(node_of(reply, "r.0.1")["editable"])
        self.assertIsNone(node_of(reply, "r")["extents_window"])

    def test_walk_stops_at_depth_20_and_the_deepest_ref_resolves(self) -> None:
        chain = [FakeNode(f"n{depth}", Role.PUSH_BUTTON, interfaces=("Action",), actions=("click",)) for depth in range(30)]
        for parent, child in zip(chain, chain[1:]):
            parent.children = (child,)
        world = World(self, FakeNode("app", Role.APPLICATION, pid=PID, children=(chain[0],)))
        reply = world.tree()
        self.assertEqual((len(reply["nodes"]), reply["truncated"]), (21, True))
        self.assertEqual(chain[20].calls, [])
        deepest = reply["nodes"][-1]["ref"]
        self.assertEqual(deepest, "r" + ".0" * 20)
        self.assertEqual(act(world, "press", reply["snapshot"], deepest)[0], 0)
        self.assertEqual(chain[19].args_of("do_action"), [(0,)])

    def test_depth_over_20_is_a_usage_error_before_the_bus(self) -> None:
        world = World(self, app(PID, button()))
        status, reply = world.call({"op": "tree", "pid": PID, "max_depth": 21})
        self.assertEqual((status, reply["error"], world.connects), (helper.EXIT_USAGE, "usage", 0))

    def test_an_application_without_children_has_no_tree(self) -> None:
        world = World(self, FakeNode("app", Role.APPLICATION, pid=PID))
        status, reply = world.call({"op": "tree", "pid": PID})
        self.assertEqual((status, reply["error"]), (helper.EXIT_UNAVAILABLE, "no_tree"))

    def test_a_missing_application_is_no_app(self) -> None:
        world = World(self, app(100, button()))
        status, reply = world.call({"op": "tree", "pid": PID})
        self.assertEqual((status, reply["error"]), (helper.EXIT_UNAVAILABLE, "no_app"))

    def test_toolkit_names_match_the_capability_table(self) -> None:
        self.assertEqual(helper.toolkit_key("GTK", "4.20.1"), "gtk4")
        self.assertEqual(helper.toolkit_key("Qt", "6.12.0"), "qt")
        self.assertEqual(helper.toolkit_key("Chromium", "142"), "chromium")


class FindTest(unittest.TestCase):
    def test_role_and_name_select_the_toggle_button(self) -> None:
        world = World(self, app(PID, entry(), button("Other"), button()))
        status, reply = world.call({"op": "find", "pid": PID, "role": "BUTTON", "name": "Toggle"})
        self.assertEqual(status, 0)
        self.assertEqual([node["ref"] for node in reply["nodes"]], ["r.0.2"])

    def test_a_name_never_matches_a_secret_node(self) -> None:
        world = World(self, app(PID, secret(name="Toggle"), button()))
        status, reply = world.call({"op": "find", "pid": PID, "name": "Toggle"})
        self.assertEqual((status, [node["ref"] for node in reply["nodes"]]), (0, ["r.0.1"]))

    def test_find_takes_a_new_snapshot(self) -> None:
        world = World(self, app(PID, button()))
        first = world.tree()
        status, found = world.call({"op": "find", "pid": PID, "name": "Toggle"})
        self.assertNotEqual(found["snapshot"], first["snapshot"])
        self.assertEqual(act(world, "press", first["snapshot"], "r.0.0")[1]["error"], "stale_ref")
        self.assertEqual(act(world, "press", found["snapshot"], "r.0.0")[0], 0)


class ActTest(unittest.TestCase):
    def test_press_runs_action_zero(self) -> None:
        toggle = button()
        world = World(self, app(PID, toggle))
        snapshot = world.tree()["snapshot"]
        status, reply = act(world, "press", snapshot, "r.0.0")
        self.assertEqual((status, reply["pressed"], reply["pid"]), (0, True, PID))
        self.assertEqual(toggle.args_of("do_action"), [(0,)])

    def test_set_text_replaces_the_contents(self) -> None:
        field = entry()
        world = World(self, app(PID, field))
        snapshot = world.tree()["snapshot"]
        status, reply = act(world, "set_text", snapshot, "r.0.0", text="ax-text")
        self.assertEqual((status, reply["set"]), (0, True))
        self.assertEqual(field.args_of("set_text_contents"), [("ax-text",)])
        self.assertNotIn("ax-text", json.dumps(reply))

    def test_extents_are_read_again_window_relative(self) -> None:
        toggle = button()
        world = World(self, app(PID, toggle))
        snapshot = world.tree()["snapshot"]
        toggle.extents = (30, 80, 100, 20)
        status, reply = act(world, "extents", snapshot, "r.0.0")
        self.assertEqual((status, reply["extents_window"]), (0, {"x": 30, "y": 80, "width": 100, "height": 20}))
        self.assertEqual(toggle.args_of("get_extents")[-1], (WINDOW,))

    def test_an_unlisted_toolkit_is_unsupported_before_the_bus(self) -> None:
        toggle = button()
        world = World(self, app(PID, toggle))
        snapshot = world.tree()["snapshot"]
        connects = world.connects
        status, reply = world.call({"op": "press", "snapshot": snapshot, "ref": "r.0.0", "toolkits": ["qt"]})
        self.assertEqual((status, reply["error"], world.connects), (helper.EXIT_UNAVAILABLE, "unsupported", connects))

    def test_a_node_without_the_interface_is_unsupported(self) -> None:
        world = World(self, app(PID, button(), entry()))
        snapshot = world.tree()["snapshot"]
        self.assertEqual(act(world, "set_text", snapshot, "r.0.0", text="x")[1]["error"], "unsupported")
        self.assertEqual(act(world, "press", snapshot, "r.0.1")[1]["error"], "unsupported")


class RefTest(unittest.TestCase):
    def setUp(self) -> None:
        self.toggle = button()
        self.world = World(self, app(PID, self.toggle))
        self.snapshot = self.world.tree()["snapshot"]

    def assert_stale(self, status: int, reply: dict[str, Any]) -> None:
        self.assertEqual((status, reply["ok"], reply["error"]), (helper.EXIT_STALE, False, "stale_ref"))
        self.assertEqual(self.toggle.args_of("do_action"), [])

    def test_an_unknown_snapshot_is_stale_without_the_bus(self) -> None:
        connects = self.world.connects
        self.assert_stale(*act(self.world, "press", f"s{PID}-ffffffffffff", "r.0.0"))
        self.assertEqual(self.world.connects, connects)

    def test_a_second_tree_makes_the_first_snapshot_stale(self) -> None:
        self.world.tree()
        self.assert_stale(*act(self.world, "press", self.snapshot, "r.0.0"))
        self.assert_stale(*act(self.world, "set_text", self.snapshot, "r.0.0", text="x"))

    def test_a_restarted_process_is_stale_before_any_action(self) -> None:
        self.world.ticks[PID] = "9999"
        self.assert_stale(*act(self.world, "press", self.snapshot, "r.0.0"))
        del self.world.ticks[PID]
        self.assert_stale(*act(self.world, "press", self.snapshot, "r.0.0"))

    def test_an_unknown_ref_is_stale(self) -> None:
        self.assert_stale(*act(self.world, "press", self.snapshot, "r.0.7"))

    def test_another_pid_is_stale(self) -> None:
        self.assert_stale(*act(self.world, "press", self.snapshot, "r.0.0", pid=PID + 1))

    def test_a_node_that_changed_is_stale(self) -> None:
        self.toggle.name = "Renamed"
        self.assert_stale(*act(self.world, "press", self.snapshot, "r.0.0"))


class SecretTest(unittest.TestCase):
    def assert_untouched(self, node: FakeNode) -> None:
        self.assertEqual(set(node.methods()), {"get_role"})
        self.assertEqual(node.children[0].calls, [])

    def test_password_nodes_are_marked_and_never_read(self) -> None:
        hidden = secret()
        world = World(self, app(PID, hidden, entry()))
        reply = world.tree()
        self.assertEqual(node_of(reply, "r.0.0"), {"ref": "r.0.0", "role": Atspi.role_get_name(Role.PASSWORD_TEXT),
                                                   "name": "", "states": [], "actions": [], "editable": False,
                                                   "extents_window": None, "secret": True})
        self.assertEqual(len(reply["nodes"]), 4)
        self.assert_untouched(hidden)
        self.assertNotIn("hunter2", json.dumps(reply))
        self.assertNotIn("hunter2", (world.state_dir / helper.STORE).read_text())

    def test_a_role_name_mentioning_a_password_is_secret(self) -> None:
        hidden = secret(CUSTOM_PASSWORD_ROLE)
        world = World(self, app(PID, hidden, button()))
        self.assertTrue(node_of(world.tree(), "r.0.0")["secret"])
        self.assert_untouched(hidden)

    def test_ops_on_a_secret_ref_are_refused_without_the_bus(self) -> None:
        hidden = secret()
        world = World(self, app(PID, hidden, button()))
        snapshot = world.tree()["snapshot"]
        connects = world.connects
        for op, extra in (("press", {}), ("set_text", {"text": "x"}), ("extents", {})):
            with self.subTest(op=op):
                status, reply = act(world, op, snapshot, "r.0.0", **extra)
                self.assertEqual((status, reply["error"]), (helper.EXIT_REFUSED, "refused"))
        self.assertEqual(world.connects, connects)
        self.assert_untouched(hidden)


class PidTest(unittest.TestCase):
    def test_only_the_matching_application_is_read(self) -> None:
        other = app(100, button(), entry())
        nameless = FakeNode("app-gone", Role.APPLICATION, children=(button(),))
        world = World(self, other, None, nameless, app(PID, button()))
        reply = world.tree()
        snapshot = reply["snapshot"]
        act(world, "press", snapshot, "r.0.0")
        self.assertEqual(len(reply["nodes"]), 3)
        self.assertEqual(set(other.methods()), {"get_process_id"})
        self.assertEqual(set(nameless.methods()), {"get_process_id"})
        self.assertEqual(other.children[0].calls, [])


class CountTest(unittest.TestCase):
    def test_both_forms_count_applications_without_reading_them(self) -> None:
        apps = (app(100, button()), app(PID, button()))
        world = World(self, *apps)
        for argv in ([json.dumps({"op": "count"})], ["count", "--json"]):
            with self.subTest(argv=argv):
                self.assertEqual(world.call(argv), (0, {"ok": True, "applications": 2}))
        self.assertEqual([application.calls for application in apps], [[], []])


class UsageTest(unittest.TestCase):
    def test_bad_requests_exit_2_before_the_bus(self) -> None:
        world = World(self, app(PID, button()))
        for argv in (["{"], ["[]"], ['{"op": "click"}'], ['{"op": "tree", "pid": 1}'], ['{"op": "tree", "pid": true}'],
                     ['{"op": "tree", "pid": 200, "depth": 3}'], ['{"op": "press", "snapshot": "s", "ref": "r"}'],
                     ['{"op": "set_text", "snapshot": "s", "ref": "r", "toolkits": []}'], ["count", "extra"], []):
            with self.subTest(argv=argv):
                status, reply = world.call(argv)
                self.assertEqual((status, reply["error"]), (helper.EXIT_USAGE, "usage"))
        self.assertEqual(world.connects, 0)

    def test_the_script_replies_on_stdout(self) -> None:
        env = {key: value for key, value in os.environ.items() if key in ("PATH", "HOME", "LANG")}
        ran = subprocess.run([sys.executable, "-I", "-B", str(HELPER), '{"op": "tree"}'], capture_output=True,
                             text=True, env=env, timeout=30, check=False)
        self.assertEqual((ran.returncode, json.loads(ran.stdout)["error"]), (helper.EXIT_USAGE, "usage"))


class EnvironmentTest(unittest.TestCase):
    def test_start_ticks_reads_field_22(self) -> None:
        ticks = helper.start_ticks(os.getpid())
        self.assertIsNotNone(ticks)
        self.assertTrue(str(ticks).isdigit())

    def test_the_state_directory_comes_from_the_environment(self) -> None:
        self.assertEqual(helper.state_dir_from({"TANDEM_AX_STATE_DIR": "/x/ax", "XDG_RUNTIME_DIR": "/r"}), Path("/x/ax"))
        self.assertEqual(helper.state_dir_from({"XDG_RUNTIME_DIR": "/r"}), Path("/r/tandem/ax"))
        self.assertIsNone(helper.state_dir_from({}))


if __name__ == "__main__":
    unittest.main()
