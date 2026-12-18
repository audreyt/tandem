-- Tests for hypr/tandem_core.lua: argv quoting, the latch line and the bind
-- specifications built from the generated table.

local here = debug.getinfo(1, "S").source:match("^@(.*)/[^/]*$") or "."
package.path = here .. "/?.lua;" .. here .. "/../../hypr/?.lua;" .. package.path

local S = require("support")
local core = require("tandem_core")

local TANDEM = "/opt/tandem fixture/bin/tandem"

local function generated(binds)
  return { binds = binds, paths = { tandem = TANDEM, omarchy_shell = "/opt/omarchy/bin/omarchy-shell" } }
end

local function actions_of(specs)
  local actions = {}
  for index, spec in ipairs(specs) do
    actions[index] = spec.action
  end
  return table.concat(actions, ",")
end

--- What a shell hands a program for the quoted command line, one entry per
--- argument.
local function shell_words(command_line)
  local script = [[for word; do printf '%s\0' "$word"; done]]
  local pipe = assert(io.popen("sh -c " .. core.quote({ script }) .. " sh " .. command_line))
  local output = pipe:read("a")
  pipe:close()

  local words = {}
  for word in output:gmatch("([^\0]*)\0") do
    words[#words + 1] = word
  end
  return words
end

S.run({
  {
    "quote wraps every word in single quotes",
    function()
      assert(core.quote({ "/bin/tandem", "stop", "--effects-only" }) == "'/bin/tandem' 'stop' '--effects-only'")
      assert(core.quote({ "it's" }) == [['it'\''s']])
      assert(core.quote({}) == "")
    end,
  },
  {
    "quote keeps hostile arguments as data through a real shell",
    function()
      S.with_tmpdir(function(dir)
        local marker = dir .. "/injected"
        local argv = {
          "a'b",
          "$(touch " .. marker .. ")",
          "`touch " .. marker .. "`",
          "; touch " .. marker .. " #",
          "two\nlines",
          'double " quote',
          "back\\slash",
          "$HOME *",
          "已恢復",
          "",
          "-n",
        }
        local words = shell_words(core.quote(argv))
        assert(#words == #argv, "argument count " .. #words)
        for index, value in ipairs(argv) do
          assert(words[index] == value, "argument " .. index .. " changed")
        end
        assert(not S.exists(marker), "an argument ran as a command")
      end)
    end,
  },
  {
    "parse_latch accepts exactly the line src/core/latch.ts accepts",
    function()
      local function parsed(text)
        local latch = core.parse_latch(text)
        return latch and (string.format("%d", latch.epoch) .. ":" .. tostring(latch.stopped))
      end
      assert(parsed("0 0\n") == "0:false")
      assert(parsed("7 1\n") == "7:true")
      assert(parsed("12 0") == "12:false")
      assert(parsed("9007199254740990 1\n") == "9007199254740990:true")
      for _, text in ipairs({
        "",
        "\n",
        "1\n",
        "1 2\n",
        "01 1\n",
        "00 0\n",
        "-1 1\n",
        "1  1\n",
        " 1 1\n",
        "1 1 \n",
        "1 1\n\n",
        "1 1\r\n",
        "1.0 1\n",
        "x 1\n",
        "9007199254740991 1\n",
        "99999999999999999999999999 0\n",
      }) do
        assert(core.parse_latch(text) == nil, "accepted " .. string.format("%q", text))
      end
    end,
  },
  {
    "read_latch: a missing file is 0 0, an unparseable file is epoch 0 and stopped",
    function()
      S.with_tmpdir(function(dir)
        local path = core.latch_path(dir)
        assert(path == dir .. "/ctl")

        local missing = core.read_latch(path)
        assert(missing.epoch == 0 and missing.stopped == false)

        S.write(path, "not a latch\n")
        local broken = core.read_latch(path)
        assert(broken.epoch == 0 and broken.stopped == true)

        S.write(path, "41 1\n")
        local set = core.read_latch(path)
        assert(set.epoch == 41 and set.stopped == true)
      end)
    end,
  },
  {
    "advance_latch writes the next epoch with a temp file and rename",
    function()
      S.with_tmpdir(function(dir)
        local path = core.latch_path(dir)

        local first = core.advance_latch(dir, true, true)
        assert(first.epoch == 1 and first.stopped == true)
        assert(S.read(path) == "1 1\n")

        local second = core.advance_latch(dir, false, true)
        assert(second.epoch == 2 and second.stopped == false)
        assert(S.read(path) == "2 0\n")

        assert(not S.exists(path .. ".hypr.tmp"), "the temp file was left behind")
      end)
    end,
  },
  {
    "advance_latch without rename writes the same line in place",
    function()
      S.with_tmpdir(function(dir)
        S.write(core.latch_path(dir), "8 0\n")
        core.advance_latch(dir, true, false)
        assert(S.read(core.latch_path(dir)) == "9 1\n")
      end)
    end,
  },
  {
    "advance_latch rewrites an unparseable latch as 1 1",
    function()
      S.with_tmpdir(function(dir)
        S.write(core.latch_path(dir), "garbage")
        core.advance_latch(dir, true, true)
        assert(S.read(core.latch_path(dir)) == "1 1\n")
      end)
    end,
  },
  {
    "advance_latch raises and leaves no temp file when the directory is missing",
    function()
      S.with_tmpdir(function(dir)
        local gone = dir .. "/gone"
        assert(not pcall(core.advance_latch, gone, true, true))
        assert(not pcall(core.advance_latch, gone, true, false))
        assert(not S.exists(gone))
      end)
    end,
  },
  {
    "bind_specs: the real binds.json gives one spec per action with a chord",
    function()
      local binds = S.real_binds()
      local specs, rejected = core.bind_specs(generated(binds))

      local with_chord = 0
      for _, bind in pairs(binds) do
        if type(bind) == "table" and bind.chord then
          with_chord = with_chord + 1
        end
      end
      assert(#specs == with_chord, #specs .. " specs for " .. with_chord .. " chords")
      assert(#rejected == 0)
      assert(actions_of(specs) == "talk,stop,resume,approve,deny,give,take", actions_of(specs))

      local seen = {}
      for _, spec in ipairs(specs) do
        assert(spec.chord == binds[spec.action].chord, spec.action .. " chord")
        assert(not seen[spec.chord], "chord bound twice: " .. spec.chord)
        seen[spec.chord] = true
      end
    end,
  },
  {
    "bind_specs: talk in hold mode carries the listen start and stop commands",
    function()
      local talk = core.bind_specs(generated(S.real_binds()))[1]
      assert(talk.action == "talk" and talk.command == nil and talk.call == nil)
      assert(talk.hold.press == core.quote({ TANDEM, "listen", "start" }))
      assert(talk.hold.release == core.quote({ TANDEM, "listen", "stop" }))
    end,
  },
  {
    "bind_specs: talk in press mode is one listen toggle command",
    function()
      local binds = S.real_binds()
      binds.talk.mode = "press"
      local talk = core.bind_specs(generated(binds))[1]
      assert(talk.hold == nil and talk.call == nil)
      assert(talk.command == core.quote({ TANDEM, "listen", "toggle" }))
    end,
  },
  {
    "bind_specs: every other action calls its function on o",
    function()
      local calls = {}
      for _, spec in ipairs(core.bind_specs(generated(S.real_binds()))) do
        if spec.action ~= "talk" then
          assert(spec.hold == nil and spec.command == nil)
          calls[#calls + 1] = spec.action .. "=" .. spec.call
        end
      end
      assert(
        table.concat(calls, ",")
          == "stop=tandem_stop,resume=tandem_resume,approve=tandem_approve,deny=tandem_deny,give=tandem_give,take=tandem_take"
      )
    end,
  },
  {
    "bind_specs: a nil action and a null chord yield no bind and no error",
    function()
      local binds = S.real_binds()
      binds.talk = nil
      binds.deny = S.json_decode('{"chord": null, "mode": "press"}')
      local specs, rejected = core.bind_specs(generated(binds))
      assert(actions_of(specs) == "stop,resume,approve,give,take", actions_of(specs))
      assert(#rejected == 0)

      local none, none_rejected = core.bind_specs(generated({}))
      assert(#none == 0 and #none_rejected == 0)
    end,
  },
  {
    "bind_specs: an action with an unsupported mode is rejected, the rest stay",
    function()
      local binds = S.real_binds()
      binds.talk.mode = "latch"
      binds.give.mode = "hold"
      local specs, rejected = core.bind_specs(generated(binds))
      assert(actions_of(specs) == "stop,resume,approve,deny,take", actions_of(specs))
      assert(#rejected == 2)
      assert(rejected[1].action == "talk" and rejected[1].mode == "latch")
      assert(rejected[2].action == "give" and rejected[2].chord == binds.give.chord)
    end,
  },
})
