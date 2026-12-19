"""Contract tests for helpers/atspi_probe.py, offline against a fake accessibility bus.

`python3 -I` keeps the working directory off sys.path, so run this file directly:

    PYTHONDONTWRITEBYTECODE=1 python3 -I -B helpers/test_atspi_probe.py

The fake keeps the real Atspi role enum, coordinate types and role names, which
the library computes locally; only the calls that would reach a bus are faked,
and every one of them is recorded on the node it was made on.
"""

import importlib.util
import json
import os
import subprocess
import sys
import unittest
import warnings
from collections.abc import Callable
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

PROBE = Path(__file__).resolve().with_name("atspi_probe.py")


def load_probe() -> ModuleType:
    spec = importlib.util.spec_from_file_location("atspi_probe", PROBE)
    if spec is None or spec.loader is None:
        raise ImportError(str(PROBE))
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    sys.dont_write_bytecode = True  # keep helpers/__pycache__ out of the working tree
    spec.loader.exec_module(module)
    return module


probe = load_probe()
Atspi = probe.import_atspi().ax
Role = Atspi.Role
WINDOW, SCREEN = Atspi.CoordType.WINDOW, Atspi.CoordType.SCREEN
# A role the library knows that the fake names like a secret, to prove the
# probe also honours a role name that mentions a password.
CUSTOM_PASSWORD_ROLE = Role.EXTENDED


class FakeError(Exception):
    pass


class FakeNode:
    def __init__(self, label: str, role: Any, *, name: str = "", children: tuple["FakeNode | None", ...] = (),
                 interfaces: tuple[str, ...] = (), actions: tuple[str, ...] = (), pid: int | None = None,
                 text: str = "", extents: dict[Any, SimpleNamespace] | None = None) -> None:
        self.label = label
        self.role = role
        self.name = name
        self.children = children
        self.interfaces = interfaces
        self.actions = actions
        self.pid = pid
        self.text = text
        self.extents = extents or {}
        self.calls: list[tuple[str, tuple[Any, ...]]] = []

    def deprecated_action_name(self, index: int) -> str:
        # PyGObject warns on every call: the binding's get_action_name is the
        # deprecated atspi_action_get_name that shadows it.
        warnings.warn("Atspi.Action.get_action_name is deprecated", DeprecationWarning, stacklevel=2)
        return self.actions[index]

    def methods(self) -> list[str]:
        return [method for method, _args in self.calls]

    def call(self, method: str, *args: Any) -> Any:
        self.calls.append((method, args))
        if method == "get_process_id" and self.pid is None:
            raise FakeError(f"{self.label} has no pid")
        behaviour: dict[str, Callable[[], Any]] = {
            "get_role": lambda: self.role,
            "get_name": lambda: self.name,
            "get_child_count": lambda: len(self.children),
            "get_child_at_index": lambda: self.children[args[0]],
            "get_process_id": lambda: self.pid,
            "get_interfaces": lambda: list(self.interfaces),
            "get_n_actions": lambda: len(self.actions),
            "get_action_name": lambda: self.deprecated_action_name(args[0]),
            "do_action": lambda: True,
            "set_text_contents": lambda: setattr(self, "text", args[0]) or True,
            "get_character_count": lambda: len(self.text),
            "get_text": lambda: self.text[args[0]:args[1]],
            "get_current_value": lambda: 0.0,
            "get_extents": lambda: self.extents[args[0]],
        }
        return behaviour[method]()


def _namespace(*methods: str) -> SimpleNamespace:
    return SimpleNamespace(**{method: (lambda m: lambda node, *args: node.call(m, *args))(method) for method in methods})


class FakeAtspi:
    Role = Role
    CoordType = Atspi.CoordType
    Accessible = _namespace("get_role", "get_name", "get_child_count", "get_child_at_index", "get_process_id", "get_interfaces")
    Action = _namespace("get_n_actions", "get_action_name", "do_action")
    EditableText = _namespace("set_text_contents")
    Text = _namespace("get_character_count", "get_text")
    Value = _namespace("get_current_value")
    Component = _namespace("get_extents")

    def __init__(self, *apps: FakeNode | None) -> None:
        self.desktop = FakeNode("desktop", Role.DESKTOP_FRAME, children=apps)

    def get_desktop(self, _index: int) -> FakeNode:
        return self.desktop

    @staticmethod
    def role_get_name(role: Any) -> str:
        return "secure password field" if role == CUSTOM_PASSWORD_ROLE else Atspi.role_get_name(role)


def rect(x: int, y: int, width: int, height: int) -> SimpleNamespace:
    return SimpleNamespace(x=x, y=y, width=width, height=height)


