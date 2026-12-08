# RouterChat feature gap analysis and v1 scope

Status: research and analysis for the next version (after v0.3.0). Written 2026-12-06.
Scope: compare RouterChat with the main AI chat and agent desktop apps as of late 2026, then recommend what v1 should include, sized for about 8 engineers working in parallel.

---

## 1. Executive summary

1. **RouterChat is unusually strong where others are weak.** It has full OpenRouter parameter and provider-routing control, live endpoint stats, per-message cost, an agent harness with diffs and undo, MCP over stdio and HTTP, and Windows computer use. No competitor in the list matches its request-level control. Keep this as the differentiator, but move it out of the main path.
2. **It is weak on the basic chat app features users now expect.** These are projects with shared instructions and knowledge, assistants and personas, a prompt library, memory, message versions (regenerate currently *destroys* the old answer), artifacts and canvas, Mermaid, real full-text search, archive and tags, a command palette, voice, notifications, a tray icon with a quick-ask hotkey, and auto-update.
3. **Coding agent apps (Codex app, Claude Code desktop, Cursor 3, Antigravity 2.0) now share the same "workspace" set of features.** That set is a session list per project, a Changes (git diff) pane, a Terminal pane, a Files pane, a Preview or Browser pane, plan mode, checkpoints and rewind, worktrees, subagents, scheduled automations, notifications and remote control from a phone. RouterChat has the agent loop but none of these panes beyond Files.
4. **The user's "chat mode vs workspace mode" request matches the industry direction.** Claude Desktop has Chat, Cowork and Code. Antigravity has an Editor, an Agent Manager and a "Knowledge Work" layout. Codex keeps its own app separate from ChatGPT. The recommended design is one app with a mode switch: **Chat** (clean, claude.ai-like) and **Workspace** (folder-centric agent manager with side panes).
5. **The architecture must change before the features can be added.** `App.tsx` is a 1,475-line monolith. All conversations are kept in one IndexedDB key, and the whole array is rewritten 400 ms after every change, including during streaming. There is no list virtualization and the CSP is set to `null`. Every new feature would make this worse. The v1 plan starts with a short "foundations" phase: a state store, per-conversation persistence with a search index, a pane framework, and a provider abstraction. The other streams build on these contracts.
6. **Remote control can be done without any server we host.** An embedded LAN server in Rust (axum plus WebSocket) serves a mobile web UI, paired by QR code and token. Tailscale (or a Cloudflare quick tunnel) is the documented way to use it off the LAN. An outbound-only Telegram bot is an alternative that needs no open ports. The desktop webview stays the source of truth and the phone is a thin client.

---

## 2. Competitor feature inventory (late 2026)

Abbreviations used in the gap table: **C** = Claude (claude.ai and Claude Desktop, including Cowork and Code tab), **G** = ChatGPT (web and desktop), **AG** = Google Antigravity (2.0), **Cu** = Cursor 3, **Cx** = OpenAI Codex app, **OW** = Open WebUI, **LC** = LibreChat, **TM** = TypingMind, **LM** = LM Studio, **Ms** = Msty Studio, **J** = Jan, **CS** = Cherry Studio.

### Claude Desktop / claude.ai
- Chat, Cowork and Code are combined in one app. Cowork capabilities became available "from any conversation" in 2026.
- **Projects** with instructions, files and project memory, plus pins and sidebar groups. **Memory** is shared across chat and Cowork and can be edited under Settings > Memory > Topics. Incognito chats.
- **Artifacts**: live artifacts, a unified searchable Artifacts view, and artifacts installable as desktop apps (beta). Previews for HTML, SVG, React, Mermaid, PDF and Markdown, and Mermaid in replies.
- **Quick Entry**: a system-wide quick input window on Windows, macOS and Linux. **Dictation** on Windows and Mac. Computer use. A built-in browser with per-site allow lists. Claude in Chrome.
- **Scheduled tasks** with run status ("Last run failed", "Needs input"), Run now, and notifications.
- Connectors (remote MCP with OAuth), plugins with a marketplace, skills, "record a skill".
- Code tab: git worktrees per session, **Terminal, Changes (diff) and Files panes**, a Browser pane, **rewind and fork**, side chats, **split view** of several sessions, PR status and checks with auto-fix, Plan / Manual / Accept edits / Bypass permission modes, SSH and WSL hosts.
- **Remote Control**: a local session driven from the phone app or claude.ai. Outbound HTTPS only, paired via URL or QR code.
- Settings: Usage page, Keyboard shortcuts page (customizable), Accessibility, Stable/Latest release channels with auto-update.

### ChatGPT (web and desktop) / Codex app
- ChatGPT: Projects, memory, Canvas, image generation, Advanced Voice, search, a quick companion window (Alt+Space on Windows), screenshot sharing, scheduled tasks, connectors and apps. In 2026 the desktop app is being folded into a "superapp" (ChatGPT, Codex and Atlas browser); the old app becomes "ChatGPT Classic".
- Codex app (macOS Feb 2026, Windows Mar 2026): a projects-and-threads sidebar with pinned items and recents, **plan mode**, **worktrees** (managed and cleaned up automatically), **automations** (scheduled background runs in a local project or a background worktree), notifications, voice, image input and generation, an artifacts viewer, computer use, browser and Chrome integration, plugins and skills, Codex on mobile, and slash commands.

