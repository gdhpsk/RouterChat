# RouterChat performance audit and design (v0.3.0 → next)

Role: performance engineer. Scope: runtime and load performance of the React/Vite frontend (`src/**`) and the Tauri command handlers (`src-tauri/src/**`). Analysis only; no source changed.

Measured baseline (production `vite build`, run into a scratch dir):

| Artifact | Size |
|---|---|
| `index-*.js` (single chunk, everything) | **963 KB min / 295 KB gzip** |
| `index-*.css` | 78 KB min / 18 KB gzip |
| KaTeX fonts (woff2 + woff + ttf, all emitted) | ~1.1 MB on disk |

Source composition of the JS chunk (from the source map, unminified source chars):

| Package | Source KB | Needed at startup? |
|---|---|---|
| katex | 586 | No: only when a message contains math |
| highlight.js (lowlight `common`, 37 grammars) | 378 | No: only when a code block is shown |
| app `src/` | 290 | Partly (settings, MCP, params, picker are not) |
| react-dom | 131 | Yes |
| @tauri-apps/api | 130 | Partly |
| micromark + mdast + unified + hast (react-markdown pipeline) | ~550 | Yes, but it can be made lighter (see §6) |

So **about 40% of the startup bundle is katex + highlight.js**, which most first screens never use.

---

## 0. Executive summary (priority order)

| # | Problem | Impact | Fix | Effort |
|---|---|---|---|---|
| P0-1 | Every conversation, including base64 screenshots, images, PDFs, undo snapshots and debug request copies, lives in **one IndexedDB value** that is structured-cloned on every save (`store.ts:72`, `App.tsx:124-128`) and fully loaded before first render (`App.tsx:108-122`) | Cold start and save time grow with *all history ever*. Multi-second jank once computer use has run for a while | Per-conversation/per-message records + content-addressed blob store + dirty-tracking write queue (§2) | M |
| P0-2 | Each assistant message stores `debug.request`, a full JSON copy of the **entire request history** (`App.tsx:427-429`, `457`, `469`) | Storage and memory grow **O(n²)** with chat length. A 50-step agent turn stores 50 copies of the history | Store a request *summary* only. Keep full requests in a capped, non-synced `debug` store (§2.6) | S |
| P0-3 | Each stream flush (every 33 ms) calls `setConvs` on the root, which re-renders **all of App**: Sidebar sort, FileTree, ParamsPanel, QuickControls, Composer, every MessageView that has tool calls (`toolResults` Map identity changes, `App.tsx:1073-1077`, `1255`) | Frame drops during streaming that grow with chat length and sidebar size | A separate stream store via `useSyncExternalStore`, rAF flush, sliced state (§3) | M |
| P0-4 | The streaming message's Markdown is re-parsed **from scratch** on every flush, with KaTeX and `rehype-highlight {detect:true}` (auto-detect runs all 37 grammars on every unlabeled block) (`Markdown.tsx:62-74`) | O(n²) CPU per answer. Long code answers stutter | Block-memoized incremental markdown. No highlight/KaTeX on the live tail. No auto-detect (§4) | M |
| P0-5 | Tauri **sync commands run on the main thread** in v2: `list_dir_entries`, `project_instructions`, `resolve_path`, `kill_command` (waits on `taskkill`), `restore_backup` (recursive copy), `undo_write`, `undo_move`, `command_output`, `list_processes`, `env_info` | The whole window freezes during directory walks on big or OneDrive folders, during Stop (`taskkill /T`), and during undo of large deletes | `async` + `spawn_blocking` (§7) | S |
| P1-1 | No list virtualization. Opening a 1000-message chat mounts 1000 MessageViews and parses 1000 markdown docs. `.msg` fade animation runs on every one (`styles.css:265`) | Chat switch takes seconds. Large DOM makes scroll and layout slow | Windowed rendering (in-house, ~150 lines, or `virtua`) + parsed-markdown cache + `content-visibility` (§5) | M |
| P1-2 | Single 963 KB chunk. katex/highlight/settings/MCP/params/picker are all eager. KaTeX CSS is imported in `main.tsx:4` | Parse/compile cost on every cold start | Lazy routes + lazy katex + per-language highlight chunks (§6) | S-M |
| P1-3 | Screenshots are PNG base64 (`computer.rs:89-100`, `524`), kept forever in history (`pruneScreenshots` only trims the request, `computer.ts:226`) | Roughly 0.5-1.5 MB per action, stored indefinitely and sent through IPC as text | JPEG/WebP encode, binary IPC, blob store, thumbnails for old shots (§2.4, §7.3) | S-M |
| P1-4 | Async commands do blocking FS work directly on the Tauri tokio workers (`find_files`, `search_text`, `list_directory`, `write_file`, `edit_file`, `delete_path`, `view_image`, `list_files_json`, PDF parse in `fetch_url`) | Starves MCP and process-output pumps and other IPC | `spawn_blocking`. Parallel walker for search (§7) | S |
| P1-5 | `@mention` autocomplete runs a **full tree walk of up to 50k entries per keystroke** with no debounce (`Composer.tsx:68-80` → `tools.rs:252-292`) | Background CPU burn and laggy suggestions in big repos | Cached per-root file index in Rust, plus a 60 ms debounce (§7.2) | S |
| P2 | Model catalog fetched and parsed on every launch (`App.tsx:153-169`). Picker renders ~500 rows unvirtualized. Sidebar search scans every message of every chat per keystroke (`Sidebar.tsx:49-51`). Composer auto-grow forces layout per keystroke (`Composer.tsx:128-133`). `opt-level = "s"` slows the hot Rust loops | Smaller, cumulative | §8 | S each |

Recommended order: **P0-2 → P0-5 → P0-3 → P0-4 → P0-1 (with migration) → P1-2 → P1-1 → P1-3/4/5 → P2**. P0-2 and P0-5 are a few hours each and remove the worst cliffs. P0-1 is the largest change and should land with the App.tsx decomposition that the UI redesign needs anyway.

---

## 1. Findings in detail (file:line)

