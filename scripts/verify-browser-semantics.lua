-- Validate the complete published semantic SDK, without invoking a toolchain.
local compiler, sdk, release, header_root = ...
if release == "" then release = nil end
local share = compiler .. "/share/lua/5.5/"
local suffix = package.config:sub(1, 1) == "\\" and "dll" or "so"
package.path = share .. "?.lua;" .. share .. "?/init.lua"
package.cpath = compiler .. "/lib/lua/5.5/?." .. suffix

local driver = require "titan-compiler.driver"
local compiler_io = require "titan-compiler.io"
local target = require "titan-compiler.browsertarget"
local support = require "titan"
local strategy = compiler_io.new_sync()
function strategy:run()
    error("browser semantic package verification must not launch a process")
end
local adapter = { sha256_binary = support._sha256_binary, sha256_stream = support._sha256_stream }
local options = { io = strategy, cache_adapter = adapter }
local accepted = assert(driver.browser_analysis_target(sdk, options))
-- The handle admits deliberate partial editor SDKs. Packaging requires the
-- complete inventory and checks it against the handle's already decoded bytes.
local resolver = driver.new_resolver_context({
    io = strategy, cache_adapter = adapter, target = "browser", analysis_only = true,
    browser_analysis_target = accepted, transient_caches = true,
})
local _, _, _, provider = driver.find_static_interface("", "titan.browser", resolver)
assert(provider and provider.archive == accepted.provider_file, "titan.a: missing its browser interface")
local expected = {
    "titan.async", "titan.browser", "titan.coroutine", "titan.fs", "titan.gc",
    "titan.http", "titan.io", "titan.iteration", "titan.json", "titan.lua",
    "titan.math", "titan.os", "titan.path", "titan.peg", "titan.protobuf",
    "titan.reflect", "titan.sqlite3", "titan.string", "titan.test", "titan.thread",
    "titan.timer", "titan.transfer", "titan.url", "titan.websocket",
}
assert(table.concat(provider.key_order, " ") == table.concat(expected, " "),
    "browser semantic pack is not the complete standard provider")
assert(driver.close_resolver_context(resolver))
local absent = {
    "titan.net\trequires native sockets",
    "titan.ssl\trequires OpenSSL and native sockets",
    "titan.uv\trequires libuv",
    "",
}
assert(strategy:read_file(accepted.directory .. "/absent-modules", 64 * 1024) == table.concat(absent, "\n"),
    "absent-modules: not the canonical browser absent-module inventory")
local descriptor = assert(target.decode_analysis(options,
    assert(strategy:read_file(accepted.directory .. "/analysis-target", 64 * 1024))))
local headers_base = (header_root and header_root ~= "") and header_root or sdk
local browser_headers = driver.installed_paths(headers_base, "browser").lua_source
local native_headers = driver.installed_paths(headers_base).lua_source
local selected_headers
if strategy:lstat(browser_headers) then
    selected_headers = browser_headers
elseif strategy:lstat(native_headers) then
    selected_headers = native_headers
end
if selected_headers then
    local sha256 = require "titan-compiler.sha256"
    local names, list_err = strategy:list(selected_headers)
    assert(names, selected_headers .. ": cannot list Lua headers: " .. tostring(list_err))
    local headers = {}
    for _, name in ipairs(names) do
        if name:match("^[^/\\]+[.]h$") then headers[#headers + 1] = name end
    end
    table.sort(headers)
    assert(#headers > 0, selected_headers .. ": no installed Lua headers")
    local lines = {}
    for _, name in ipairs(headers) do
        local bytes, read_err = strategy:read_file(selected_headers .. "/" .. name)
        assert(bytes, selected_headers .. "/" .. name .. ": " .. tostring(read_err))
        lines[#lines + 1] = name .. " " .. sha256.hex_via(adapter.sha256_binary, bytes) .. "\n"
    end
    local digest = sha256.hex_via(adapter.sha256_binary, table.concat(lines))
    assert(digest == descriptor.lua.headers_sha256,
        selected_headers .. ": matching SDK Lua headers are required (digest disagrees with analysis-target)")
end
if release then
    assert(driver.TITAN_VERSION == release, "SDK compiler release differs from companion")
    assert(descriptor.release == release, "browser descriptor release differs from companion")
end
print(descriptor.build_profile)