### Google Antigravity (2.0, I/O 2026)
- Three surfaces: Editor, **Agent Manager** (a dashboard for spawning and supervising parallel agents across workspaces) and a Browser (a subagent clicks, reads, screenshots and records).
- **Artifacts** as the review unit: task lists, implementation plans, walkthroughs, screenshots and browser recordings. The user **comments on artifacts** and the agent takes the feedback mid-task.
- Knowledge items that the agent learns from its work, rules and workflows, `/swarm` parallel agents, and a CLI, SDK and Managed Agents API. A "Knowledge Work" simplified layout for non-coding tasks (Nov 2026). An Inbox/Resolved thread triage mode is in development.

### Cursor 3
- An **Agents Window** that runs many agents in parallel (local, worktrees, cloud VMs, SSH), with the classic IDE still available. **Design Mode**: click a UI element in the built-in browser, annotate it, and an agent edits that component. Background and cloud agents with their own desktop and browser. Plan mode.

### Open WebUI (v0.11–0.13)
- Sidebar groups: Pinned, Chats, **Folders** (folders act as projects with a system prompt and attached knowledge, and can be shared), Channels, **Notes** (the model can read and write them as long-term memory), Models (custom model presets). An `@` menu searches models, folders, knowledge and files together.
- Knowledge bases with a full-context mode or RAG, a file browser and external connectors. Artifacts. Arena / multi-model. Voice and TTS. Pipelines. v0.13 adds terminal, browser, files and desktop tabs, git tools, side chats, comments and notifications.

### LibreChat
- Agents (reusable assistants with instructions, files and tools), **memory** (optionally isolated per agent), a code interpreter (many languages, sandboxed, stateful sessions), **artifacts** (React, HTML, Mermaid; fullscreen; Mermaid SVG/PNG export), a categorized context-usage gauge with cost, conversation forking, presets and multi-provider endpoints. The 2026 roadmap lists Agent Skills and programmatic tool calling.

### TypingMind
- **Multi-model compare** (send one prompt to several models, then merge the answers or save the group as a preset). **Prompt library with variables** (Tab to fill) and tags. **AI agents/characters** (50+ built-in). Plugins (web search, image generation, custom JavaScript plugins), MCP, knowledge base, folders and tags, BYO API keys, one-time license.

### LM Studio / Jan / Msty / Cherry Studio
- **LM Studio 0.4.x**: local models, headless daemon `llmster`, parallel requests, a stateful REST API, MCP with OAuth, **LM Link** (use a remote LM Studio as if it were local), Mermaid rendering, styled PDF export, an iPhone app ("Locally"), and the Bionic agent app.
- **Jan 0.8.x**: local and cloud models, Projects, custom Assistants, MCP connectors with inline approval, web search, a local OpenAI-compatible API server.
- **Msty Studio**: **Split Chats** (side-by-side models with shared context), **Shadow Persona** (an observer assistant that synthesizes or compares split replies), Personas (instructions, constraints and memory), Crew conversations (several personas in one thread), Knowledge Stacks (RAG), **Turnstiles** (chained prompts, tools and approvals as repeatable flows).
- **Cherry Studio**: hundreds of preset assistants plus custom ones, a local multi-format knowledge base (files, URLs, sitemaps) with search testing, **global search across chats and knowledge**, embedded web "mini apps", many providers.

---

## 3. What RouterChat has today (v0.3.0, from code)

| Area | Present in code |
|---|---|
| Chat core | SSE streaming (33 ms flush), reasoning display, Markdown with GFM, KaTeX and highlight.js, citations, generated images, logprob heatmap, per-message stats (tokens, cost, TTFT, tok/s), a chat-level context meter |
| Message actions | Edit (save or resend), regenerate (**replaces** the old reply, no versions), branch into a new chat, delete, role picker and prefill, raw request/response view |
| Params | Full OpenRouter parameter schema with toggles, provider routing, endpoint table (pin/prefer/ignore), extra body JSON, request preview, presets (model, system prompt, params), favorite models |
| Composer | Attachments by picker, paste or drop (image, PDF, audio, text), `@file` mentions, `/` slash commands (14), quick controls (effort, web search, temperature, agent mode, MCP and computer toggles) |
| Sidebar | Date groups (Today, Yesterday, 7 days, 30 days, month), pin, rename, delete, search over title and message text (linear scan in render), Files tab when a folder is open |
| Agent | 16 local tools (fs, search, PDF/Office/Excel extraction, PowerShell, background processes, fetch_url, todo_write), 4 permission modes, always-allow, per-tool **undo**, diff view, AGENTS.md/CLAUDE.md loading, `/compact`, `/init`, `/review`, step limit |
| MCP | stdio and Streamable HTTP, JSON import, status, logs, reconnect, per-server auto-approve, server instructions |
| Computer use | Windows screenshots and SendInput, multi-monitor and DPI handling, emergency-stop corner, minimize while working |
| Settings and storage | Settings (incl. API key) in localStorage; conversations as **one array under one IndexedDB key**; import and export (MD, JSON); dark and light theme; shortcuts Ctrl+N, Ctrl+K (model), Ctrl+B, Ctrl+, and Esc |
| Shell | Single window, `csp: null`, no tray, notifications, updater, single-instance or window-state plugins, NSIS and MSI bundles |