def button(name: str = "Toggle", actions: tuple[str, ...] = ("click",)) -> FakeNode:
    return FakeNode(f"button-{name}", Role.PUSH_BUTTON, name=name, interfaces=("Action", "Component"), actions=actions,
                    extents={WINDOW: rect(24, 72, 592, 34), SCREEN: rect(0, 0, 592, 34)})


def entry(role: Any = Role.TEXT, label: str = "entry") -> FakeNode:
    return FakeNode(label, role, interfaces=("Text", "EditableText", "Component"))


def secret(role: Any = Role.PASSWORD_TEXT) -> FakeNode:
    reveal = FakeNode("secret-child", Role.LABEL, name="hunter2")
    return FakeNode("secret", role, name="hunter2", text="hunter2", children=(reveal,),
                    interfaces=("Text", "EditableText", "Value"))


def app(pid: int, *children: FakeNode) -> FakeNode:
    frame = FakeNode(f"frame-{pid}", Role.FRAME, children=children)
    return FakeNode(f"app-{pid}", Role.APPLICATION, pid=pid, children=(frame,))


def bus(*apps: FakeNode | None) -> Any:
    return probe.Bus(FakeAtspi(*apps), FakeError)


def request(command: Any, pid: int = 200, text: str | None = None, max_depth: int = 20) -> Any:
    return probe.Request(command, pid, max_depth, text)


class AtspiImportTest(unittest.TestCase):
    def test_atspi_2_0_imports_without_connecting(self) -> None:
        imported = probe.import_atspi()
        self.assertEqual(imported.ax._version, "2.0")
        self.assertTrue(issubclass(imported.error, Exception))

    def test_role_names_the_probe_matches_are_the_librarys(self) -> None:
        self.assertIn(Atspi.role_get_name(Role.PUSH_BUTTON), probe.BUTTON_ROLES)
        self.assertIn(Atspi.role_get_name(Role.TOGGLE_BUTTON), probe.BUTTON_ROLES)
        self.assertIn(Atspi.role_get_name(Role.ENTRY), probe.ENTRY_ROLES)
        self.assertIn(Atspi.role_get_name(Role.TEXT), probe.ENTRY_ROLES)
        self.assertIn("password", Atspi.role_get_name(Role.PASSWORD_TEXT))


class DepthTest(unittest.TestCase):
    def test_walk_stops_at_depth_20(self) -> None:
        chain = [FakeNode(f"n{depth}", Role.FILLER) for depth in range(30)]
        for parent, child in zip(chain, chain[1:]):
            parent.children = (child,)
        root = FakeNode("app-200", Role.APPLICATION, pid=200, children=(chain[0],))
        found = probe.run(request(probe.Command.FIND), bus(root))
        self.assertEqual(found["node_count"], 21)
        self.assertTrue(found["truncated"])
        self.assertNotIn("get_child_at_index", chain[19].methods())
        self.assertEqual(chain[20].calls, [])

    def test_deeper_walks_are_refused(self) -> None:
        self.assertEqual(probe.parse_args(["find", "--pid", "5"]).max_depth, 20)
        with self.assertRaises(probe.UsageError):
            probe.parse_args(["find", "--pid", "5", "--max-depth", "21"])


class PidTest(unittest.TestCase):
    def test_only_the_matching_application_is_walked(self) -> None:
        other = app(100, button(), entry())
        gone = FakeNode("app-gone", Role.APPLICATION, children=(button(),))
        mine = app(200, button(), entry())
        found = probe.run(request(probe.Command.FIND), bus(other, None, gone, mine))
        self.assertTrue(found["found"])
        self.assertEqual(found["node_count"], 4)
        self.assertEqual(other.methods(), ["get_process_id"])
        self.assertEqual(gone.methods(), ["get_process_id"])
        self.assertEqual(other.children[0].calls, [])

    def test_actions_never_reach_another_application(self) -> None:
        other_button = button()
        other = app(100, other_button, entry())
        probe.run(request(probe.Command.ACTION), bus(other, app(200, button())))
        self.assertEqual(other_button.calls, [])


class PasswordTest(unittest.TestCase):
    def assert_untouched(self, node: FakeNode) -> None:
        self.assertEqual(set(node.methods()), {"get_role"})
        self.assertEqual(node.children[0].calls, [])

    def test_password_nodes_are_counted_and_never_read(self) -> None:
        hidden = secret()
        plain = entry()
        fake = bus(app(200, hidden, plain, button()))
        found = probe.run(request(probe.Command.FIND), fake)
        set_text = probe.run(request(probe.Command.SET_TEXT, text="ax-text"), fake)
        read = probe.run(request(probe.Command.READ_TEXT), fake)
        self.assertEqual((found["password_nodes"], found["node_count"]), (1, 5))
        self.assertEqual(read["text"], "ax-text")
        self.assertEqual(hidden.text, "hunter2")
        self.assert_untouched(hidden)
        self.assertNotIn("hunter2", json.dumps([found, set_text, read]))

    def test_a_role_name_mentioning_a_password_is_a_password_node(self) -> None:
        hidden = secret(CUSTOM_PASSWORD_ROLE)
        with self.assertRaises(probe.ProbeError) as raised:
            probe.run(request(probe.Command.SET_TEXT, text="ax-text"), bus(app(200, hidden, button())))
        self.assertEqual(raised.exception.code, "no_target")
        self.assert_untouched(hidden)