### 1.1 Persistence
- `src/store.ts:56-74`. `loadConversations()` does `get("routerchat.conversations.v1")`, one value holding every conversation. `saveConversations(c)` does `set(CONVS_KEY, c)`. IndexedDB structured-clones the **entire array synchronously on the main thread** inside `put()`, then writes it all.
- `src/App.tsx:124-128`. The save effect runs on every `convs` change, debounced 400 ms. During streaming, `convs` changes every 33 ms, so the debounce keeps resetting. The save happens once after the stream ends (good for CPU, bad for durability: a crash mid-answer loses the whole answer). In agent loops it fires between every tool step. Each fire clones everything.
- `src/App.tsx:108-122`. Startup waits for the full load before `setLoaded(true)`. With hundreds of MB this means a blank or welcome screen for seconds, then the full array sits in the JS heap for the life of the app.
- Data that bloats the single value:
  - Image, PDF and audio attachments as `data:` URLs (`utils.ts:82-84`, `types.ts:10`).
  - Generated images (`types.ts:52`), MCP images (`mcp.ts:111`), fetched images (`procs.rs:284-288`), `view_image` (`tools.rs:506-510`), screenshots (`computer.rs:524`). All are base64 strings in `toolImages`.
  - **`toolMeta.previous` / `toolMeta.after`**: full file contents before and after every write/edit, up to 5 MB each (`tools.rs:706-716`, `734`, `781`). Stored forever for undo.
  - **`debug.request`**: deep copy of the whole request body, meaning the *entire history so far*, on every assistant message (`App.tsx:427-429`). Images are redacted but all text is copied. This is quadratic.
  - `debug.response` for non-streaming calls is the whole raw JSON (`api.ts:248`), so generated images in it are stored twice.
- `src/App.tsx:1015-1017`. `exportAll` runs `JSON.stringify(..., null, 2)` of everything on the main thread.

### 1.2 Render path during streaming
- `src/App.tsx:446` flushes on a 33 ms `setTimeout`, not rAF, so it can run twice per frame or while minimized. `423`: `patchMessage` → `setConvs` maps over **all conversations** and all messages of the active one (`App.tsx:197-199`), so each flush is O(messages).
- Every flush re-renders the App root, which re-renders these:
  - `Sidebar` (not memoized). It filters and sorts all conversations each render (`Sidebar.tsx:48-59`) and renders every row with a `ModelAvatar`.
  - `FileTree`, passed as a fresh element each render (`App.tsx:1102`). It re-renders the whole expanded tree.
  - `ParamsPanel` (503 lines, open by default, `App.tsx:83`), with a fresh `catalog` object each render (`App.tsx:1060-1067`) and fresh inline callbacks.
  - `Composer` (not memoized) and `QuickControls`, built inline as `toolbar` with a fresh `mcp.servers` array (`App.tsx:1319`).
  - **MessageView memo is broken for every message with tool calls**: `toolResults` is a new `Map` whenever `active.messages` changes (`App.tsx:1073-1077`) and is passed to each such message (`App.tsx:1255`). In agent chats that is most messages.
  - `totalCost`, `totalTokens`, `lastPrompt`, `toolResults` and `visibleMessages` all recompute O(n) per flush (`App.tsx:996-1003`, `1073-1078`).
- `src/App.tsx:984-988`. Autoscroll sets `scrollTop = scrollHeight` in an effect on every flush. That forces a synchronous layout of the message list each time.
- `src/components/ToolCard.tsx:98`. While a tool call's arguments stream in, each flush runs `JSON.parse` on the growing partial JSON (it fails each time). This is O(n²) for large `write_file` payloads.
- `src/components/ToolCard.tsx:105-115`. `lineDiff` (LCS up to 250k cells, `agent.ts:440-480`) runs on mount for every edit card, even collapsed ones. Opening an agent chat with 100 edits runs 100 diffs.

### 1.3 Markdown
- `src/components/Markdown.tsx:65-70`: `remark-gfm`, `remark-math`, `rehype-katex`, `rehype-highlight {detect:true}`, and `normalizeMath` (3 regex passes over the whole text, `utils.ts:132-143`) run **on the whole message on every content change**. For a 20 KB streamed answer at 30 flushes/s over 20 s, that is about 600 full parses, each with KaTeX layout and hljs auto-detection of every unlabeled block.
- `Markdown.tsx:66-67`. Plugin arrays are re-created each render. That only matters when re-rendered, but it blocks any processor reuse.

### 1.4 Lists and DOM
- `App.tsx:1248-1270` renders every visible message. There is no windowing.
- `styles.css:265`: `.msg { animation: fadeUp .25s }` animates every message on every chat switch.
- `ModelPicker.tsx:163` renders all ~500 models. `Sidebar` renders every chat.

### 1.5 Input latency
- `Composer` keeps its text state locally, which is good: typing does not re-render App. But:
  - `Composer.tsx:128-133`: `height = auto` followed by reading `scrollHeight` forces two synchronous layouts per keystroke. When the composer height changes, the flex sibling `.messages` relayouts, which is expensive with a large DOM.
  - `Composer.tsx:68-80`: an `@` query fires an IPC tree walk per keystroke.
  - While a stream is running, App re-renders Composer every 33 ms (not memoized, `onSend` identity changes with `activeId`). Keystrokes compete with those renders.

### 1.6 Startup
- `main.tsx:4` imports KaTeX CSS eagerly, with 60+ `@font-face` rules. Everything is in one chunk.
- `App.tsx:153-169` fetches `/models` (around 1-2 MB JSON) and `/providers` on every launch with no cache. The picker and the topbar model metadata stay empty until both return.
- No window background colour is configured, so a dark-theme user sees a white flash before the first paint (`tauri.conf.json` windows block).

### 1.7 Rust
- **Tauri v2 runs non-`async` commands on the main thread.** While one runs, the webview's event loop (input, paint, IPC) is blocked:
  - `tools.rs:225` `list_dir_entries`: an `ignore` walker with `parents(true)` reads `.gitignore` files up the tree, then `read_dir` + `metadata` per entry. This is slow on OneDrive folders, which is where this repo lives.
  - `tools.rs:893` `project_instructions` (6 file reads), `tools.rs:182` `resolve_path` (canonicalize; called once per path arg per tool call by `touchesOutside`, `agent.ts:294-304`), `tools.rs:202` `env_info`.
  - `tools.rs:863` `undo_write`, `tools.rs:878` `restore_backup` (**recursive copy of a deleted tree**), `tools.rs:887` `undo_move`.
  - `procs.rs:228` `kill_command` → `kill_tree` → `taskkill /T /F ... .status()` **waits for taskkill** (100-500 ms+) while holding the registry mutex. `App.tsx:643` calls it for every running command when the user presses Stop or Esc, so the UI freezes at exactly the moment the user wants it to respond.
  - `procs.rs:204` `command_output`, `procs.rs:251` `list_processes`. These are cheap but should not be on the main thread either.
