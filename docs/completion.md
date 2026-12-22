# Chapter 6: Unsaved Buffers — Private Completion and Live Hover

Completion analyzes unsaved editor buffers against one committed saved baseline, and once a completion request activates private analysis, hover follows edits to the active module as well. Definition, references, rename, folding, and diagnostics remain anchored to saved files.

At startup, `Coordinator:configure_completion` in [`src/server/coordinator.titan`](../src/server/coordinator.titan) enables document synchronization and completion routing. `initialize_result` in [`src/server/lifecycle.titan`](../src/server/lifecycle.titan) advertises full-document sync (`change: 1`), `.` and `:` trigger characters, and `labelDetailsSupport`. Explicit completion invocation works in lexical, import-name, qualified-type, and foreign-type positions. Inside a `foreign function`, where signatures and bodies write C types without a `foreign` prefix, types after `:` (parameters, results, locals, numeric `for`) and casts after `as` are foreign-type positions determined from tokens before the caret; those positions offer only C primitives and the module's C environment.

Candidates originate from compiler lookup at the caret: lexical bindings, visible module members, constructors and static functions, record and interface fields, instance methods, C aggregate fields, and the `ffi` value binding. Foreign types occupy a separate C namespace unaffected by local `ffi` shadowing. Direct `.titan` source imports retain their private Titan visibility, and C include inheritance follows compiler rules. Declaration and module doc comments appear in completion documentation and hover; see [Declaration documentation](compiler-bridge.md#declaration-documentation).

Completion edits replace the entire active identifier, including any suffix after the caret. Foreign-type completions replace only the name leaf while preserving pointer and qualifier syntax, and multiword C primitives insert their complete spelling. Comments and unrelated string literals produce no candidates, and unresolved receivers or syntax errors can yield empty or incomplete lists.

Private analysis uses the worker's target and the committed saved baseline; shadowed and inactive target variants never contribute candidates. An import string completes to the modules the published project uses and to every module of the selected SDK's standard library, whether or not anything imports it yet (`Compiler:standard_modules`). A module the project uses shows its own documentation, which each publication saves in `main.completion_descriptors`. Changing the target starts a fresh worker and replays open editor buffers without carrying over the previous worker's temporary completion or hover facts.

## Callable presentation and insertion

`CallPresenter:present` in [`src/server/compiler_bridge/calls.titan`](../src/server/compiler_bridge/calls.titan) formats callables in value and foreign-value positions. `label` and `filterText` remain the bare identifier, `detail` carries the full signature with parameter names, and clients advertising `labelDetailsSupport` receive the signature suffix in `labelDetails.detail`.

For snippet-capable clients, callable items carry a call snippet such as `choose(${1:first}, ${2:second})$0` using declared parameter names as placeholders (`arg1`, `arg2`, and so on when parameters are unnamed, without inventing names in the displayed signature). Placeholders escape `\`, `$`, and `}`. Bound methods include only explicit arguments; zero-argument callables insert `name()$0`; a variadic-only callable inserts a single empty tab stop (`$1`). Type positions, including function type aliases, always insert plain names. `completion_call_snippet` in [`src/server/lsp_types.titan`](../src/server/lsp_types.titan) suppresses the snippet when call or generic arguments (`(`, `{`, `<|`, quoted or long-bracket strings) already follow the identifier across whitespace or comments while keeping the whole-token replacement range.

`titan.completion.insertCallSnippets` defaults to `true` (standalone clients send `initializationOptions.insertCallSnippets: false`). Disabling it inserts plain identifiers when taking function or bound-method references, because the compiler's completion context does not expose an expected callable type at the caret. Clients lacking `snippetSupport` always receive plain text; signature display is independent of insertion policy.

The compiler's candidates give a callable's type but not its parameter names. `CallNames` collects those from the edited module's syntax, from the interfaces of checked modules, or from the C prototype. When two callables share a name and a parameter count but not their parameter names, the names are left out instead of guessed.

## Hover from recent completion

Each accepted private preparation also writes per-occurrence rendered Markdown (`PreparedView:completion_hovers`) for every captured contributor of the active logical module. Hover queries read those scalar TEMP rows without rechecking source.

The compiler describes only a module that checks, and text being edited often does not. `Compiler:analyze_edited` in [`edited.titan`](../src/server/compiler_bridge/edited.titan) therefore tries the text as written first. If that fails, it puts `(nil as value)`, an expression that fits most positions, in place of the name at the caret, and then of each expression the compiler rejects, for up to four more checks. So accepting `combine(count, label)` still shows what `combine` is while `count` and `label` are undeclared. `EditedModule:editor_range` maps the hovers back to the editor's text; the replaced expressions have none until the text checks. A module that does not parse, or whose errors are not in expressions, keeps the hovers it had.

The first completion request activates live private hover for the active document and logical module. Subsequent buffer edits — including accepting a call snippet — coalesce behind a 200 ms trailing debounce (`HOVER_DEBOUNCE_MS`). Newer edits cancel superseded preparation, and explicit completion requests preempt queued hover refreshes. Debounced hover preparation checks the captured editor bytes as they are, so newly inserted callees and arguments gain exact hover facts without another completion trigger while imports read one committed saved baseline.

When a usable preparation finishes, it atomically replaces the accepted `HoverContext`. During debounce, compilation, or transient syntax errors, the preceding accepted snapshot stays queryable with its original version and saved-generation provenance. `HoverContext:follow` records one conservative common-prefix/common-suffix `ByteChange` (`changed_bytes`) per full-sync edit, up to 64 changes per contributor (`exhausted` beyond that). `Service:read_hover` maps the current caret byte backward (`HoverFile:original_offset`), queries `temp.retained_hovers` under the SQLite lease, maps the hit span forward (`HoverFile:current_span`), and rejects the match if any edit touched the occurrence, altered its token bytes, or joined adjacent identifier characters at either boundary. Two disjoint edits inside one full-sync payload conservatively omit occurrences between them. Untouched occurrences display their retained type and documentation without ever being relabeled as current-version facts, and provisional completion candidates never authorize hover.

```titan
local const HOVER_DEBOUNCE_MS = 200
-- ...
function Service:hover(capture: buffers.Capture): dispatcher.SemanticOutcome?
  for _ = 1, 2 do
    local context? = self.hover_context
    if self.closed or context == nil or not self.buffers:current(capture) then return nil end
    local outcome? = self:read_hover(capture, context)
    if outcome ~= nil then return outcome end
    -- An accepted artifact may change while the lookup waits for SQL. Retained
    -- original rows cover that handoff; retry once also finds a newly available
    -- occurrence that was absent from the previous hover snapshot.
    if self.hover_context == context then return nil end
  end
  return nil
end
```
*Source: [`src/server/completion_service.titan`](../src/server/completion_service.titan) — `HOVER_DEBOUNCE_MS`, `Service:hover`*

Hover requests capture exact editor inputs synchronously in `Application:capture_hover` before scheduling a `Task`, rejecting results superseded during SQL reads. Closing and reopening a document or exceeding a contributor's buffer cap retires its context; reopening the active path schedules fresh analysis under a new session that cannot borrow prior occurrences. Saving keeps the accepted hover active while the watcher reindexes disk; committing the new saved generation queues reanalysis against the updated baseline.

Dirty text before the first completion returns no hover result, as does any occurrence without a safe edit mapping. Clean open text matching committed bytes and closed documents use saved hover (`Features:matches_source`).

Optional hover rows are capped at 4 MiB and 100,000 occurrences (`MAX_HOVER_BYTES` and `MAX_HOVER_ROWS` in [`src/server/completion_types.titan`](../src/server/completion_types.titan)), counted inside the shared TEMP snapshot budget. Dedicated `temp.retained_hover_*` tables isolate accepted hover from candidate eviction and saved-generation cleanup. `Store:publish_hover` retains one preceding artifact (`previous_id`) across pointer swap so a lookup queued behind SQL publication finishes cleanly against its captured snapshot ID; the following publication retires it, and `Service:hover` retries once if `hover_context` advanced during the wait. Fresh completion candidates become visible only after their usable hover artifact is accepted, covering immediate snippet selection. Exceeding a hover cap preserves valid completion candidates and retains the prior accepted hover artifact; process exit drops all TEMP rows.

## Input and publication ownership

`BufferStore` in [`src/server/document_buffers.titan`](../src/server/document_buffers.titan) assigns a fresh monotonic `session` to each open document, accepts strictly increasing versions, and tracks retained byte totals. Before the coordinator spawns a request `Task`, `BufferStore:capture` freezes an immutable `Capture` containing `const {Input}` and `const {string}` views:

```titan
record Capture
  const document: Input
  const inputs: const {Input}
  const unavailable_paths: const {string}
  const epoch: integer
  const position: source_text.Position
end
-- ...
function BufferStore:capture(path: string, position: source_text.Position): Capture?
  if self.capacity_exceeded then return nil end
  local state? = self:find(path)
  if state == nil or state.input == nil then return nil end
  local unavailable: {string} = {}
  for index = 1, #self.documents do
    if self.documents[index].input == nil then
      unavailable[#unavailable + 1] = self.documents[index].path
    end
  end
  local unavailable_paths = unavailable as const {string}
  return Capture {
    document = state.input,
    inputs = self:inputs(),
    unavailable_paths = unavailable_paths,
    epoch = self.revision,
    position = position,
  }
end
```
*Source: [`src/server/document_buffers.titan`](../src/server/document_buffers.titan) — `Capture`, `BufferStore:capture`*

Every open selected contributor of the active folder module participates in private analysis (`Request:active_module`), while open inactive target variants contribute nothing and receive no semantic completion. Editor text in other modules is ignored so imports resolve against one committed saved baseline.

For an unsaved file not yet present in `main.semantic_files`, `find` in [`src/server/completion_discovery.titan`](../src/server/completion_discovery.titan) proves unambiguous module ownership purely from captured roots, include/exclude filters, inactive-variant paths, open paths, and the committed baseline — without filesystem I/O. It imports `server.project_discovery` through its ordinary compiled public interface (`relative_parent`, `valid_path_components`, `valid_module_name`, `module_path`, `terminal_component`, `module_owner`), avoiding production `.titan` source imports across server modules. Known saved ownership remains authoritative; untitled, unmapped, inactive, ambiguous, excluded, and uncovered paths yield no candidates.

Each publication writes the completion baseline (`completion_store.publish_saved`) in the same SQLite transaction as the saved semantic facts: the source roots, the include, exclude and inactive paths, and the name and provenance of every module the project uses. Completion reads only that committed baseline, never mutable graph rows.

`Service:prepare` passes the baseline's project sources and the edited module to `Compiler:complete` ([`src/server/compiler_bridge/completion.titan`](../src/server/compiler_bridge/completion.titan)). The compiler fills the caret with a marked name in a copy of the file, checks the imports the edited text writes, and reports what could stand at the mark. Modules this worker has already checked are reused, so the cost is one module's check. After a restart on a warm database, the first completion also checks the edited module's dependencies.

An unsaved buffer in another module is never read here. Unsaved imports, new files and new C headers in the edited module are. The watcher follows only the headers that the saved analysis read (`Store:unwatched_headers`), so a header that only unsaved text imports gets special care: each repeated request compares its bytes again before reusing prepared candidates, and the module has no private hovers until the import is saved.

C names need a second step, because Clang answers only about names it is asked for. In a C position the bridge scans the headers the module reads for file-scope declarations that start with the typed prefix, and asks about those ([`c_names.titan`](../src/server/compiler_bridge/c_names.titan)). Clang refuses a whole question for one undeclared name, such as a declaration under an `#if` that is off, so the bridge drops the refused name and asks again, up to 16 times. Object-like macros whose body reads like an expression are asked about with the declarations; if one of them turns out not to be a value, that list leaves the macros out. The list stops at 256 names, and typing more of the name narrows it.

## TEMP storage and selection

Completion shares the workspace's serialized SQLite connection; see [Connection ownership](sqlite-backend-storage.md#connection-ownership). `workspace_store.open` sets `PRAGMA temp_store = MEMORY`, and `completion_store.open` verifies that `PRAGMA temp_store` reads back `2` before creating any TEMP table. Saved publications, TEMP writes, and logical reads each hold the connection lease for their entire unit of work.

`write_candidates` in [`src/server/completion_store.titan`](../src/server/completion_store.titan) inserts 11 rows of 17 bindings per statement (187 parameters), staying below Titan's 200-argument variadic call limit; optional `call_snippet` and `documentation` fields pass empty blobs restored to SQL `NULL` by `NULLIF(?, X'')`. A superseded TEMP publication returns `false` and rolls back its entire transaction.

TEMP tables (`open_documents`, `completion_snapshots`, `completion_inputs`, `covered_modules`, `completion_candidates`, `completion_hovers`, and `retained_hover_*`) enforce cascading foreign keys exclusively within `temp`. Explicit `covered_modules` rows cover empty or errored analyses so obsolete saved declarations cannot leak through under another prefix.

Fresh selection runs strictly qualified `SELECT` statements over scalar TEMP columns under one lease: validating `saved_generation`, `context_key`, `prefix`, and live `open_documents`, deduplicating shadowed bindings with `ROW_NUMBER() OVER (PARTITION BY lookup_domain, lookup_key ORDER BY scope_depth DESC, declaration_order DESC, ordinal)`, and filtering prefixes with a binary, case-sensitive range (`label COLLATE BINARY >= ? AND label COLLATE BINARY < ?` using `prefix_upper`) so `_` matches literally. Selection caps responses at 200 items and sets `isIncomplete` on truncation or non-`complete` quality:

```titan
function Store:select(snapshot_id: string, context_key: string,
                       prefix: string, limit: integer, current: Current): facts.Selection?
  if self.closed then return nil end
  local access = self.store:acquire()
  defer access:release()
  local connection = access.connection
  local snapshots = sql.rows(connection,
    "SELECT saved_generation,quality FROM temp.completion_snapshots WHERE id=? AND context_key=? AND prefix=?",
    blob(snapshot_id), blob(context_key), prefix)
  if #snapshots ~= 1 or not current() or
      not current_generation(connection, snapshots[1]:get(1)) then return nil end
  if sql.scalar_integer(connection,
      "SELECT count(*) FROM temp.completion_inputs AS i WHERE i.snapshot_id=? AND i.session>0 " ..
      "AND NOT EXISTS(SELECT 1 FROM temp.open_documents AS d WHERE d.filename=i.filename " ..
      "AND d.session=i.session AND d.version=i.version AND d.contents=i.contents)", blob(snapshot_id)) ~= 0 then
    return nil
  end
  return select_candidates(connection, snapshot_id, prefix, limit, snapshots[1]:get(2), current)
end
```
*Source: [`src/server/completion_store.titan`](../src/server/completion_store.titan) — `Store:select`*

While replacement preparation runs after an edit, a saved refresh, or header revalidation, `Service:provisional` reuses the last prepared TEMP snapshot for the same document and open session whenever the source bytes preceding the active token match `ready.anchor` verbatim. Provisional selection (`Store:select_provisional`) reads only that retained TEMP snapshot — never mixing old candidates with newer saved rows — filters with the current prefix, computes the whole-token replacement range from current UTF-16 text, and always marks `isIncomplete: true`.

When neither a fresh nor a provisional result is available, `Service:answer` polls for up to 150 ms (15 iterations of `timer.sleep(10)`), then returns an empty incomplete list if preparation has not finished. Request cancellation detaches only the caller; `Store:write` executes every TEMP transaction in an independent `Task` so cancellation cannot strand an uncommitted SQLite transaction, and `Service:close` joins all writers before closing the store. Input changes cancel superseded private preparation tasks.

Saving a file never promotes TEMP facts: the watcher reindexes disk independently. Closing a document retires its TEMP rows, and reopening opens a new session that cannot reuse old snapshots. A newer saved generation disqualifies older snapshots from fresh selection while allowing bounded provisional reuse across ordinary saves; the first accepted `View` and any later semantic configuration change advance `minimum_saved_generation` (`Service:saved_changed`), retiring earlier provisional completion and retained hover. Other database connections cannot see TEMP tables.

## Bounds and checks

| Bound | Value | Owner |
| --- | --- | --- |
| Editor text per document, per workspace, tracked documents | 4 MiB, 32 MiB, 256 | `document_buffers` |
| Derived snapshot size, total, count, candidates per snapshot | 16 MiB, 64 MiB, 16, 100,000 | `completion_store` |
| Captured saved baseline source | 32 MiB | `completion_store` |
| Header names asked about in one C completion | 256 | `compiler_bridge` |
Oversized editor text retains a version watermark so a later bounded full-sync update recovers cleanly. Exceeding the 256-document cap disables completion until restart (`capacity_exceeded`) because dropping an open contributor could falsely substitute saved bytes. Exceeding a preparation cap leaves completion incomplete. `make_snapshot_room` evicts the oldest snapshots across both completion and retained hover inventories by monotonic `serial`. These limits cap server-owned data rather than total process RSS.

Tests live beside each module (`*_test.titan`), and `make completion-protocol-test` drives the server over stdio. Between them they cover buffers, discovery, TEMP storage and its isolation, rollback, stale identities, unsaved files, imports and headers, call snippets, and modules reached only through another library (`testContextualBinaryCompletion` in [`scripts/test-completion-protocol.mjs`](../scripts/test-completion-protocol.mjs)).

## Design precedents

- [LSP 3.17 completion](https://github.com/microsoft/language-server-protocol/blob/gh-pages/_specifications/lsp/3.17/language/completion.md) keeps `label` as the bare name, places signatures in `labelDetails.detail` and `detail`, gates snippets on `snippetSupport`, and uses explicit whole-token `textEdit` plus `filterText` to avoid client word guessing.
- [LuaLS](https://luals.github.io/wiki/settings/#completionshowparams), [rust-analyzer](https://rust-analyzer.github.io/book/configuration#rust-analyzercompletioncallablesnippets), and [gopls](https://go.dev/gopls/settings#completeFunctionCalls) separate signature display from call insertion so users can take function references without snippet expansion.
- The [Haskell Language Server](https://github.com/haskell/haskell-language-server/blob/5327ae014b5fa7fce028f22c55499ddd9f0d2de7/ghcide/src/Development/IDE/Core/PositionMapping.hs) serves retained semantic results across edits via conservative position mapping, matching retained live hover here.
- [clangd](https://clangd.llvm.org/design/threads) debounces rebuilds across a 50–500 ms window; the fixed 200 ms `HOVER_DEBOUNCE_MS` sits within that range.

---

← Previous: [Chapter 5](semantic-features.md) | [Table of Contents](index.md) | Next: [Appendix A: Build System, Static Providers, Testing, and Packaging](native-build.md) →