class TargetTest(unittest.TestCase):
    def test_action_zero_runs_on_the_toggle_button(self) -> None:
        decoy, toggle = button("Other"), button()
        result = probe.run(request(probe.Command.ACTION), bus(app(200, entry(), decoy, toggle)))
        self.assertEqual(result, {"ok": True, "action": "click"})
        self.assertNotIn("do_action", decoy.methods())
        self.assertEqual([args for method, args in toggle.calls if method == "do_action"], [(0,)])

    def test_set_text_contents_reaches_the_entry(self) -> None:
        field = entry(Role.ENTRY)
        probe.run(request(probe.Command.SET_TEXT, text="ax-text"), bus(app(200, field, button())))
        self.assertEqual([args for method, args in field.calls if method == "set_text_contents"], [("ax-text",)])

    def test_extents_are_window_relative(self) -> None:
        toggle = button()
        result = probe.run(request(probe.Command.EXTENTS), bus(app(200, entry(), toggle)))
        self.assertEqual(result["window"], {"x": 24, "y": 72, "width": 592, "height": 34})
        self.assertEqual(result["screen"], {"x": 0, "y": 0, "width": 592, "height": 34})
        self.assertEqual([args for method, args in toggle.calls if method == "get_extents"], [(WINDOW,), (SCREEN,)])

    def test_action_names_leave_stderr_to_the_failure_line(self) -> None:
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            found = probe.run(request(probe.Command.FIND), bus(app(200, entry(), button())))
            acted = probe.run(request(probe.Command.ACTION), bus(app(200, button())))
        self.assertEqual((found["button"]["actions"], acted["action"]), (["click"], "click"))

    def test_find_reports_targets_and_the_state_label(self) -> None:
        label = FakeNode("label", Role.LABEL, name="off")
        found = probe.run(request(probe.Command.FIND), bus(app(200, entry(), button(), label)))
        self.assertEqual(found["button"], {"role": Atspi.role_get_name(Role.PUSH_BUTTON), "depth": 2, "actions": ["click"]})
        self.assertEqual(found["entry"], {"role": Atspi.role_get_name(Role.TEXT), "depth": 2})
        self.assertEqual(found["state"], "off")


class NoTreeTest(unittest.TestCase):
    def test_a_missing_application_has_no_tree(self) -> None:
        found = probe.run(request(probe.Command.FIND), bus(app(100, button())))
        self.assertEqual((found["found"], found["node_count"], found["no_tree"]), (False, 0, True))
        with self.assertRaises(probe.ProbeError) as raised:
            probe.run(request(probe.Command.ACTION), bus(app(100, button())))
        self.assertEqual(raised.exception.code, "no_app")

    def test_an_application_without_children_has_no_tree(self) -> None:
        bare = FakeNode("app-200", Role.APPLICATION, pid=200)
        found = probe.run(request(probe.Command.FIND), bus(bare))
        self.assertEqual((found["found"], found["node_count"], found["no_tree"]), (True, 1, True))
        for command in (probe.Command.ACTION, probe.Command.EXTENTS):
            with self.assertRaises(probe.ProbeError) as raised:
                probe.run(request(command), bus(bare))
            self.assertEqual(raised.exception.code, "no_tree")


class CommandLineTest(unittest.TestCase):
    def run_probe(self, *args: str) -> subprocess.CompletedProcess[str]:
        env = {key: value for key, value in os.environ.items() if key in ("PATH", "HOME", "LANG")}
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        return subprocess.run([sys.executable, "-I", "-B", str(PROBE), *args], capture_output=True, text=True,
                              env=env, timeout=30, check=False)

    def test_bad_arguments_exit_2_before_the_bus_is_touched(self) -> None:
        for args in (["find", "--pid", "5", "--max-depth", "21"], ["find", "--pid", "1"], ["set-text", "--pid", "5"],
                     ["action", "--pid", "5", "--text", "x"], ["click", "--pid", "5"]):
            with self.subTest(args=args):
                ran = self.run_probe(*args)
                self.assertEqual(ran.returncode, probe.EXIT_USAGE)
                self.assertEqual(ran.stdout, "")
                self.assertEqual(json.loads(ran.stderr)["error"], "usage")


if __name__ == "__main__":
    unittest.main()
