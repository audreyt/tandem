-- Runs every test/lua/*_test.lua next to this script (Lua 5.5, no rocks).
-- Exits 1 when any test file fails to load/run, or when no test file exists.

local script = arg and arg[0] or "test/lua/run.lua"
local dir = script:match("^(.*)/[^/]*$") or "."

local handle = io.popen("ls " .. dir .. "/*_test.lua 2>/dev/null")
if handle == nil then
  print("FAIL no test files found under " .. dir)
  os.exit(1)
end

local files = {}
for line in handle:lines() do
  files[#files + 1] = line
end
handle:close()

if #files == 0 then
  print("FAIL no test files found under " .. dir)
  os.exit(1)
end

local failures = 0
for _, file in ipairs(files) do
  local ok, err = pcall(dofile, file)
  if ok then
    print("PASS " .. file)
  else
    failures = failures + 1
    print("FAIL " .. file .. ": " .. tostring(err))
  end
end

print(string.format("%d passed, %d failed", #files - failures, failures))
os.exit(failures > 0 and 1 or 0)