Main UI friction seen in the code:
- The top bar is all about the model (avatar, price and context line). Workspace is a small dropdown beside it. Chat-level actions (export, system prompt, params) are spread across the top bar, the quick-controls pills and the parameters panel.
- The parameters panel is open by default (`showParams = true`). Expert controls take up the main screen even for casual chat.
- There is no single place to find things: no command palette, no settings search, and shortcuts are only discoverable through tooltips.
- Chat mode and agent mode are the same screen with different toggles, so a newcomer can't tell what "Open folder" changes.

---

## 4. Feature gap table

Status: **have** / **partial** / **missing**. Value = value for a developer power user (H/M/L). Effort = S (under 3 engineer-days), M (about 1–2 weeks), L (more than 2 weeks).

### 4.1 Organisation and knowledge

| Feature | Who has it | RouterChat | Value | Effort | How to do it in Tauri + React, no server |
|---|---|---|---|---|---|
| Projects / folders of chats with shared instructions and knowledge files | C, G, Cx, OW (folders), J, TM | missing | H | M | New `Project {id, name, icon, instructions, knowledge: KnowledgeFile[], defaultModel?, defaultAssistantId?, workspace?, memory?}`. Conversation gets `projectId`. Knowledge files are stored as extracted text (reuse `docs.rs` extraction) in the DB. Inject them whole if they fit a token budget; otherwise run local BM25 over chunks (SQLite FTS5 or MiniSearch) and inject the top-k with file and section citations. A project with a `workspace` folder is how Workspace mode opens it. |
| Custom assistants / personas | C (Projects/Styles), G (GPTs), LC (agents), TM, Ms, J, CS, OW (Models) | partial (Presets: model, system prompt, params) | H | S–M | Turn `Preset` into `Assistant {name, avatar/emoji, color, description, model, params, systemPrompt, tools: {web, mcpServers[], agentTools}, knowledge[], starters[]}`. Choose one in the new-chat screen and with `@assistant` in the composer. Ship 8–12 built-in starters (code reviewer, translator, SQL, regex, commit-msg, etc.). Import and export as JSON. |
| Prompt library with variables | TM, OW, LC, CS | missing | H | S | `PromptTemplate {name, body, tags, shortcut}` with `{{var}}`, `{{var:default}}` and `{{var|option1|option2}}`, plus built-ins `{{clipboard}}`, `{{date}}`, `{{selection}}` and `{{file:@path}}`. Insert from `/` or the palette, then fill a small form with Tab between fields. Optionally keep the library in `%APPDATA%/RouterChat/prompts/*.md` so it can be version-controlled. |
| Memory | C, G, LC, OW (notes), Ms | missing | M–H | M | A user-visible list of facts (global and per project). The model gets `memory_add/update/delete` tools (approval per mode); facts are injected into the system prompt up to a budget. A settings page to view, edit and turn off memory, plus an incognito toggle per chat. Don't extract memory automatically in the background (costs tokens and surprises users); make it explicit or tool-driven. |
| Chat organisation: pin, archive, tags, date groups, bulk actions | C, G, OW, TM, Cx | partial (pin, date groups) | H | S | Add `archived`, `tags[]`, `projectId`. Filter chips (All, Pinned, project, tag, has-folder, archived). Multi-select with Shift/Ctrl-click for bulk move, archive or delete. Drag a chat onto a project. Auto-tagging with a cheap model is optional. |
| Full-text search across chats | C, G, CS, OW | partial (linear `includes` over all messages during render) | H | M | Put messages in SQLite with **FTS5** in Rust (`rusqlite` with `bundled`), or keep IndexedDB and use a MiniSearch index in a Web Worker. Results show a snippet with highlights, date and model, and jump to the message (scroll and flash). Filters for role, model, project and date. Searchable from the palette. |
| Artifacts library (all artifacts across chats) | C | missing | M | S | Once artifacts exist, index them by conversation. A grid view with search, open in the side panel, "save to file". |
| Sharing / export | C, G, LC, LM (PDF), all | partial (MD, JSON export and import) | M | S | Add a self-contained HTML export (inline CSS, KaTeX and highlight styles), PDF through `window.print()` with a print stylesheet, "copy as Markdown" per message, export a whole project as a zip. Optional publish to a **GitHub Gist** with the user's own token (opt-in, shows what will be uploaded). No hosted share links. |

### 4.2 Conversation and rendering

