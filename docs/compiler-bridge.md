# Chapter 3: Talking to the Compiler — The Compiler Bridge

The Titan 0.7 compiler is a Titan library, `titan-compiler`, that ships with the SDK as `titan-compiler.so` or `titan-compiler.dll`. `titan-language-server` imports its modules like any other and links them dynamically, so each worker process runs the compiler of the SDK its workspace root selected (see [Chapter 1](server-data-flow.md#compiler-compatibility)). There is no Lua table decoding between the two: the compiler hands back typed syntax trees, checked modules and diagnostics.

The server still keeps its own records. Compiler values are large, belong to one process and cannot be stored in SQLite. [`src/server/compiler_bridge/`](../src/server/compiler_bridge/compiler_bridge.titan) decides which modules to check and turns the results into small detached records that the rest of the server indexes.

## Files of the bridge

`server.compiler_bridge` is one folder module. Its files share a namespace, so private helpers and `local` fields need no public accessors.

| File | What it owns |
| --- | --- |
| [`compiler_bridge.titan`](../src/server/compiler_bridge/compiler_bridge.titan) | Imports and the detached records: `ModuleSnapshot`, `SymbolOccurrence`, `HoverSummary`, `Fold`, `Diagnostic`, `Manifest`, `Analysis`, `CHeaderDependency`, and the `Compiler` itself. |
| [`loader.titan`](../src/server/compiler_bridge/loader.titan) | The selected SDK: target pack, Clang and query worker, source and provider roots, `extra_ffi_cppflags`, and `Compiler:cache_identity`. |
| [`modules.titan`](../src/server/compiler_bridge/modules.titan) | The modules this process has checked, and how one module is checked against them. |
| [`analysis.titan`](../src/server/compiler_bridge/analysis.titan) | The entry points `analyze_incremental` and `analyze`, and snapshot assembly. |
| [`edited.titan`](../src/server/compiler_bridge/edited.titan) | One module at unsaved bytes: `analyze_edited`, and the stopgaps that let it describe text with errors. |
| [`outline.titan`](../src/server/compiler_bridge/outline.titan) | One walk over a module's syntax for what the checker has no facts about: folding regions, namespaces, C type names, type binders and `case` labels. |
| [`uses.titan`](../src/server/compiler_bridge/uses.titan) | One walk over a module's checked tree for the type arguments and conversions each written name goes through. |
| [`symbols.titan`](../src/server/compiler_bridge/symbols.titan) | Occurrences, and the identity of each declaration. |
| [`descriptions.titan`](../src/server/compiler_bridge/descriptions.titan) | Hover text: named signatures and member summaries. |
| [`completion.titan`](../src/server/compiler_bridge/completion.titan) | Completion in one edited module. |
| [`c_names.titan`](../src/server/compiler_bridge/c_names.titan) | The names C headers declare, for completion. |
| [`calls.titan`](../src/server/compiler_bridge/calls.titan) | Signatures with parameter names, and call snippets, for completed callables. |
| [`queries.titan`](../src/server/compiler_bridge/queries.titan) | Remembered Clang answers and the C headers behind them. |
| [`providers.titan`](../src/server/compiler_bridge/providers.titan) | Indexed compiled providers. |
| [`externals.titan`](../src/server/compiler_bridge/externals.titan) | Where a module outside the project would come from now. |
| [`dts.titan`](../src/server/compiler_bridge/dts.titan) | The TypeScript bindings generator, which is still Lua. |

Module variables follow Titan's folder rule: a declaration sees only earlier ones, with the main file first and the others in byte order. The module's constants therefore live in `compiler_bridge.titan` or in the file that uses them.

## Selecting an SDK

The router starts each worker with `TITAN_ROOT` set to the selected SDK and `TITAN_PATH_0_7` set to its `lib/titan/0.7` (`worker_environment` in [`root_settings.titan`](../src/server/root_settings.titan)). The dynamic loader therefore finds that SDK's `titan` and `titan-compiler` before any server code runs.

`load` reads the SDK's `target.tpk`, refuses a pack whose ABI revision is not 3, and finds the C toolchain: `TITAN_CLANG` or `clang`, its resource directory, and the SDK's `query` worker. `Compiler:configure` turns a `titan-config.lua` into resolver options. `extra_ffi_cppflags` is split as a POSIX shell would and accepts only `-I`, `-D` and `-U`, because those are the words that describe a C environment to the query worker. Any other word is a configuration error that names it.

`Compiler:cache_identity` covers the target pack and the filesystem identities of both compiled libraries. A change to any of them discards published facts.

## Checking modules

`Compiler.modules` maps each module name to a `ModuleEntry`: its syntax and check result, or the compiled provider elected for it. An analysis rechecks the dirty modules and reuses the rest.

1. `Compiler:expire` drops the dirty modules, modules whose bytes differ, modules that left the project and external modules that failed last time.
2. `Compiler:externals_moved` locates every module outside the project again. If one would now come from other files, or its files or the C headers it reads changed, the whole table is dropped.
3. `Checking:project` parses a module, brings its imports into the table, and calls `checker.check` with their interfaces.
4. An import the table lacks and the project does not declare sends the importer through `resolver.resolve`, which elects sources and providers for everything it reaches.

A cold start goes straight to the resolver with every project module, so each provider is read once.

An analysis reports the modules it checked and the external modules they reach through imports. An error inside an external source is reported once for each project module that imports it, directly or through other externals. A project module that gets there only through another project module reports that import instead. A module that doesn't reach the broken one is unaffected.

A module's check sees only its dependencies' interfaces. The project graph decides which importers become dirty when an interface changes, as [Chapter 4](sqlite-backend-storage.md) describes; the bridge does not repeat that decision.

Two entry points check bytes that are not saved. `Compiler:analyze_edited` checks one open module for hover, working around its errors ([chapter 6](completion.md)), and leaves the table as it was. `Compiler:analyze` checks a whole project speculatively, for rename: it works on a copy of the table and rechecks only the changed modules and their importers.

### What a manifest compares

`Manifest.serialized` is the module's public interface as the compiler encodes it. `Manifest.source_serialized` also covers the module's source text without its spacing and ordinary comments. Importers that name the module with `.titan` can see its local declarations, so they are rechecked when that second value changes. Documentation comments stay in it because hovers show them.

## Occurrences and identities

The checker records a fact for most written names: the type, the documentation, and either the defining span or the declaring module and member. `module_symbols` turns each fact into a `SymbolOccurrence`. Four kinds of names have no fact of their own and come from the outline instead: import aliases, `ffi`, type binders, and the union parts a `case` arm names.

A declaration that another module can refer to is identified by name, such as `library`, `Box.size` and a NUL between them. A local declaration is identified by its position. This matters because an importer keeps its published occurrences while the declaring file is edited: an identity made of positions would point at the wrong bytes after the first inserted line.

In a shorthand `case` pattern one identifier is both a new local and a use of the union part. Its occurrence carries both identities (`declaration_id` and `case_part_id`), which lets rename expand the shorthand ([Chapter 5](semantic-features.md)).

## Serializing compiler work

Checking runs synchronously, but a C query or a provider read can suspend its Task. [`compiler_scheduler.titan`](../src/server/compiler_scheduler.titan) gives one Task at a time the right to use the compiler, in arrival order:

```titan
record Permit
  local const owner: Scheduler
  local released: boolean
end

function Scheduler:acquire(): Permit
  if not self.active then
    self.active = true
    -- ...
    return Permit(self, false)
  end

  local waiter = Waiter(
    async.running(), async.ResumeToken("server.compiler_scheduler"),
    true, false)
  self.waiters[#self.waiters + 1] = waiter
  -- ...
  local abandon = function () self:abandon(waiter) end
  do
    async.suspend(waiter.resume_token, abandon)
    waiter.queued = false
    -- ...
    return Permit(self, false)
  catch
    self:abandon(waiter)
    raise
  end
end

function Permit:release()
  if self.released then return end
  self.released = true
  -- ...
  self.owner:release_owner()
end
```
*Source: [`src/server/compiler_scheduler.titan`](../src/server/compiler_scheduler.titan) — `Permit`, `Scheduler:acquire`, `Permit:release`*

When `Scheduler:grant_next` wakes a parked waiter, it sets `waiter.reserved = true` while leaving `waiter.queued = true` until the resumed Task clears it after `async.suspend`. Because libuv delivers resumes through a timer callback, cancellation can arrive after `grant_next` cleared the suspension hook and before the Task executes the line after `async.suspend`. The `catch` block calls `self:abandon(waiter)`, sees both `queued` and `reserved`, and forwards ownership to the next waiter instead of deadlocking the scheduler.

Every bridge entry point takes the permit and releases it with `defer`.

## Clang queries and headers

`Queries` implements the compiler's `cmodel.Queries` interface over the SDK's Clang worker. It remembers each answer under the full C environment and the questions asked: headers in order, defines, include roots and the module. An answer also lists the files Clang looked for. `observed_headers` records each one, as a `file` dependency with a digest of its bytes or as a `search` dependency that must stay absent.

A remembered answer is used only while every recorded dependency still has the same identity. Header bytes are always hashed again. An edit can keep both size and modification time, and `fs.Stat` reports no change time that would reveal it. `HeaderValidation` hashes each header at most once per pass.

Clang names no files when it refuses a question, for example because a header is missing or has a syntax error. `Queries:watched` then follows the `#include` lines from the module's own headers through the header text, so that repairing any of them rechecks the module. It doesn't evaluate `#if`, and it doesn't look in the system's include directories.

Each query emits a `compiler.c_query` debug event with the module, the number of questions, whether the answer was remembered, and `wall_ms`.

## Compiled providers

`titan.so` and `titan-compiler.so` are tens of megabytes. `ProviderFiles` indexes an image when the resolver first inspects it and hands the same index to later resolver jobs while the file's identity is unchanged. The index needs a digest only for final links, so the filesystem identity stands in for it and the image is never hashed.

`Compiler:locate_externals` answers a narrower question for the project service: which files would satisfy an import now. The service compares that with what it recorded and rechecks importers when a supplier appears, disappears or changes precedence.

## Completion

`Compiler:complete` fills the caret with a placeholder name, parses the edited module, brings its imports into the table, and asks `checker.observe` what could stand there. New files and imports that are not saved yet therefore complete like saved ones. [Chapter 6](completion.md) covers the request side.

Clang answers only about names it is asked for. After `ffi.` or `foreign`, `Compiler:c_catalog` collects identifiers with the typed prefix from the headers the module reads, at most 256, and asks about those. A longer list is reported as incomplete, so the client asks again as the name grows.

An import string completes to the modules the published project uses, which the service already knows, and to the SDK's standard library (`Compiler:standard_modules`).

## Declaration documentation

Titan's compiler parses LDoc-style documentation comments attached to modules, top-level declarations, record fields, union variants, and Interface methods. The language server presents that documentation below the type, signature, and visibility block in hover, and in a completion item's documentation pane.

```titan
--- Select a count.
-- @param count The returned number.
-- @return The selected integer.
-- @usage functions.md#named-calls
function select(count: integer): integer
  return count
end
```

A leading module comment uses `@module` to distinguish itself from the first declaration's comment. Ordinary `--` comments and comment-like text inside string literals do not become documentation. The compiler's [documentation comment manual](https://github.com/mascarenhas/titan/blob/master/doc/language/modules.md#documentation-comments) defines attachment rules and supported comment forms.

### Rendering and manual-link sanitization

The checker attaches a detached `types.Document` (summary, description and ordered tags) to each declaration's facts. `document_text` in [`symbols.titan`](../src/server/compiler_bridge/symbols.titan) copies it into `documentation.Documentation` and `documentation.Tag` records. `Documentation:markdown` in [`src/server/documentation.titan`](../src/server/documentation.titan) formats `@param`/`@tparam`, `@field`/`@tfield` (through `named_tag`), `@return`/`@treturn`, `@usage`, `@see`, and arbitrary extension tags as Markdown in source order, retaining repeated tags and skipping structural or internal tags (`@module`, `@name`, `@class`, `@dts_origin`).

A `@usage` or `@see` value matching a safe relative Markdown path (`.md`, optionally with a `#fragment`, no leading `/`, and no `..`) resolves against `MANUAL_ROOT`, Titan's upstream `doc/language/` tree. Other `@usage` values render as fenced `titan` code blocks, and other `@see` values render as plain text. Because compiler metadata stores the relative path rather than a full URL, documentation hosting can change without rebuilding compiled providers:

```titan
local const MANUAL_ROOT = "https://github.com/mascarenhas/titan/blob/master/doc/language/"

local function manual_link(value: string): string?
  if strings.match(value, "^[A-Za-z0-9_./#-]+$") == nil or
      strings.sub(value, 1, 1) == "/" or
      strings.find(value, "..") ~= nil or strings.find(value, ".md") == nil then
    return nil
  end
  return MANUAL_ROOT .. value
end
```
*Source: [`src/server/documentation.titan`](../src/server/documentation.titan) — `MANUAL_ROOT`, `manual_link`*

````titan
function Documentation:markdown(): string
  local output = strings.writer()
  output:write(self.summary)
  if self.description ~= "" then output:write("\n\n" .. self.description) end
  for index = 1, #self.tags do
    local tag = self.tags[index]
    if tag.name ~= "module" and tag.name ~= "name" and tag.name ~= "class" and
       tag.name ~= "dts_origin" then
      output:write("\n\n")
      if tag.name == "param" or tag.name == "tparam" then
        named_tag(output, "Parameter", tag.value, tag.name == "tparam")
      elseif tag.name == "field" or tag.name == "tfield" then
        named_tag(output, "Field", tag.value, tag.name == "tfield")
      elseif tag.name == "return" or tag.name == "treturn" then
        output:write("**Returns:** " .. tag.value)
      elseif tag.name == "usage" then
        local link? = manual_link(tag.value)
        if link ~= nil then
          output:write("[More information](" .. link .. ")")
        else
          output:write("**Usage:**\n\n```titan\n" .. tag.value .. "\n```")
        end
      elseif tag.name == "see" then
        local link? = manual_link(tag.value)
        if link ~= nil then output:write("[See also](" .. link .. ")")
        else output:write("**See also:** " .. tag.value) end
      else
        output:write("**" .. tag.name .. ":** " .. tag.value)
      end
    end
  end
  return output:drain()
end
````
*Source: [`src/server/documentation.titan`](../src/server/documentation.titan) — `Documentation:markdown`*

### Saved and unsaved documentation

Publication stores the rendered Markdown beside each occurrence, so a saved hover reads one row. Unsaved hovers and completion render documentation from the edited module and the checked dependencies. An unsaved buffer for a dependency never changes what its importers show.

[`documentation_test.titan`](../src/server/documentation_test.titan) covers the Markdown and the link rules.

## TypeScript bindings

The bindings generator is the one part of the compiler that is still Lua. Since Titan `0.7.4`, it ships with the browser SDK as the self-contained `share/lua/5.5/titan-compiler/dts.lua` bundle together with Titan's vendored `lib/lua/5.5/titan_dts_lpeglabel.{so,dll}` module (zero external Lua rocks). [`lua_paths.titan`](../src/server/lua_paths.titan) points the embedded Lua state at `share/lua/5.5` and `lib/lua/5.5` of the selected SDK, and `Compiler:dts_module` loads the generator on first use.

- If the module is absent, `Compiler:has_dts` is false and browser analysis continues without generated bindings.
- If it is present but broken, the error is reported. A damaged SDK should not look like one without bindings.

[`dts.titan`](../src/server/compiler_bridge/dts.titan) validates every Lua result at that boundary (`required_map` and its companions) and returns typed records. Nothing else in the server reads compiler Lua tables.

Generated `.browser.titan` declarations carry `@dts_origin <relpath>:<line>:<col>[:<end_col>]` tags. `document_text` parses the tag for definitions, and go-to-definition follows it to the `.d.ts` file when that file is still there.

---

← Previous: [Chapter 2](protocol-and-concurrency.md) | [Table of Contents](index.md) | Next: [Chapter 4: Incremental Indexing, Provenance, and SQLite Storage](sqlite-backend-storage.md) →
