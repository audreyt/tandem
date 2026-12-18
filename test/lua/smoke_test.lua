-- Smoke test for the standalone Lua harness: plain assertions only.

assert(1 + 1 == 2, "arithmetic")
assert(type("tandem") == "string", "string type")
assert(("a,b,c"):match("b") == "b", "pattern match")

local values = { 3, 1, 2 }
table.sort(values)
assert(values[1] == 1 and values[2] == 2 and values[3] == 3, "table.sort")

print("smoke_test.lua: assertions ok")
