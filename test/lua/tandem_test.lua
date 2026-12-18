-- Tests for the owner functions hypr/tandem.lua defines on `o`, its key
-- handler and its layer rules, against a fake `hl` and a fake `o`.

local here = debug.getinfo(1, "S").source:match("^@(.*)/[^/]*$") or "."
package.path = here .. "/?.lua;" .. here .. "/../../hypr/?.lua;" .. package.path

local S = require("support")
local F = require("fake_hypr")
local core = require("tandem_core")

local function key_handler(seen)
  assert(#seen.handlers == 1 and seen.handlers[1].event == "input.keyboard.key")
  return seen.handlers[1].handler
end

S.run({
  {
    "loading defines the owner functions and the package version",
    function()
      F.with_module(F.generated(), {}, function(o, seen)
        for _, name in ipairs({
          "tandem_stop",
          "tandem_resume",
          "tandem_approve",
          "tandem_deny",
          "tandem_give_id",
          "tandem_give",
          "tandem_take_id",
          "tandem_take",
        }) do
          assert(type(o[name]) == "function", name)
        end
        assert(o.tandem_version == S.read_json(S.root .. "/package.json").version)
        assert(o.tandem_last_key == 0)
        assert(#seen.execs == 0 and #seen.dispatched == 0 and #seen.logs == 0)
      end)
    end,
  },
  {
    "tandem_stop writes <n+1> 1 and tandem_resume writes <n+2> 0",
    function()
      S.with_tmpdir(function(runtime)
        local latch = core.latch_path(runtime)
        S.write(latch, "4 0\n")
        F.with_module(F.generated(runtime), {}, function(o, seen)
          o.tandem_stop()
          assert(S.read(latch) == "5 1\n", S.read(latch))
          assert(seen.execs[1] == core.quote({ F.TANDEM, "stop", "--effects-only" }))

          o.tandem_resume()
          assert(S.read(latch) == "6 0\n", S.read(latch))
          assert(seen.execs[2] == core.quote({ F.TANDEM, "caption", "已恢復" }))

          assert(#seen.execs == 2 and #seen.logs == 0)
          assert(not S.exists(latch .. ".hypr.tmp"))
        end)
      end)
    end,
  },
  {
    "tandem_stop rewrites a latch file that does not parse as 1 1",
    function()
      S.with_tmpdir(function(runtime)
        local latch = core.latch_path(runtime)
        S.write(latch, "stopped?\n")
        F.with_module(F.generated(runtime), {}, function(o, seen)
          o.tandem_stop()
          assert(S.read(latch) == "1 1\n", S.read(latch))
          assert(seen.execs[1] == core.quote({ F.TANDEM, "stop", "--effects-only" }))
        end)
      end)
    end,
  },
  {
    "tandem_stop without os.rename still writes the latch",
    function()
      S.with_tmpdir(function(runtime)
        local g = F.generated(runtime)
        g.os_rename = false
        F.with_module(g, {}, function(o, seen)
          o.tandem_stop()
          assert(S.read(core.latch_path(runtime)) == "1 1\n")
          assert(seen.execs[1] == core.quote({ F.TANDEM, "stop", "--effects-only" }))
        end)
      end)
    end,
  },
  {
    "tandem_stop hands the latch to tandem stop when it cannot write it",
    function()
      S.with_tmpdir(function(dir)
        F.with_module(F.generated(dir .. "/gone"), {}, function(o, seen)
          o.tandem_stop()
          assert(#seen.execs == 1 and seen.execs[1] == core.quote({ F.TANDEM, "stop" }))
          assert(#seen.logs == 1)
        end)
      end)
    end,
  },
  {
    "tandem_resume raises and announces nothing when it cannot write the latch",
    function()
      S.with_tmpdir(function(dir)
        F.with_module(F.generated(dir .. "/gone"), {}, function(o, seen)
          assert(not pcall(o.tandem_resume))
          assert(#seen.execs == 0)
        end)
      end)
    end,
  },
  {
    "tandem_approve and tandem_deny run the shell plugin by its absolute path",
    function()
      F.with_module(F.generated(), {}, function(o, seen)
        o.tandem_approve()
        o.tandem_deny()
        assert(seen.execs[1] == core.quote({ F.OMARCHY_SHELL, "tandem", "approve" }))
        assert(seen.execs[2] == core.quote({ F.OMARCHY_SHELL, "tandem", "deny" }))
        assert(#seen.execs == 2)
      end)
    end,
  },
  {
    "tandem_give_id and tandem_take_id tag the window with that stable id",
    function()
      local windows = { { stable_id = "18000026" }, { stable_id = "18000027" } }
      F.with_module(F.generated(), { windows = windows }, function(o, seen)
        o.tandem_give_id("18000027")
        assert(seen.dispatched[1].tag == "+tandem-handed" and seen.dispatched[1].window == windows[2])
        assert(seen.execs[1] == core.quote({ F.TANDEM, "_note", "handed", "18000027", "on" }))

        o.tandem_take_id(18000026)
        assert(seen.dispatched[2].tag == "-tandem-handed" and seen.dispatched[2].window == windows[1])
        assert(seen.execs[2] == core.quote({ F.TANDEM, "_note", "handed", "18000026", "off" }))

        assert(#seen.dispatched == 2 and #seen.execs == 2)
      end)
    end,
  },
  {
    "tandem_give_id raises for an unknown stable id and touches nothing",
    function()
      F.with_module(F.generated(), { windows = { { stable_id = "18000026" } } }, function(o, seen)
        assert(not pcall(o.tandem_give_id, "999"))
        assert(not pcall(o.tandem_take_id, "999"))
        assert(#seen.dispatched == 0 and #seen.execs == 0)
      end)
    end,
  },
  {
    "tandem_give and tandem_take act on the active window",
    function()
      local active = { stable_id = "18000031" }
      F.with_module(F.generated(), { windows = { active }, active = active }, function(o, seen)
        o.tandem_give()
        assert(seen.dispatched[1].tag == "+tandem-handed" and seen.dispatched[1].window == active)
        assert(seen.execs[1] == core.quote({ F.TANDEM, "_note", "handed", "18000031", "on" }))

        o.tandem_take()
        assert(seen.dispatched[2].tag == "-tandem-handed" and seen.dispatched[2].window == active)
        assert(seen.execs[2] == core.quote({ F.TANDEM, "_note", "handed", "18000031", "off" }))
      end)
    end,
  },
  {
    "tandem_give and tandem_take do nothing without an active window",
    function()
      F.with_module(F.generated(), {}, function(o, seen)
        o.tandem_give()
        o.tandem_take()
        assert(#seen.dispatched == 0 and #seen.execs == 0)
      end)
    end,
  },
  {
    "the key handler stores the time of the event and nothing else",
    function()
      F.with_module(F.generated(), {}, function(o, seen)
        local handler = key_handler(seen)
        local before = {}
        for name, value in pairs(o) do
          before[name] = value
        end

        F.with_clock(1766000000, function()
          handler({ key = "a", keycode = 38, keysym = 97, state = "down" }, "a", 38)
        end)

        assert(math.type(o.tandem_last_key) == "integer" and o.tandem_last_key == 1766000000)
        for name, value in pairs(o) do
          assert(name == "tandem_last_key" or before[name] == value, "the handler changed o." .. name)
        end
        assert(#seen.execs == 0 and #seen.dispatched == 0 and #seen.logs == 0)
      end)
    end,
  },
  {
    "the key handler is skipped while o.tandem_sending is set",
    function()
      F.with_module(F.generated(), {}, function(o, seen)
        local handler = key_handler(seen)
        F.with_clock(1766000000, function()
          o.tandem_sending = true
          handler({ key = "a" })
          assert(o.tandem_last_key == 0)

          o.tandem_sending = nil
          handler({ key = "a" })
          assert(o.tandem_last_key == 1766000000)
        end)
      end)
    end,
  },
  {
    "the approval and caption layers are kept out of screen shares",
    function()
      F.with_module(F.generated(), {}, function(_, seen)
        local namespaces = {}
        for index, rule in ipairs(seen.rules) do
          assert(rule.no_screen_share == true)
          namespaces[index] = rule.match.namespace
        end
        assert(table.concat(namespaces, ",") == "^tandem-approval$,^tandem-captions$")
      end)
    end,
  },
})