- Blocking work inside `async fn` commands, run on Tauri's tokio workers with no `spawn_blocking`:
  - `find_files` (`tools.rs:587`), `search_text` (`616`, single-threaded walk that reads every file up to 4 MB), `list_directory` (`295`), `list_files_json` (`253`).
  - `view_image` (`496`), `file_info` (`516`), `write_file` (`719`), `edit_file` (`747`).
  - `delete_path` (`807`, recursive backup copy), `move_path`, `make_directory`.
  - The `fetch_url` PDF branch (`procs.rs:292-297`, CPU-heavy `pdf-extract`).
  - Only `read_file` (`tools.rs:468`) and the computer commands (`computer.rs:557,578,755`) use `spawn_blocking` today.
- `computer.rs:89-100`, `524`: the screenshot is encoded as RGB PNG (slow deflate at `opt-level="s"`, large output), base64'd and returned inside JSON. Text IPC of about 1-2 MB per action.
- `Cargo.toml [profile.release] opt-level = "s"`: size-optimised code for the hot loops (downscale, PNG/deflate, regex search, pdf-extract, `ignore`).

---

## 2. Storage redesign (P0-1, P0-2, P1-3)

### 2.1 Goals
1. Startup reads **only the conversation index** (KB, not MB) and then the **tail of the active chat**.
2. A change writes **only what changed**: one message row, one meta row. Never the world.
3. Binary data (images, PDFs, audio, screenshots, undo snapshots) lives **once**, content-addressed, as `Blob`s, outside message rows.
4. Message rows can be queried by conversation in order, with cursors, so virtualization can page older messages in.
5. Put it behind a repository interface (`ChatRepo`) so a future Rust/SQLite backend can replace it. That backend matters for remote control (§9).

### 2.2 Schema: IndexedDB database `routerchat`, version 1 of the new DB

The legacy data lives in idb-keyval's default DB `keyval-store` / store `keyval`, key `routerchat.conversations.v1`. Using a **new DB name** keeps the old data intact as a natural backup and avoids `onupgradeneeded` interplay with idb-keyval.

```ts
// object stores
"meta"      keyPath: "key"        // { key: "schema", version: 2, migratedFromV1At?: number, legacyDeleteAfter?: number }
"convs"     keyPath: "id"         // ConversationMeta
            index "updatedAt"  -> updatedAt
"messages"  keyPath: "id"         // StoredMessage
            index "byConv"     -> ["convId", "seq"]       (unique: false)
"blobs"     keyPath: "hash"       // BlobRecord
"debug"     keyPath: "msgId"      // DebugRecord (capped, prunable)
            index "createdAt"  -> createdAt
"kv"        keyPath: "key"        // catalog caches: models, providers, endpoints (with fetchedAt/etag)
```

```ts
interface ConversationMeta {          // ~0.5–2 KB each; all loaded at startup
  id: string; title: string; model: string; systemPrompt: string; params: ParamState;
  createdAt: number; updatedAt: number; pinned?: boolean;
  workspace?: string; agentMode?: AgentMode; alwaysAllow?: string[]; todos?: Todo[];
  mcpOff?: boolean; computerUse?: boolean;
  kind?: "chat" | "workspace";        // the chat-mode / workspace-mode split asked for
  // denormalised so the sidebar/topbar never need messages:
  messageCount: number; nextSeq: number;
  preview: string;                    // first ~140 chars of the last user/assistant text
  totalCost: number; totalTokens: number; lastContextTokens: number;
  archived?: boolean; folderId?: string;
}

interface StoredMessage extends Omit<ChatMessage, "debug"> {
  convId: string;
  seq: number;                        // integer, strictly increasing per conversation
  hasDebug?: boolean;                 // debug record exists in "debug"
  // every binary field holds a BlobRef string instead of a data: URL:
  //   attachments[].dataUrl, images[], toolImages[]  ->  "rcblob:<sha256>"
  // toolMeta.previous / toolMeta.after (file snapshots)  ->  toolMeta.previousRef / afterRef
  // plus toolMeta.hunks: DiffLine[] (≤ 600 lines) computed once at tool completion
}

interface BlobRecord { hash: string; mime: string; size: number; data: Blob;
  width?: number; height?: number; thumbHash?: string; createdAt: number; }

interface DebugRecord { msgId: string; convId: string; createdAt: number;
  request: unknown; response?: unknown; }   // capped: newest 200 records or 25 MB
```

**Why per-message rows instead of per-conversation records.** Agent turns append dozens of messages, and the streaming message is patched many times. With per-conversation records, every append re-clones the whole conversation, which can be tens of MB with tool output. With per-message rows each write is O(message). Ordered reads use `index("byConv").openCursor(IDBKeyRange.bound([id, 0], [id, Infinity]), "prev")` to fetch the **last N** without reading the rest.

**`seq` rules.** Messages are only appended, truncated (regenerate/edit-resend), replaced wholesale (compact/clear), or patched in place. A plain integer `seq` from `meta.nextSeq` is enough, and there is no need for fractional ordering. Branching copies rows with new ids and `seq` 0..k into the new conversation.

### 2.3 Binary refs (`rcblob:`)
- Keep `string` as the type of `images[]`, `toolImages[]` and `Attachment.dataUrl`, so most UI code changes little. The *value* becomes `rcblob:<sha256-hex>`. `https:` URLs pass through unchanged.
- Ingest: `dataUrl → Blob` (`await (await fetch(dataUrl)).blob()`, native and fast) → `crypto.subtle.digest("SHA-256", await blob.arrayBuffer())` → `put` into `blobs` if absent. Dedup is free: the same screenshot or the same attached PDF is stored once.
- Display: `useBlobUrl(ref)` resolves to `URL.createObjectURL(blob)` through an **LRU of ~200 object URLs**, revoking on eviction. `<img src>` then never holds MB-sized strings in the React tree.
- Request build: `toApiMessages` becomes async (`resolveForApi(ref)` → data URL). It keeps a small LRU (~12) of base64 strings for refs used in the current agent loop, so a 50-step computer-use turn doesn't re-encode the last 3 screenshots 50 times. `pruneScreenshots` already limits what is sent.
- Thumbnails: on ingest of images over 300 KB, generate a 320 px JPEG thumb with `createImageBitmap` + `OffscreenCanvas.convertToBlob({type:"image/jpeg", quality:.8})` and store it as a second blob (`thumbHash`). Cards and history use the thumb. The lightbox loads the full image.
- **Screenshot retention policy** (a new setting, default "keep last 20 full-resolution per chat"): older computer screenshots are replaced in the message row by their thumb ref. The full blob is GC'd. This brings storage for long computer-use sessions to roughly constant size.
- **Undo snapshots**: `toolMeta.previous` / `after` move to blobs. Text is gzip'd via `CompressionStream("gzip")`, which WebView2 supports. The row keeps `previousRef`, `afterRef`, `path`, `created`, and `hunks` (the precomputed ≤600-line diff for display). `onUndo` loads `previousRef` lazily. A 5 MB file edit then costs about 0.5 MB once and stays out of the JS heap.
- **GC**: mark-and-sweep in `requestIdleCallback` at most once per launch, 30 s after start. Cursor over `messages`, collect refs into a Set, then delete unreferenced `blobs` older than 1 h (the grace period covers in-flight ingests). No refcounts, so there is nothing to corrupt.

