-- Tests for the chords hypr/tandem.lua registers from the generated table,
-- against a fake `o.bind` and a fake `o.bind_hold`.

local here = debug.getinfo(1, "S").source:match("^@(.*)/[^/]*$") or "."
package.path = here .. "/?.lua;" .. here .. "/../../hypr/?.lua;" .. package.path

local S = require("support")
local F = require("fake_hypr")
local core = require("tandem_core")

S.run({
  {
    "the real binds.json: talk goes through o.bind_hold, every other chord through o.bind",
    function()
      local binds = S.real_binds()
      F.with_module(F.generated(nil, binds), {}, function(o, seen)
        assert(#seen.holds == 1)
        local talk = seen.holds[1]
        assert(talk.keys == binds.talk.chord)
        assert(talk.press == core.quote({ F.TANDEM, "listen", "start" }))
        assert(talk.release == core.quote({ F.TANDEM, "listen", "stop" }))
        assert(talk.press_description:find("^Tandem:") and talk.release_description:find("^Tandem:"))

        local handlers = {
          stop = o.tandem_stop,
          resume = o.tandem_resume,
          approve = o.tandem_approve,
          deny = o.tandem_deny,
          give = o.tandem_give,
          take = o.tandem_take,
        }
        local expected = 0
        for action, handler in pairs(handlers) do
          expected = expected + 1
          local bind = F.bind_for(seen, binds[action].chord)
          assert(bind, "no bind for " .. action)
          assert(bind.dispatcher == handler, action .. " runs another function")
          assert(bind.description:find("^Tandem:"), action .. " description")
        end
        assert(#seen.binds == expected, #seen.binds .. " binds")
        assert(#seen.logs == 0)
      end)
    end,
  },
  {
    "talk in press mode binds listen toggle with o.bind",
    function()
      local binds = S.real_binds()
      binds.talk.mode = "press"
      F.with_module(F.generated(nil, binds), {}, function(_, seen)
        assert(#seen.holds == 0 and #seen.binds == 7)
        local talk = F.bind_for(seen, binds.talk.chord)
        assert(talk.dispatcher == core.quote({ F.TANDEM, "listen", "toggle" }))
        assert(talk.description:find("^Tandem:"))
      end)
    end,
  },
  {
    "talk = nil yields no talk bind and no error",
    function()
      local binds = S.real_binds()
      local talk_chord = binds.talk.chord
      binds.talk = nil
      F.with_module(F.generated(nil, binds), {}, function(o, seen)
        assert(#seen.holds == 0 and #seen.binds == 6)
        assert(F.bind_for(seen, talk_chord) == nil)
        assert(#seen.logs == 0)
        assert(o.tandem_version ~= nil)
      end)
    end,
  },
  {
    "an o.bind that throws for one chord is logged and the other binds stay",
    function()
      local binds = S.real_binds()
      F.with_module(F.generated(nil, binds), { failing_chord = binds.approve.chord }, function(o, seen)
        assert(#seen.holds == 1 and #seen.binds == 5)
        assert(F.bind_for(seen, binds.approve.chord) == nil)
        for _, action in ipairs({ "stop", "resume", "deny", "give", "take" }) do
          assert(F.bind_for(seen, binds[action].chord), action .. " was not bound")
        end
        assert(#seen.logs == 1)
        assert(seen.logs[1]:find("bind refused " .. binds.approve.chord, 1, true), seen.logs[1])
        assert(#seen.rules == 2 and o.tandem_version ~= nil)
      end)
    end,
  },
  {
    "an action with an unsupported mode is logged and not bound",
    function()
      local binds = S.real_binds()
      binds.talk.mode = "latch"
      F.with_module(F.generated(nil, binds), {}, function(_, seen)
        assert(#seen.holds == 0 and #seen.binds == 6)
        assert(F.bind_for(seen, binds.talk.chord) == nil)
        assert(#seen.logs == 1 and seen.logs[1]:find(binds.talk.chord, 1, true))
      end)
    end,
  },
})