| Feature | Who has it | RouterChat | Value | Effort | How to do it |
|---|---|---|---|---|---|
| Message versions (`< 1/3 >` navigation) | C, G, LC, OW, TM | missing (regenerate and edit-resend destroy history; Branch copies to a new chat) | H | M | Change messages from a flat array to a **tree**: `messages: Record<id, Msg & {parentId}>` plus `currentLeafId`, and derive the visible path. Regenerate and edit add siblings. A pager on any message with siblings. "Branch to new chat" stays. Migrate old chats as linear chains. This touches `runTurn`, compaction and export, so do it in the foundations phase. |
| Multi-model compare / split chat | TM, Ms (Split + Shadow Persona), OW (arena), LC | missing | H | M | "Compare" toggle: pick 2–4 models (or a saved model group). One user turn fans out to N parallel streams shown in columns, each with cost and latency. "Continue with this one" makes that reply the active sibling (fits the message tree). Optional "synthesize" button that sends all replies to a judge model. Agent tools are off in compare mode in v1. |
| Artifacts / canvas side panel (HTML, SVG, Mermaid, React, Markdown docs, code) | C, G (Canvas), LC, OW, AG, Cx | missing | H | M–L | A right-side **Artifact pane**. Find candidates in code fences (`html`, `svg`, `mermaid`, `jsx/tsx`, long `md`) or an `artifact` tool the model can call with `{id, type, title, content}`. Artifacts keep versions. Render in an `<iframe sandbox="allow-scripts" srcdoc=…>` with no `allow-same-origin`. For React, compile with `sucrase` (small) in the host and load **local** vendored React UMD and Tailwind runtime into the iframe (no CDN). Toolbar: Preview/Code, version pager, copy, save to file or workspace, open in browser, fullscreen. "Edit selection" (highlight text → ask the model) is a should-have. |
| Mermaid diagrams inline | C, LC, LM, OW | missing | M | S | Lazy-load `mermaid` (`import()` on the first mermaid fence) and render to SVG after streaming finishes for that block (show a "rendering…" placeholder during the stream). Buttons to view the source, copy SVG, save PNG, open in the artifact pane. |
| Code block actions | C, G, Cu, OW | partial (copy only) | H | S | Add: save as file (dialog), **apply to workspace file** (opens a diff preview using the existing `lineDiff`), insert into composer, run in terminal (shell fences, approval), open in artifact pane, wrap toggle, line numbers, collapse for blocks over 40 lines, language label with filename if given (```` ```ts title=src/x.ts ````). |
| Long-chat performance (virtualization, streaming) | all good apps | missing | H | M | `react-virtuoso` (headless) for the message list. Memoize finished messages by id and version; only the streaming message re-renders. Parse Markdown incrementally (split on stable blocks so finished blocks don't re-parse). Load KaTeX and highlight languages lazily. Covered with the store refactor in §5. |
| File drag & drop and paste | all | have (picker, paste, drop) | M | S | Polish: a drop overlay over the whole window, folder drop → "open as workspace or attach files?", paste files copied in Explorer (Tauri drag-drop events are currently disabled with `dragDropEnabled:false`; turn them on and handle paths in Rust for large files), image paste preview with crop. |
| Image generation | G, C, Cx, TM, LC, OW | partial (images from `modalities:["image"]` models render) | M | M | An "Image" composer mode that picks only image-output models, plus aspect ratio and size (`image_config`), count, and a reference image as input. A gallery view per chat and globally, save and copy, "edit this image" (sends it back as input). |
| Voice input (dictation) | C, G, Cx, OW, TM | missing | M | M | WebView2's Web Speech recognition isn't reliable, so don't depend on it. Record with `MediaRecorder` (allow mic in WebView2 via the Tauri permission handler). Then either (a) send to an OpenAI-compatible `/audio/transcriptions` endpoint for a configured provider (OpenAI, Groq), or (b) send as `input_audio` to an audio-capable OpenRouter model with a "transcribe verbatim" prompt. Push-to-talk shortcut. Local whisper is a "later". |
| Text-to-speech (read aloud) | G, OW, CS | missing | L–M | S | `speechSynthesis` works in WebView2 and uses Windows natural voices. A "read aloud" button per message and an optional auto-read setting. Provider TTS (OpenAI `/audio/speech`) as an option. |
| Message-level niceties (copy as MD, quote-reply, jump to bottom, scroll to edits, timestamps on hover) | C, G | partial | M | S | Small UI polish items in the message toolbar. |

### 4.3 App shell, UX and desktop integration

| Feature | Who has it | RouterChat | Value | Effort | How to do it |
|---|---|---|---|---|---|
| **Chat mode / Workspace mode** | C (Chat/Cowork/Code), AG (Editor/Manager/Knowledge), Cx vs G | missing (one screen) | H | M | A mode switch at the top left of the sidebar. **Chat**: centered thread, minimal chrome, projects and assistants in the sidebar. **Workspace**: the sidebar lists folders and projects with threads under each (like Codex), a status dot per thread (running, needs approval, done, failed), and a right dock with Changes, Terminal, Files, Preview, Plan and Context panes. Both modes share the same conversation engine; "Open folder" in Chat mode offers to switch. |
| Command palette | Cu, C (Ctrl+K search), G (Ctrl+K), OW | missing | H | S | Ctrl+K opens a hand-built palette with fuzzy search over commands, chats (FTS), projects, assistants, prompts, models and settings pages. Recent items first, `>` for commands only. Move the model picker to **Ctrl+Shift+M** (or `Ctrl+K` then "model …"). Every action gets a palette entry so it can always be found. |
| Keyboard shortcuts (complete, customizable, cheat sheet) | C, Cu, Cx | partial (5 shortcuts) | H | S | A central keymap registry used by both the palette and the handlers. A cheat sheet on `Ctrl+/`. A rebinding UI in Settings. Add: Ctrl+Shift+O new chat in project, Ctrl+[ / ] previous/next chat, Ctrl+Shift+C copy last reply, Ctrl+E edit last message, Alt+←/→ sibling versions, Ctrl+J toggle terminal, Ctrl+\ toggle right dock, Ctrl+Shift+F search all. |
| Themes, accent, density | C, OW, CS, LM | partial (dark/light) | M | S | `system` theme (follow `prefers-color-scheme`), an accent color picker (CSS variables already exist: `--accent*`), compact and comfortable density, chat width, UI and code font, code highlight theme. Optional Windows Mica/acrylic background with `window-vibrancy`. |
| Settings reorganization and search | C | partial (dialog) | H | S | A full-page settings view with a left nav (General, Appearance, Models & Providers, Assistants, Prompts, Memory, Agent & Permissions, MCP, Computer use, Shortcuts, Usage, Remote, Data, About) and a search box that filters settings by label. |
| Notifications | C, Cx, OW | missing | H | S | `tauri-plugin-notification`: notify when a reply or agent run finishes, an approval is needed, or a scheduled task finishes, but **only if the window is not focused**. Taskbar flash with `requestUserAttention`. Clicking the notification focuses that chat. Per-event toggles. |
| System tray and global quick-ask hotkey | C (Quick Entry), G (Alt+Space) | missing | H | M | Tauri `tray-icon` feature: menu with New chat, Quick ask, Show, Remote on/off, Quit, and close-to-tray. `tauri-plugin-global-shortcut`: Alt+Space (configurable) opens a small frameless, always-on-top **second window** with the composer. It answers inline and has "Open in app"; optionally includes the clipboard or a screenshot. Add `tauri-plugin-single-instance` so a second launch focuses the existing window. |
| Auto-update | C, G, Cx, LM, J | missing | H | S–M | `tauri-plugin-updater` with signed artifacts and `latest.json` on **GitHub Releases** (no server of our own). Check at startup and every 24 h, with a "restart to update" banner. Stable and beta channels via two JSON URLs. Needs a signing keypair kept outside the repo. |
| Window state, autostart, deep links | C, G | missing | M | S | `tauri-plugin-window-state` (remember size and position), `tauri-plugin-autostart` (optional, starts in tray), `tauri-plugin-deep-link` (`routerchat://` for prompt and chat links and remote pairing). |
| Onboarding / empty states | C, G | partial | M | S | A first-run flow: add an OpenRouter key (or a local provider), pick a default model, choose Chat or Workspace. Empty states explain each pane. |
| Accessibility | C | partial | M | S | Focus rings, ARIA roles on lists and menus, reduced motion, high-contrast theme, keyboard-only use of every pane. |

### 4.4 Models, providers and cost

| Feature | Who has it | RouterChat | Value | Effort | How to do it |
|---|---|---|---|---|---|
| Multiple providers and API keys | LC, OW, TM, CS, J, Ms | missing (OpenRouter only) | H | M | A `Provider {id, kind: "openrouter" \| "openai-compatible" \| "anthropic" \| "gemini", name, baseUrl, apiKeyRef, headers, models?}` abstraction in `api.ts`. Most providers (OpenAI, Groq, Together, DeepSeek, xAI, Mistral, Ollama, LM Studio, vLLM) go through one OpenAI-compatible adapter. Model ids become `providerId:modelId`. OpenRouter-only features (routing, endpoints, `extra_body` plugins) appear only for OpenRouter models. Native Anthropic and Gemini adapters are a "should" (prompt caching and thinking blocks). |
| Local models (Ollama / LM Studio) | LM, J, OW, Ms, CS | missing | H | S (after the provider abstraction) | Presets for `http://localhost:11434/v1` (Ollama) and `http://localhost:1234/v1` (LM Studio). Auto-detect them on startup with a quick GET on `/v1/models`. Show a "local" badge and $0 cost. Requests can come from the webview (CORS permitting) or, more robustly, be proxied through a Rust `reqwest` streaming command, which also avoids CORS for every provider. |
| Secure key storage | C, G (account-based) | missing (key in localStorage) | H | S | The `keyring` crate (Windows Credential Manager). Settings stores only a reference. Migrate the existing key on first run. |
| Usage and cost dashboard | C (Usage page), LC (context gauge with cost), OW, TM | partial (per-message and per-chat stats) | H | M | Aggregate local `MessageStats` (already recorded: model, provider, tokens, cost, timing) into daily rows in the DB. Dashboard with spend per day, model, project and provider, tokens, average TTFT and tok/s, the most expensive chats, and a CSV export. Show the OpenRouter balance from `GET /api/v1/key` (limit, usage, `usage_daily`) in the status bar. A management key is optional for `/api/v1/activity` and `/credits`. Budget alerts (daily or monthly cap → warn or block). |
| Model picker UX | Cu, OW, TM | have (strong) | M | S | Keep it. Add model groups (for compare), "recently used", provider logos, and a context or price warning before sending a large context. |

### 4.5 Agent and workspace

| Feature | Who has it | RouterChat | Value | Effort | How to do it |
|---|---|---|---|---|---|
| Checkpoints / rewind for agent edits | C (rewind), Cu, Cx, AG | partial (per-tool Undo) | H | M | A checkpoint per user turn: before the first file change in a turn, record `{turnId, files: path → backup or "absent"}` (reuse the backup machinery in `tools.rs`). "Rewind to here" offers **Restore code**, **Restore conversation**, or **both**. A timeline in the Changes pane. Optional shadow git repo (`.routerchat/shadow.git` outside the workspace) for robust snapshots of large edits. |
| Git changes / diff panel | C, Cx, Cu, AG, OW 0.13 | missing (only per-tool diffs; `/review` prompt) | H | M | Rust commands shell out to the `git` CLI: `status --porcelain=v2 -z`, `diff`, `diff --cached`, `add`/`restore` per file and hunk, `commit`, `log -n`, `branch`, `switch`. A pane with file list, unified/split diff (reuse the `ToolCard` diff renderer), stage and discard, an **AI commit message** (cheap model), and "ask about this diff". No libgit2 needed. |
| Terminal panel | C, Cx, OW 0.13, AG | missing (commands run headless) | H | M | `portable-pty` (ConPTY) in Rust plus `@xterm/xterm` with the fit addon. Several tabs, cwd = workspace. Agent `run_command` background processes appear as read-only terminal tabs so the user can watch dev servers. "Send selection to chat". |
| Preview / browser pane | C, AG, Cu | missing | M | M | Open `localhost:*` dev servers in a pane (iframe for same-machine URLs, or a child `WebviewWindow` docked in place). Later: let the agent screenshot it (computer use already exists) and click elements to comment (Cursor Design Mode). |
| Plan mode | C, Cx, Cu, AG | partial (Read-only mode plus todo list) | H | S | `AgentMode = "plan"`: read-only tools plus an `exit_plan` / `propose_plan` tool that produces a plan **artifact** (markdown, editable). Buttons: "Approve & run (Ask / Auto-edit)", "Revise". Comments on plan lines are sent back as feedback (Antigravity style). |
| Subagents | C, AG (/swarm), Cx (multi-agent), Cu | missing | M–H | M | A `task` tool: `{description, prompt, tools: "read-only" \| "inherit", model?}` runs a nested agent loop with a fresh context, streams into a collapsible card, and returns only a final report. Up to N in parallel. Uses the same executor; nesting depth limited to 1. Cost is shown per subagent. |
| Parallel sessions / agent manager view | AG, Cx, Cu, C (split view) | partial (concurrent chats with live dots) | H | M | Workspace mode sidebar with status per thread (running, waiting for approval, done, error, unread) and an "Inbox" filter for threads needing attention. Split view: two threads side by side. |
| Worktrees per thread | Cx, C, Cu | missing | M | M | Optional "run in new worktree" per thread: `git worktree add .routerchat-worktrees/<slug> -b rc/<slug>`, with that path as the workspace. Merge and cleanup buttons in the Changes pane. |
| Scheduled tasks / automations | C, Cx, G | missing | M | M | `ScheduledTask {name, cron, projectId/workspace, assistant, prompt, mode, notify}`. A scheduler in the frontend (`croner`) runs while the app or tray is alive. Each run creates a thread tagged "automation" with status and a notification. Optional Windows Task Scheduler entry that starts `RouterChat.exe --run-task <id>` minimized to tray, for runs when the app is closed. "Run now", run history, failure badge. |
| Skills / reusable workflows | C, Cx, AG (workflows), Ms (Turnstiles) | partial (slash commands are hard-coded) | M | S–M | User-defined slash commands as markdown files (`.routerchat/commands/*.md` in the workspace and `%APPDATA%/RouterChat/commands`) with front matter (description, mode, model, allowed tools). Also load `SKILL.md`-style folders for compatibility with existing skill packs (Claude, Codex). |
| MCP | C, Cx, LM, J, LC, OW | have (strong) | M | S | Add OAuth for remote servers, an MCP resources and prompts browser, and per-project server sets. |
| Computer use | C, Cx, AG | have | M | – | Keep it. Show its activity in the new right dock (latest screenshot). |
| Context inspector | LC (context gauge), C (/context) | partial (meter) | M | S | A pane showing what's in context: system prompt, project knowledge, memory, tool schemas, messages, each with token counts, plus "compact now". |

### 4.6 Remote control

| Feature | Who has it | RouterChat | Value | Effort | How to do it |
|---|---|---|---|---|---|
| Remote control from phone | C (Remote Control via its cloud), Cx (Codex on mobile), LM (LM Link) | missing | H (explicitly requested) | L | See §6. An embedded axum server bound to LAN, a mobile-first web client served from the same React build, QR pairing with a long random token, and WebSocket push of thread state and approvals. Off-LAN access through Tailscale (recommended) or `cloudflared` quick tunnel (documented, not bundled). Optional outbound-only Telegram bot as a no-ports alternative. |

---

## 5. Architecture prerequisites (do first, about 1 week, blocks most streams)

1. **State store**: introduce `zustand` (2 KB, not a UI library). Slices: `conversations` (metadata), `messages` (per conversation, loaded lazily), `ui`, `settings`, `providers`, `agentRuntime` (streams, approvals), `projects`, `assistants`, `prompts`. Components subscribe with selectors, so streaming one chat doesn't re-render the sidebar or the other chats.
2. **Break up `App.tsx`**: move the turn engine (`runTurn`, approvals, tool execution, compaction) into `src/engine/` as plain TypeScript that drives the store. This engine is also what the remote server and scheduler call. Target size for `App.tsx`: under 200 lines of layout.
3. **Persistence**: recommended is **SQLite in Rust** (`rusqlite` with `bundled` and FTS5; pin a version whose MSRV is ≤ 1.92 and check with `cargo +1.92 check`). Tables: `conversations`, `messages` (tree: `parent_id`), `projects`, `assistants`, `prompts`, `memory`, `artifacts`, `usage_daily`, `tasks`, `kv`, and FTS5 on message content. Writes are per message (debounced only for the streaming message), never the whole dataset. A one-time migration from the `routerchat.conversations.v1` IDB key. The fallback if SQLite is out of scope is IndexedDB with one record per conversation plus MiniSearch in a worker. SQLite is also what the remote server and scheduler can read without the webview.
4. **Provider abstraction**: an `api.ts` adapter interface `stream(request, signal) → AsyncIterable<Delta>` with OpenRouter and OpenAI-compatible adapters first. Optionally proxy HTTP through a Rust streaming command so CORS and local providers work the same way.
5. **Pane framework**: a right dock with tab registration `{id, title, icon, component, when(ctx)}` plus a bottom dock (terminal). This is how Params, Artifact, Changes, Terminal, Files, Preview, Plan, Context and Usage plug in without editing a central file.
6. **Security baseline**: set a real CSP in `tauri.conf.json` (remove `csp: null`). Artifacts only in sandboxed iframes. Split Tauri capabilities so the quick-ask and remote windows get fewer permissions. Move keys to `keyring`.
7. **Keymap and palette registry**: a `registerCommand({id, title, keys?, run, when?})` API used by all streams.

---

## 6. Remote control design sketch

- **Server**: `axum` with WebSocket on `tokio` (already a dependency), started from Settings > Remote or the tray. Binds `0.0.0.0:<port>` only when turned on; the default is off. Serves the built frontend with `?remote=1`, which switches the shell to a mobile layout (thread list → thread → composer, approval sheets, stop button).
- **Pairing**: a 256-bit random token shown as a QR code (`http://<lan-ip>:<port>/#t=<token>`; the fragment keeps it out of logs), stored hashed, revocable, with a list of paired devices and last-seen time. Every request and WS frame is authenticated. The token is never put in a query string. Optional PIN confirmation on the desktop for a new device.
- **Data flow**: the desktop webview's engine stays authoritative. Rust relays WS commands (`send`, `stop`, `approve`, `deny`, `switchModel`, `newChat`) to the main webview as Tauri events, and the webview emits state patches back, which Rust fans out to remote clients. With SQLite in Rust, read-only history can be served directly even when the webview is busy.
- **Off-LAN**: document Tailscale (best: identity-based, no exposed port) and `cloudflared tunnel --url` (quick but public URL, so the token is essential). Do not build or host a relay.
- **Alternative or addition**: a Telegram bot with the user's own bot token, long polling (outbound only), allow-listed chat id. Commands `/chats`, `/new`, message → send, inline buttons for approvals. Cheap (S–M) and works anywhere without networking setup.
- **Safety**: remote approvals follow the same permission modes. A setting "remote cannot use Full access / computer use" is on by default. All remote actions are labeled in the thread ("via phone"). There is an auto-off timer.

---

## 7. Recommended v1 scope

Sizing assumes about 8 engineers working in parallel for one pass of roughly 3–4 weeks. Phase 0 (foundations, §5) is done first by streams 1 and 2 together while the others build against the agreed interfaces with stubs.

### MUST (v1 ships without fail)

| # | Stream (1 engineer each) | Items |
|---|---|---|
| 1 | **Core data and engine** | zustand store, engine extracted from App.tsx, SQLite persistence plus migration, message **tree** with `< 1/3 >` versions, FTS5 search API, usage aggregation table |
| 2 | **App shell and IA** | **Chat / Workspace mode switch**, new sidebar (projects, filters, archive, tags, bulk), right and bottom dock framework, **command palette (Ctrl+K)**, keymap registry plus cheat sheet, full-page **settings with search**, themes (system, accent, density), params panel collapsed by default and moved into the dock |
| 3 | **Rendering and artifacts** | Virtualized message list, incremental Markdown, **Mermaid**, **code block actions** (save, apply-to-file with diff, run, open in artifact), **Artifact pane** (HTML, SVG, Mermaid, React via sucrase, Markdown) with versions, sandboxed |
| 4 | **Projects, assistants, prompts** | Projects with instructions and knowledge files (whole-file injection plus FTS chunk retrieval), Assistants (migrate Presets) with starters, prompt library with `{{variables}}` and `/` insertion |
| 5 | **Providers and cost** | Provider abstraction, OpenAI-compatible adapter, **Ollama / LM Studio** auto-detect, keys in Windows Credential Manager, **usage dashboard** plus OpenRouter balance plus budget warning |
| 6 | **Workspace agent panes** | **Git Changes pane** (status, diff, stage, discard, AI commit), **Terminal pane** (portable-pty plus xterm.js), **checkpoints and rewind** (code / chat / both), **plan mode** with an approvable plan artifact, thread status and an "needs attention" inbox |
| 7 | **Desktop integration** | **Notifications**, **tray plus global quick-ask window**, single-instance, window-state, **auto-update** via GitHub Releases, onboarding flow |
| 8 | **Remote control** | LAN server with QR pairing, mobile web layout (thread list, thread, composer, approvals, stop), device management, off-LAN docs (Tailscale) |

### SHOULD (if time allows in the same pass; otherwise v1.1)
- Multi-model **compare** (columns plus "continue with this one"), which depends on the message tree. Streams 1 and 3.
- **Memory** (global and per project, model tools plus editor). Stream 4.
- **Subagents** (`task` tool) and user-defined slash commands / skills folders. Stream 6.
- **Voice dictation** (MediaRecorder → transcription provider) and read-aloud TTS. Stream 7.
- **Scheduled tasks** (in-app scheduler while running or in tray, with run history). Stream 7 or 8.
- Image generation mode and gallery. Stream 3 or 5.
- HTML and PDF export, project zip export. Stream 4.
- Native Anthropic and Gemini adapters. Stream 5.
- Telegram bot remote. Stream 8.
- Context inspector pane. Stream 6.

### LATER (v1.2+)
- Worktree per thread, split view of two threads, preview/browser pane with click-to-comment (Design Mode style), Gist sharing, MCP OAuth plus resources/prompts browser, Windows Task Scheduler runs while the app is closed, local whisper, artifact "install as app", knowledge connectors (URLs/sitemaps), embeddings-based retrieval, a Crew/Shadow-persona style multi-assistant thread, plugin system, sync between machines (export folder or user-provided WebDAV/S3).

### Integration contracts to agree on day 1
- `types.ts` v2: `Message {id, parentId, role, …}`, `Conversation {…, projectId, assistantId, archived, tags, currentLeafId, mode: "chat"|"workspace"}`, `Project`, `Assistant`, `PromptTemplate`, `Provider`, `Artifact`, `Checkpoint`, `UsageRow`.
- Engine API: `engine.send(convId, input)`, `engine.stop(convId)`, `engine.approve(callId, decision)`, plus events `turn:start|delta|tool|approval|end`. The UI, remote, quick-ask and scheduler all use only this.
- Dock API: `registerPane`. Palette API: `registerCommand`. Rust command naming: `db_*`, `git_*`, `pty_*`, `remote_*`, `secret_*`.

### Suggested dependencies (verify against Rust 1.92 MSRV before pinning)
- Rust: `rusqlite` (bundled), `portable-pty`, `axum` (ws feature), `keyring`, `tauri-plugin-notification`, `tauri-plugin-global-shortcut`, `tauri-plugin-updater`, `tauri-plugin-single-instance`, `tauri-plugin-window-state`, `tauri-plugin-autostart`, `tauri-plugin-deep-link`, tauri `tray-icon` feature, `qrcode` (or render the QR code in JS).
- JS: `zustand`, `react-virtuoso`, `mermaid` (lazy), `sucrase` (React artifacts), React UMD vendored for artifacts, `@xterm/xterm` and `@xterm/addon-fit`, `croner`, `qrcode-generator`. No UI component library, following the project's constraint.

---

## 8. Sources

- Claude Desktop changelog: https://claude.com/docs/cowork/claude-desktop-changelog
- Claude memory: https://support.claude.com/en/articles/12138966-managing-memory
- Claude Code Remote Control: https://code.claude.com/docs/en/remote-control
- Codex app features: https://learn.chatgpt.com/docs/features ; worktrees: https://developers.openai.com/codex/app/worktrees ; automations: https://developers.openai.com/codex/app/automations
- ChatGPT Windows app: https://help.openai.com/en/articles/9982051 ; superapp coverage: https://pcworld.com/article/3188176/the-new-chatgpt-superapp-takes-aim-at-claude-desktop.html
- Antigravity launch: https://developers.googleblog.com/en/build-with-google-antigravity-our-new-agentic-development-platform/ ; changelog: https://antigravity.google/docs/changelog ; Knowledge Work: https://9to5google.com/2026/11/09/google-antigravity-knowledge-work/ ; Inbox: https://www.testingcatalog.com/google-prepares-new-inbox-mode-for-antigravity-sidebar/
- Cursor 3: https://cursor.com/changelog/3-0 , https://cursor.com/en-US/blog/cursor-3
- Open WebUI: https://docs.openwebui.com/features/ , https://openwebui.com/blog/v0-11-0-the-interface-reorganized , https://releasebot.io/updates/open-webui
- LibreChat: https://www.librechat.ai/docs/features , https://www.librechat.ai/changelog/v0.8.8-rc2 , https://www.librechat.ai/blog/2026-02-18_2026_roadmap
- TypingMind: https://docs.typingmind.com/feature-list
- LM Studio: https://lmstudio.ai/blog/0.4.0 , https://lmstudio.ai/changelog
- Jan: https://www.jan.ai/changelog/2026-05-22-jan-v0.8.0 , https://docs.jan.ai
- Msty: https://msty.ai/features , https://docs.msty.ai/studio/conversations/shadow-personas
- Cherry Studio: https://docs.cherry-ai.com/docs/en-us
- OpenRouter usage APIs: https://openrouter.ai/docs/api/api-reference/credits/get-remaining-credits , https://openrouter.ai/docs/guides/features/activity