### 2.4 Write path: `PersistQueue`
```ts
class PersistQueue {
  private metas = new Map<string, ConversationMeta>();
  private msgs = new Map<string, StoredMessage>();
  private deletedMsgs = new Set<string>(); private deletedConvs = new Set<string>();
  private truncations: { convId: string; fromSeq: number }[] = [];
  private scheduled = false;
  markMeta(m: ConversationMeta) { this.metas.set(m.id, m); this.schedule(); }
  markMsg(m: StoredMessage)     { this.msgs.set(m.id, m); this.schedule(); }
  // ...
  private schedule(urgent = false) {
    if (urgent) return void this.flush();
    if (this.scheduled) return; this.scheduled = true;
    requestIdleCallback(() => this.flush(), { timeout: 1000 });
  }
  async flush() { /* ONE readwrite tx over convs+messages(+blobs); apply deletes, truncations (range delete on byConv), puts */ }
}
```
- **Streaming**: the live message is written at most every **2 s** while pending, which gives crash durability for a few KB of work. It is written immediately on completion, error or stop. Tool results are written when they finish.
- **Urgent flush** on `getCurrentWindow().onCloseRequested` (await the flush, then close), on `visibilitychange → hidden`, and before migration or export.
- Each transaction touches only dirty rows. A typical flush is one message plus one meta, well under 1 ms of main-thread time.
- On load, still normalise `pending` → interrupted (current `store.ts:61-68` logic), but per message as rows are read.

### 2.5 Read path
1. `openDB()`. Run the migration if needed (§2.7).
2. `convs.getAll()` → sidebar metas (1000 chats is about 1 MB, ~10-20 ms). Render the shell now.
3. Active chat: last **60** messages via a reverse cursor on `byConv`. Render.
4. Older messages load in pages of 100 when the virtual list nears the top (§5), or all at once in idle time if `messageCount < 300`.
5. Inactive chats' messages are **never** loaded until opened. Keep an LRU of the last 5 opened chats in memory.

### 2.6 Debug data (P0-2, ship first, independent of the rest)
- Immediate fix with no schema change: in `generateOnce` (`App.tsx:427-429`, `457`, `469`) store only
  `debug: { request: { model, params: body minus messages/tools, messageCount, toolNames, approxBytes }, response }`.
  Keep the **full** redacted request of the last 20 generations in an in-memory ring buffer (`Map<msgId, unknown>`) so "Raw request / response" still works for recent messages. Older ones show the summary.
- After the storage migration, full requests go to the `debug` store (capped at 200 records or 25 MB, pruned oldest-first at idle).
- For non-streaming responses (`api.ts:248`), strip `choices[].message.images` from the stored raw response.

### 2.7 Migration from v1 (`routerchat.conversations.v1`)
Runs once, before the shell renders chats, with a small "Upgrading your chats… 42%" progress view if it takes over 300 ms.

```
1. open new DB "routerchat" (v1 schema above).
2. meta.get("schema"):
     version === 2 && !migrating  -> done.
3. legacy = await idbKeyval.get("routerchat.conversations.v1")   // default store
     undefined -> write schema {version:2}; done (fresh install).
4. meta.put({key:"schema", version:1, migrating:true})
5. for each batch of 10 conversations (sorted newest first, so recent chats appear first):
     for each conv c:
        for each message m (index i):
           - normalise pending/running as loadConversations() does today
           - ingest every data: URL in attachments[].dataUrl, images[], toolImages[] -> rcblob refs
           - toolMeta.previous/after -> gzip blobs + precomputed hunks
           - debug: keep full request only for the newest 20 assistant messages overall -> "debug" store;
                    the rest -> summary only
           - row = {...m, convId:c.id, seq:i}
        meta row = derive(c)   // messageCount, preview, totals, nextSeq
     one readwrite tx per batch (convs + messages + blobs + debug); then `await scheduler.yield?.() ?? setTimeout 0`
6. meta.put({key:"schema", version:2, migratedFromV1At: now, legacyDeleteAfter: now + 14 days})
7. Leave the legacy key untouched. On a later launch after legacyDeleteAfter, and only if
   convs.count() >= legacy conversation count, del("routerchat.conversations.v1").
```
- **Idempotent**: all puts are keyed (message id, conv id, blob hash), so an interrupted migration (app closed mid-way, `migrating:true`) simply reruns from step 5.
- **Memory**: the legacy value has to be read in one `get`, since idb-keyval has no partial reads. The migration processes it batch by batch and drops references (`legacy[i] = null`) as it goes, so the GC can reclaim the heap.
- **Import/export**: `importFile` (`App.tsx:1019-1034`) goes through the same ingest function, so imported JSON with data URLs is normalised. Export streams one conversation at a time and inlines blobs back to data URLs (keeping the v1 JSON format for portability) into a `Blob` built from parts, not one giant string.
- **Origin caveat**: on Windows the app origin is `http://tauri.localhost`. Do not change `useHttpsScheme` or the bundle `identifier`, or IndexedDB is silently orphaned. Add a test that the origin is stable across builds.

### 2.8 Search without loading everything
- Sidebar search matches **titles and previews from the metas** instantly, with `useDeferredValue` on the query.
- "Search message contents" is a second pass. A Web Worker opens the same IndexedDB (workers have IDB), runs a cursor over `messages`, and streams matching `{convId, msgId, snippet}` back. It can be cancelled on the next keystroke. 100 MB of text scans in about 1 s off the main thread, and the UI stays at 60 fps.
- Later, if the Rust/SQLite backend lands (§9), FTS5 replaces this.

---

## 3. State and streaming architecture (P0-3)

### 3.1 Slice the state
Today a single `convs` array in App drives everything. Replace it with small external stores, either a hand-rolled ~40-line `createStore` on `useSyncExternalStore` or `zustand` (~1 KB gzip, pin exact version):

| Store | Contents | Subscribers |
|---|---|---|
| `metaStore` | `Map<convId, ConversationMeta>` + sorted id list | Sidebar (memoized rows by id), topbar |
| `convStore` | `Map<convId, {messages: StoredMessage[], loadedFrom: seq}>` for open chats | MessageList of the active chat |
| `streamStore` | `Map<msgId, LiveMessage>` (mutable buffers + version counter) | only the one streaming MessageView |
| `uiStore` | dialogs, toasts, approvals, panels | dialogs only |
| `settingsStore` | settings with selector hooks (`useSetting("fontSize")`) | fine-grained |
| `catalogStore` | models, providers, endpoints | picker, topbar, params panel |

Each component subscribes with a selector, so a stream frame wakes **one** component.

### 3.2 Streaming loop
```ts
// in the agent/runtime layer (no React):
const live = streamStore.begin(msgId);           // {content: string[], reasoning: string[], toolCalls, version}
onDelta(d) { live.push(d); streamStore.requestFrame(msgId); }   // O(1)
requestFrame -> if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; bump version; notify(msgId) }) }
on done   -> convStore.replaceMessage(convId, finalMsg); streamStore.end(msgId); persist.markMsg(final, urgent)
every 2 s -> persist.markMsg(snapshot)            // durability only
```
- **rAF, not a 33 ms timeout**. At most one render per frame, and none while minimized. That matters during computer use, when the window is hidden and Chromium pauses rAF.
- **Adaptive back-off**: measure each live render (`performance.now()` around commit, via `useLayoutEffect`). If over 8 ms, render every 2nd frame. If over 16 ms, every 4th.
- `convStore` changes only at message start and end, so `toolResults`, `visibleMessages` and the totals are computed **once per message**, not once per token. Store `toolResults` per call id (`Map` kept stable, with entries replaced individually) and pass each MessageView **only its own results** (`results={pickResults(m)}` memoized by ids). Do not pass the whole map, because that breaks memo for all tool messages.
- Conversation totals (`cost`, `tokens`, `lastContextTokens`) live in `ConversationMeta` and update on message completion.
- Autoscroll: a `ResizeObserver` on the list's inner element plus a "stuck to bottom" flag. Adjust `scrollTop` inside the same rAF, after the commit, and never in an effect per flush. Better still, put the list in `column-reverse` mode (§5.3), where staying at the bottom is the browser's default.
- Tool-call argument streaming: do not `JSON.parse` partial arguments per frame. Show `name` + "writing 12.4 KB…" while streaming. Parse once when the call is complete (`finish_reason` or stream end). For `write_file`, optionally preview the `content` field with a cheap partial-JSON-string extractor that only appends new decoded characters.

### 3.3 Memoization hygiene
- `Sidebar`, `FileTree`, `ParamsPanel`, `QuickControls`, `Composer`: wrap in `memo` with stable callbacks (`useEvent`-style ref callbacks), and pass ids, not objects. Build `catalog` with `useMemo`.
- `FileTree` gets `root` and `refreshKey` props only (no element prop from App), and is rendered inside Sidebar.
- Use `startTransition` for sidebar re-sorting, search filtering, and opening big chats.

---

## 4. Markdown rendering strategy (P0-4)

### 4.1 Block-memoized incremental rendering
1. **Incremental block splitter** (about 80 lines, no dependency). It keeps `stableEnd`, the offset where the last *closed* top-level block ends. A block closes at a blank line outside fenced code, outside `$$` math and outside list/table continuation, or at a fence close. Each frame it scans only from `stableEnd` to the end: O(delta).
2. Render:
   ```tsx
   <div className="md">
     {stableBlocks.map(b => <MdBlock key={b.start} text={b.text} />)}  {/* memo by text */}
     <LiveTail text={tail} />                                          {/* re-renders per frame */}
   </div>
   ```
   Per-frame work becomes O(size of last block), not O(message).
3. `LiveTail` rules:
   - Inside an unclosed code fence, render `<pre><code>` of raw text. No parse at all.
   - Otherwise run `react-markdown` with `remark-gfm` only: **no KaTeX, no highlight**. Math shows as raw `$…$` until the block closes, which also avoids KaTeX error flicker on half-written formulas.
4. `MdBlock` (closed blocks) runs the full pipeline once. Fenced code is highlighted once, and math is typeset once, when KaTeX is loaded (§6).
5. Cross-block constructs (reference-style links, footnotes `[^1]`) are rare. If the final text contains `^\[[^\]]+\]:` definitions, re-render the whole message once as a single document in `requestIdleCallback` after the stream ends.
6. **Parsed-element cache**: module-level `LRU<string /* msgId:contentLength:hash */, ReactElement>` of about 300 entries. React elements are immutable and safe to reuse, so remounting a message when the virtual list scrolls it back into view costs no parse.

### 4.2 Highlighting
- `rehype-highlight {detect:true}` → **`detect:false`**. Unlabeled blocks render as plain text, which is what ChatGPT and Claude do. If wanted, auto-detect *once* at block close, only for blocks under 4 KB, with `subset` limited to the ~12 most common languages.
- Skip highlighting for blocks over 50 KB or 2000 lines, and show a "Highlight" button instead.
- Optionally move highlighting into a small Web Worker: lowlight → hast → `hast-util-to-html` string → `dangerouslySetInnerHTML`. This is only worth it if profiling still shows long tasks after the steps above.

### 4.3 Math
- `normalizeMath` (`utils.ts:132`) runs per block, not per message.
- Load KaTeX lazily (§6). Until it loads, math nodes render as `code.math-inline` / `code.math-display` (what `remark-math` emits), styled monospace, then swap in.

---

## 5. Message list virtualization (P1-1)

### 5.1 Cheap first step (no JS)
```css
.msg { content-visibility: auto; contain-intrinsic-size: auto 320px; }
```
WebView2 (evergreen Chromium) skips layout and paint of offscreen messages. With `auto` it also remembers each message's last measured size. Remove `.msg { animation: fadeUp }` for all but newly appended messages (add a `.msg.enter` class only for messages created after mount).
This alone fixes scroll and layout cost. It does **not** fix mount cost: React still creates 1000 subtrees and parses 1000 markdown docs. Hence 5.2.

### 5.2 Windowed rendering
Pick one:

**Option A: in-house `ChatVirtualList` (~150 lines, zero dependencies). Recommended, since chat lists have simple constraints.**
- Inputs: `items: {id}[]`, `renderItem`, `estimate(item)` (from content length: `80 + chars/90*22 px`, images +220, tool cards +56 each).
- `heights: Map<id, number>`, filled by a single shared `ResizeObserver` over the mounted rows (`data-id` attribute).
- Offsets: a `Float64Array` prefix-sum, rebuilt lazily when a height changes. 1000 items rebuild in microseconds, so no Fenwick tree is needed.
- Visible range: binary search on the prefix sums for `[scrollTop - 1.5·viewport, scrollTop + 2.5·viewport]`. Render a top spacer `div` (height = offset[first]), the rows, and a bottom spacer.
- **Anchoring**: when rows *above* the viewport change height (late image load, async highlight, page of older messages prepended), add the delta to `scrollTop` in the same `useLayoutEffect`. Set `overflow-anchor: none` so this doesn't fight Chromium's built-in anchoring.
- **Stick-to-bottom**: if the user was within 80 px of the bottom before a commit, set `scrollTop = scrollHeight` after it.
- **Paging**: when `first` is within 20 rows of the loaded start and `convStore.loadedFrom > 0`, load the previous 100 messages from IDB and prepend them. The anchoring above keeps the viewport still.
- Jump-to-message (search results, a future outline) works by scrolling to `offset[i]`, then correcting once the row has been measured.

**Option B: [`virtua`](https://github.com/inokawa/virtua)** (~3-6 KB gzip, MIT, no dependencies). Its `VList` supports `reverse` (bottom-anchored chat) and `shift` (prepend without jump) and measures dynamic heights. Pin the exact version. If chosen, use it for the Model picker and Sidebar too.

Either way, the streaming message is always the last row and always mounted. Rows hold only ids, and each row subscribes to its own message.

### 5.3 Other lists
- **Sidebar**: rows are fixed height (~44 px), so use trivial fixed-height windowing when there are more than 150 chats. Group headers count as rows.
- **Model picker**: fixed-height rows. Window it, or at least give rows `content-visibility:auto`. Filtering runs on a precomputed lowercase haystack per model, built once per catalog load.
- **FileTree**: flatten the expanded tree into rows, then use fixed-height windowing.
- **Diff view**: already capped at 600 lines (`ToolCard.tsx:198`). Compute hunks once at tool completion (§2.3), not on every mount.

---

## 6. Code-splitting and load plan (P1-2)

### 6.1 Target chunk graph
| Chunk | Loaded | Contents |
|---|---|---|
| `entry` (≤ 350 KB min / ≤ 110 KB gzip) | startup | react, react-dom, stores, shell (Sidebar, topbar, Composer, MessageList, MessageView), react-markdown + remark-gfm + remark-math (parse only), tauri `core` invoke |
| `settings` | Ctrl+, / first open | SettingsDialog, McpSettings |
| `params` | first open of the params panel | ParamsPanel, Combo, params schema UI (`params.ts` data stays in entry if `buildBody` needs it) |
| `picker` | Ctrl+K | ModelPicker |
| `agent-ui` | first workspace chat | FileTree, ToolCard diff view, WorkspaceMenu |
| `katex` | first message containing math | katex, rehype-katex, `katex.min.css` (Vite splits the CSS with the dynamic import) |
| `hl-core` | first fenced block with a language | lowlight core (no grammars) |
| `hl-<lang>` | per language on demand | one chunk per highlight.js grammar via `import.meta.glob` |
| `json-view`, `lightbox`, `export` | on use | small |

Also: change the ParamsPanel default to closed on first launch (UX-neutral, since QuickControls cover the common params), or load it after first paint (`requestIdleCallback(() => import("./ParamsPanel"))`).

### 6.2 Lazy highlight with every language available
```ts
// hl.ts
import { createLowlight } from "lowlight";
const lowlight = createLowlight();                 // empty: no grammars in entry
const loaders = import.meta.glob("/node_modules/highlight.js/es/languages/*.js"); // one chunk each
const ALIAS: Record<string, string> = { ts: "typescript", tsx: "typescript", js: "javascript", py: "python",
  sh: "bash", ps1: "powershell", rs: "rust", yml: "yaml", md: "markdown", "c++": "cpp", cs: "csharp", html: "xml" };
export async function ensureLanguage(lang: string) {
  const name = ALIAS[lang] ?? lang;
  if (lowlight.registered(name)) return name;
  const load = loaders[`/node_modules/highlight.js/es/languages/${name}.js`];
  if (!load) return null;
  lowlight.register(name, ((await load()) as any).default);
  return name;
}
```
- Preload ~10 common grammars (ts/js, python, bash, powershell, json, rust, html/xml, css, sql, yaml) at idle after first paint. Each is 2-15 KB.
- `MdBlock` for a fenced block: when the language is not yet registered, render plain text, `await ensureLanguage`, then re-render that block only.
- Use `hast-util-to-jsx-runtime` (already a dependency of react-markdown) or a custom `code` component that calls `lowlight.highlight` directly. That drops `rehype-highlight` and `hast-util-to-text` from the entry chunk.

### 6.3 Lazy KaTeX
```ts
let katexPlugin: any = null; const katexReady = import("rehype-katex")…  // only triggered when /\$|\\\(|\\\[/.test(text)
```
Move `import "katex/dist/katex.min.css"` out of `main.tsx:4` into that dynamic module. Emit only `woff2` fonts. A tiny Vite plugin or PostCSS step can rewrite KaTeX's `@font-face` `src` lists to keep only woff2, saving about 700 KB on disk and in the installer.

### 6.4 Vite config
```ts
build: {
  target: "chrome120",            // WebView2 is evergreen Chromium: less down-levelling, smaller output
  cssCodeSplit: true,
  modulePreload: { polyfill: false },
  // remove chunkSizeWarningLimit: 4000 so regressions show up
  rollupOptions: { output: { manualChunks: { react: ["react", "react-dom", "react/jsx-runtime"] } } },
}
```
Add a CI budget check, for example a small node script reading `dist/.vite/manifest.json` (`build.manifest: true`) that fails if `entry` exceeds 350 KB min.

### 6.5 Startup sequence (target ≤ 800 ms launch → interactive)
1. Rust: set the window `backgroundColor` to the dark theme colour in `tauri.conf.json`, which removes the white flash. Show the window as soon as it is created (the default).
2. HTML: inline a 1 KB critical CSS skeleton (sidebar and composer frame) in `index.html`.
3. JS entry runs `settings` (localStorage, sync, small), applies the theme, and opens IDB **in parallel** with `import()` of nothing else.
4. Render the shell with sidebar metas (`convs.getAll`). Focus the composer, so the user can type at this point.
5. Load the active chat's tail (60 messages) and render it.
6. Catalog: render from the `kv` cache (`models`, `providers`) immediately, revalidate in the background (stale-while-revalidate, at most once per 6 h unless the user presses Reload), and parse the large JSON with `startTransition`.
7. Idle: preload common hl grammars, MCP connections (already async), GC, and the legacy-key cleanup.

---

## 7. Rust command handlers (P0-5, P1-3/4/5)

### 7.1 Main-thread and worker hygiene
Rule: **no command does filesystem, process or CPU-heavy work on the main thread or a tokio worker.**

```rust
// main-thread sync commands -> async + blocking pool
#[tauri::command]
pub async fn list_dir_entries(root: String, path: String) -> Result<Vec<DirEntryInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || list_dir_entries_sync(&root, &path))
        .await.map_err(|e| e.to_string())?
}
```
Apply this to: `list_dir_entries`, `project_instructions`, `resolve_path`, `undo_write`, `restore_backup`, `undo_move`, `kill_command`, `command_output`, `list_processes`, `env_info` (or cache `env_info` in a `OnceLock`), and to the async-but-blocking `list_directory`, `list_files_json`, `view_image`, `file_info`, `find_files`, `search_text`, `write_file`, `edit_file`, `delete_path`, `move_path`, `make_directory`, and the PDF branch of `fetch_url`.
A small helper macro avoids boilerplate: `blocking!(expr)` → `spawn_blocking(move || expr).await.map_err(..)?`.

Specifics:
- `kill_command`: **release the registry lock before** calling `kill_tree`: copy the pid, drop the guard, then kill. Run `taskkill` without waiting (`spawn()`), or wait inside `spawn_blocking`. On Windows, consider `OpenProcess` + `TerminateJobObject` with a Job Object assigned at spawn. That kills the tree instantly with no `taskkill` process, and children die with the job when the app exits.
- `resolve_path` is called once per path argument per tool call from JS (`agent.ts:299`). Make it async, or fold the inside/outside check into the tool commands themselves and return `{needsApproval, outside[]}` from one `preflight_tool` command, which saves an IPC round-trip per call.
- `search_text`: use `WalkBuilder::build_parallel()` with a shared atomic hit counter and early stop. Read files over 256 KB with memory-mapped or buffered line reads rather than `fs::read` + `lines().collect()` (`tools.rs:657-661`). Optionally adopt `grep-searcher`/`grep-regex` (the ripgrep libraries; pin versions compatible with Rust 1.92).
- `list_dir_entries` builds a walker *only* to compute `ignored` flags (`tools.rs:229`). Use `ignore::gitignore::GitignoreBuilder` for that directory instead, cached per root, which avoids the walker setup and the parent `.gitignore` reads on every expand.

### 7.2 @mention file index (P1-5)
- Rust: `static INDEX: Mutex<HashMap<PathBuf, FileIndex>>` where `FileIndex { paths: Vec<Box<str>>, lower: Vec<Box<str>>, built: Instant }`. Build it in `spawn_blocking` on first use, or proactively when a workspace opens.
- Invalidate when any write tool runs (`write_file`, `edit_file`, `delete_path`, `move_path`, `make_directory`, `run_command`), plus a 30 s TTL. Optionally use `notify` (pin a version compatible with Rust 1.92) for live updates.
- `list_files_json` then scores in memory. 50k entries take about 1-3 ms.
- JS: debounce `mentionSource` by 60 ms in `Composer.tsx:68`, and drop stale responses (the existing `suggestSeq` already does this).

### 7.3 Screenshots (P1-3)
- Encode **JPEG q≈80** instead of PNG. Use the `jpeg-encoder` crate (pure Rust, fast; pin a version, its MSRV is well below 1.92) or `image` with only the `jpeg` feature. A typical desktop frame at 1280 px is about 120-250 KB as JPEG versus 0.5-1.5 MB as PNG, and encodes 3-5× faster. Keep PNG for `zoom` regions, where text crispness matters, or use JPEG q90 there.
- **Binary IPC**: return metadata as JSON, and fetch image bytes through a second command that returns `tauri::ipc::Response::new(bytes)`. JS receives an `ArrayBuffer` → `Blob` → blob store directly, with no base64 string ever on the JS heap. Alternatively write the file under `appDataDir/blobs/<sha256>.jpg` and return `{hash, path}`.
- Apply the same binary path to `view_image`, image `fetch_url`, and MCP image results where possible.

### 7.4 Build profile
```toml
[profile.release]
opt-level = 3          # or keep "s" globally and raise hot crates:
[profile.release.package.png]        { opt-level = 3 }
[profile.release.package.fdeflate]   { opt-level = 3 }
[profile.release.package.miniz_oxide]{ opt-level = 3 }
[profile.release.package.regex-automata] { opt-level = 3 }
[profile.release.package.lopdf]      { opt-level = 3 }
[profile.release.package.pdf-extract]{ opt-level = 3 }
[profile.release.package.ignore]     { opt-level = 3 }
[profile.release.package.routerchat] { opt-level = 3 }   # downscale loop
```
Measure the binary size delta. Per-package overrides usually add under 10%.

---

## 8. Smaller fixes (P2)

| Where | Fix |
|---|---|
| `Composer.tsx:128-133` | Replace JS auto-grow with CSS `field-sizing: content; max-height: 320px` (Chromium 123+, so WebView2 is fine). This removes the two forced layouts per keystroke. Also add `contain: layout` on `.composer-wrap`. |
| `Sidebar.tsx:48-59` | Memoize filter, sort and grouping on `(metas, deferredQuery)`. Search metas only (§2.8). `relativeTime` re-renders from a 60 s ticker, not on every App render. |
| `App.tsx:153-169` | Cache the catalog in IDB `kv`. Revalidate in the background. Debounce stays. |
| `ModelPicker.tsx:45-80` | Precompute a `haystack` per model once. `favorites.includes` in a sort comparator is O(n·m), so use a `Set`. |
| `MessageView.tsx:325-338` | Logprobs: render the token spans lazily. Compute `title` on hover (`onMouseEnter`), not on render, for thousands of tokens. |
| `api.ts:305-325` | SSE parsing is fine. Optionally keep a read index instead of `buf = buf.slice(nl+1)` per line, which avoids copying large buffers for big chunks. |
| `App.tsx:1015-1017` | Export from the blob-aware repo, one conversation at a time, with `Blob` parts. |
| `App.tsx:197-199` | With `convStore`, patching a message is an O(1) map update plus an immutable replace of one array slot. |
| `styles.css:265` | Animate only new messages (`.msg.enter`). |
| `main.tsx` | `React.StrictMode` double effects apply in dev only. Keep it, but profile in production builds. |
| `ToolCard.tsx:98-115` | Parse args only when not streaming. Use the stored `hunks`. Compute the diff only when the card is opened. |

---

## 9. Implications for "remote control" and multi-provider
Remote control (a phone or browser driving the desktop app) needs the conversation state and the stream to be reachable **without the webview**. Two consequences for performance design:
1. Put persistence behind `ChatRepo` now (IndexedDB implementation per §2). A **Rust SQLite implementation** (`rusqlite` with the `bundled` feature and FTS5; pin a version that supports Rust 1.92) can replace it later. The same schema maps 1:1: `convs`, `messages(conv_id, seq)`, `blobs` as files on disk under `appDataDir/blobs/`, `debug`. That also gives full-text search for free and lets a remote client page messages over WebSocket.
2. The stream fan-out in §3.2 (`streamStore` notify) should be a tiny event bus that a remote-session bridge can also subscribe to. Then the desktop UI and a remote client both receive coalesced frames, not per-token events.
Moving the OpenRouter HTTP call into Rust (reqwest SSE) is optional for performance, but it would make the agent loop survive webview reloads and serve remote clients directly. Track it with the remote-control design.

---

## 10. Measurable targets and how to measure them

Reference machine: mid-range Windows 11 laptop (4-6 cores, 16 GB), production build, WebView2 evergreen.

| Metric | Today (expected) | Target |
|---|---|---|
| Entry JS | 963 KB min / 295 KB gzip | **≤ 350 KB min / ≤ 110 KB gzip** |
| Cold start: process launch → composer focused, sidebar painted | grows with history (seconds once data is large) | **≤ 800 ms p50, ≤ 1.2 s p95**, independent of history size |
| Startup IDB read (1000 chats, 50k messages, 2 GB blobs) | full value deserialised | **≤ 40 ms** (metas + 60-message tail) |
| Chat switch to a 1000-message chat → first paint | seconds (1000 mounts + parses) | **≤ 150 ms** (≤ 300 ms if not cached) |
| Scroll a 1000-message chat (code + math + tool cards) | jank | **60 fps, ≤ 2 dropped frames/s**, mounted DOM nodes in list **≤ 3000** |
| Streaming at 100 tok/s in a 1000-message chat | O(n) per flush | **≤ 6 ms main-thread per frame**, **0 long tasks > 50 ms** |
| Typing latency (keydown → next paint) in composer | ok idle, degraded while streaming | **p95 ≤ 16 ms idle, ≤ 24 ms while streaming** |
| Persist after a message completes | whole-DB clone | **≤ 2 ms main-thread**, no single structured clone > 256 KB during streaming |
| JS heap, chat with 50 screenshots and 20 file edits | all base64 in heap (≈100 MB+) | **≤ 150 MB total**, base64 only transiently for requests |
| Storage per computer-use action | ~0.7-2 MB (PNG base64 + debug copy) | **≤ 250 KB** (JPEG), old ones ≤ 20 KB (thumb) |
| Model picker open (500 models) / filter keystroke | full render | **≤ 80 ms / ≤ 8 ms** |
| @mention suggestion latency, 50k-file repo | full walk per keystroke | **≤ 30 ms** after index build |
| Any Tauri command blocking main thread | up to seconds (dir listing, Stop, undo) | **≤ 2 ms** (never fs/process work) |

### 10.1 Instrumentation (dev-only, behind `localStorage.rcPerf = 1`)
- `perf.ts`: `performance.mark/measure` around startup phases (`boot`, `settings`, `idb-open`, `metas`, `active-tail`, `first-chat-paint`), chat switch, and each stream frame commit. Use a `PerformanceObserver` for `longtask` and `event` entries (INP-style input latency: `processingStart - startTime`, `duration`).
- A small **Perf HUD** overlay: fps, last frame commit ms, long tasks in the last 10 s, `performance.memory.usedJSHeapSize`, DOM node count of the list, and IDB last flush ms and bytes.
- Rust: `tracing` spans around each command with elapsed time, logged in debug builds. Warn if a command exceeds 50 ms.

### 10.2 Repeatable benchmarks
- **Fixture generator** (`/perf-seed 1000` slash command in dev builds, or `?seed=1000` in the dev server). It creates a chat with 1000 messages mixing prose, 3-language code blocks, inline and display math, tables, 40 tool cards with diffs, and 30 screenshots. A second fixture has 1000 chats × 20 messages for the sidebar and startup tests.
- **Automation**: launch the built app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222`, attach Playwright via `chromium.connectOverCDP("http://127.0.0.1:9222")`, then run these scenarios:
  1. cold start to `first-chat-paint` mark;
  2. switch to the 1000-message chat;
  3. scroll top→bottom with `mouse.wheel` while recording a CDP trace, and count dropped frames;
  4. stream replay: a mock SSE server (local, deterministic token schedule at 100 tok/s, set via a dev-only API base override) plays a 20 KB answer with code and math, and the run measures long tasks and frame times;
  5. type 200 characters into the composer during stream replay and record keydown→paint latency;
  6. computer-use storage: 50 synthetic screenshot tool results, then check heap and IDB size.
- Gate regressions in CI on the bundle budget (§6.4) and on scenarios 2-5 with a 20% tolerance.

---

## 11. Implementation checklist (suggested PR slicing)
1. **Debug-copy fix** (§2.6) + **Rust main-thread/worker hygiene** (§7.1) + `kill_command` lock fix. Small and very high value.
2. **Stream store + rAF flush + memo hygiene** (§3). Includes the `toolResults` per-message fix.
3. **Block-memoized Markdown**, `detect:false`, live-tail rules (§4).
4. **Lazy chunks**: settings, params, picker, katex, per-language highlight (§6). Vite target and budget.
5. **Storage v2 + migration + PersistQueue + blob refs** (§2), together with the App.tsx decomposition into stores.
6. **Virtualized message list** + `content-visibility` + paging from IDB (§5).
7. **Screenshot JPEG + binary IPC + retention**, mention index, catalog cache, opt-level overrides (§7.2-7.4, §8).
8. Perf HUD, fixtures and CDP benchmarks (§10). Ideally start these with step 1 so every later step is measured.
