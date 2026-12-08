# RouterChat v1: UX / IA audit and redesign spec

Scope: the current v0.3.0 UI (`src/App.tsx`, `src/components/*`, `src/styles.css`).
Goal: turn RouterChat into a calm, obvious, fast "Claude desktop / ChatGPT / Cursor / Antigravity"-class app for OpenRouter (and later other providers) with two clear modes, **Chat** and **Workspace**, plus remote control.

Short version: the features are strong, but the app has no model of *where things live*. Capabilities switch on implicitly (folder, MCP, computer use). Controls for one concept are split across the top bar, the composer, the sidebar, a modal and a side panel. Power-user options (roles, 59 raw parameters, request headers) sit at the same level as everyday ones. The fix is mostly **structure**: an explicit mode, one composer menu, one right-hand inspector, a full-page settings screen and a command palette. A token-based visual system sits under all of it.

---

## Part 1: Audit of the current UI

Severity: **H** = confusing or risky for most users, **M** = friction or inconsistency, **L** = polish.

### 1.1 Modes are implicit, so the app has no clear mental model

| # | Sev | Finding | Where |
|---|-----|---------|-------|
| 1 | H | **"Agent mode" turns on implicitly** when a chat has a folder, *or* computer use, *or any MCP server is connected anywhere*. Once a user connects one MCP server, every chat becomes an agent chat: the system prompt changes, tools are sent, the max-steps loop applies and the permission pill appears. Nothing on screen explains this. | `App.tsx:310` (`harnessOn`), `App.tsx:345`, `App.tsx:610` |
| 2 | H | **New chats silently inherit the current chat's folder and permission mode.** Pressing Ctrl+N in a workspace chat creates another workspace chat. There is no way to start a plain chat without closing the folder first. | `App.tsx:220-222` |
| 3 | H | The **permission-mode pill appears and disappears** depending on whether the harness is on (`agentMode` is passed only when `harnessOn`). It is the most safety-relevant control, and its position in the composer row moves around. | `App.tsx:1314`, `QuickControls.tsx:93-105` |
| 4 | M | The user asked for "a chat mode and like a workspace mode". Today the only signal is a dashed "Open folder" pill in the top bar and some banners on the empty state. Once messages exist, those banners disappear (`App.tsx:1173`), so the mode is invisible except for the placeholder text. | `App.tsx:1187-1211`, `App.tsx:1298`, `WorkspaceMenu.tsx:49` |
| 5 | M | **Computer use is offered in every chat**, including pure Q&A chats, as an always-visible pill. A dangerous capability is one mis-click away and has the same visual weight as "Web". | `QuickControls.tsx:106-110` |
| 6 | M | Turning computer use on explains the risk only in a **5-second toast** (a long paragraph). | `App.tsx:762-766`, `App.tsx:187-190` |

### 1.2 Things are hard to find (scattered entry points)

| # | Sev | Finding | Where |
|---|-----|---------|-------|
| 7 | H | **One concept, many homes.** Folder: top-bar pill, empty-state CTA, `/folder`, settings ("recent folders"). MCP: composer pill, popover, Settings section, `/mcp`, empty-state banner. Computer use: composer pill, `/computer`, Settings section, banner. Parameters: top-bar "Parameters" button, composer "More / N set" pill, Ctrl+B, `/params`. | `App.tsx:1120-1161`, `QuickControls.tsx:106-192`, `SettingsDialog.tsx:191-222` |
| 8 | H | **The system prompt is hidden inside the Parameters panel**, above presets and 59 raw parameters. ChatGPT and Claude users look for "instructions" next to the chat or in a project, not in a sampling panel. | `ParamsPanel.tsx:391-394` |
| 9 | H | **Defaults have no home.** The default system prompt and default params can only be set with "Save as default" in the params panel. The default model is set by *picking a model in any chat*, which also overwrites the default for all new chats. Clicking a favorite chip on the empty state does the same. | `ParamsPanel.tsx:447`, `App.tsx:1377-1380`, `App.tsx:1227-1230` |
| 10 | M | **Presets live only in the params panel** (load combo + save field + chip list + 3 buttons), so they are hard to discover and to apply from the composer. | `ParamsPanel.tsx:396-457` |
| 11 | M | **Provider/endpoint routing** (one of OpenRouter's best features: pin, prefer, ignore endpoints with live latency/uptime) is buried inside the collapsed "Provider Routing" group, under a sticky filter. | `ParamsPanel.tsx:311-334` |
| 12 | M | **Renaming a chat needs a double-click** in the sidebar. There is no context menu, no title in the top bar and no rename action anywhere else. | `Sidebar.tsx:94` |
| 13 | M | The **file tree replaces the chat list** (Chats/Files segmented control). Browsing files hides your conversations. The Files tab also appears and disappears with the folder. | `Sidebar.tsx:71-88`, `Sidebar.tsx:41-46` |
| 14 | M | **Clicking a file in the tree inserts an `@mention`** into the composer instead of previewing it. Double-click opens it externally. No in-app preview exists. | `FileTree.tsx:70` |
| 15 | M | **Shortcuts are documented only on the empty state** (4 of them). `/help` dumps the command list into a toast that disappears after 5 s. | `App.tsx:1238-1243`, `App.tsx:843-845` |
| 16 | M | **Credits/balance are visible only after pressing "Check key"** in Settings. Cost per chat is in the top bar, but account-level spend has no glanceable home. | `SettingsDialog.tsx:86-107` |
| 17 | L | Export lives behind an unlabeled download icon. The dropdown closes on `mouseleave`, so it is easy to lose. | `App.tsx:1143-1156`, `App.tsx:1149` |

### 1.3 The composer is overloaded

Worst case today, the composer bar has: paperclip, permission mode, Computer, MCP, Thinking, Web, Temp, "More / N set", role select (`as user`), send/play/stop. That is **10 controls**, and 7 of them are pills that look alike (`QuickControls.tsx:92-193`, `Composer.tsx:271-306`).

| # | Sev | Finding | Where |
|---|-----|---------|-------|
| 18 | H | Too many same-weight pills. Rarely changed settings (temperature) sit next to safety-critical ones (permission mode, computer use) with the same styling. | `QuickControls.tsx`, `styles.css:386-392` |
| 19 | H | The **role select ("as user / as assistant / as system")** is a developer feature shown to everyone on every message. | `Composer.tsx:287-292` |
| 20 | M | The **send button changes meaning**: with an empty box it becomes a "Play" (generate from history) button. Most users will not understand this. | `Composer.tsx:293-305` |
| 21 | M | **"Temp auto"** pill wording is jargon. The temperature popover duplicates the full slider in the params panel. | `QuickControls.tsx:157-189` |
| 22 | M | Placeholder text carries instructions ("@ files, / commands"). It is long and gets truncated at narrow widths. | `App.tsx:1298` |
| 23 | M | The **plan (todo) panel** stacks on top of the composer and pushes it up. With a long plan it takes vertical space from the conversation. | `App.tsx:1276-1294` |
| 24 | L | Model choice is in the top bar, far from where you type. Claude, ChatGPT (composer model pill), Cursor and Antigravity all put the model next to the input. | `App.tsx:1107-1119` |

### 1.4 The parameters panel is a wall

| # | Sev | Finding | Where |
|---|-----|---------|-------|
| 25 | H | **Open by default** (`showParams = true`). On first launch the window is split three ways, and at the 960 px minimum width the chat column is about 300 px (268 + 392 px of chrome). | `App.tsx:83`, `styles.css:192-193`, `tauri.conf.json` minWidth 960 |
| 26 | H | **59 parameters** across 8 groups, plus system prompt, presets, 3 filter checkboxes, a 4-dot legend, and an "Extra body" JSON box, in one scroll. Each row has a checkbox, label, support dot, mono JSON path, info icon *and* a control. | `ParamsPanel.tsx:347-370`, `params.ts:54-184` |
| 27 | M | The **"enabled" checkbox + value** model is powerful but unusual. Dimming disabled controls to 55% opacity makes the whole panel look disabled. | `styles.css:470-471` |
| 28 | M | Support dots (green/amber/red/grey) need a legend to decode. The legend uses jargon ("routing"). | `ParamsPanel.tsx:480-483` |

### 1.5 Settings is one long modal

| # | Sev | Finding | Where |
|---|-----|---------|-------|
| 29 | H | **Seven unrelated sections in one 720 px scrolling modal**: API key, request headers, interface, agent, MCP, computer use, data. "Deep links" are just `scrollIntoView`. There is no search, no nav and no room for upcoming sections (providers, remote control, shortcuts, usage). | `SettingsDialog.tsx:61-251`, `SettingsDialog.tsx:24-26` |
| 30 | M | **Order follows the implementation, not the user.** "Request headers" (X-Title, Referer, extra JSON) is the second section, above Interface. | `SettingsDialog.tsx:110-125` |
| 31 | M | **The MCP manager is a full CRUD app** (forms, logs, tool lists, JSON import) squeezed inside a modal section. The "Run without asking" checkbox appears twice (row and form). | `McpSettings.tsx:107-115`, `McpSettings.tsx:225-227` |
| 32 | M | **Theme can be toggled in two places** (sidebar sun/moon and Settings). There is no "System" theme. | `Sidebar.tsx:149-151`, `SettingsDialog.tsx:130-136` |
| 33 | M | **The Settings modal opens automatically on first launch** when no key is set, *and* the empty state also shows an "Add API key" card. The user gets two competing prompts and no guided setup. | `App.tsx:182-185`, `App.tsx:1178-1184` |

### 1.6 Messages and agent activity

| # | Sev | Finding | Where |
|---|-----|---------|-------|
| 34 | H | **Approvals live only inside the chat stream.** If an agent in a background chat needs approval, the only signal is the sidebar's green "generating" dot, which is identical to normal streaming. There is no "needs you" state, no OS notification and no global queue. | `ToolCard.tsx:157-180`, `Sidebar.tsx:115` |
| 35 | M | **Message delete has no confirm and no undo**, and it sits in the same hover row as Copy. | `MessageView.tsx:117-119`, `App.tsx:910-916` |
| 36 | M | **Six hover icons per message** (copy, edit, regenerate, branch, raw, delete). They are always visible on the last message. Raw JSON is a developer action shown at the same level as Copy. | `MessageView.tsx:88-121` |
| 37 | M | **Two different looks for tool calls**: agent `ToolCard` (compact, status, diff) and user-defined `tool-call` (grey header + raw JSON + "Respond"). | `MessageView.tsx:252-289`, `styles.css:311-316` vs `570-615` |
| 38 | M | **Each assistant message repeats the avatar and full model name**, which is noisy in agent loops. Multi-step runs are partly hidden with a `margin-top:-18px` hack (`.msg.cont`). | `MessageView.tsx:199-212`, `styles.css:571` |
| 39 | M | **No aggregated "changes" view.** Edits show as separate diff cards in the stream. There is no "review all changes / undo all" like Cursor's review bar or Antigravity's artifacts. | `ToolCard.tsx:104-116` |
| 40 | L | Stats line is monospace text with 7 bullet-separated values. Logprobs is a tiny text link. | `MessageView.tsx:45-63`, `MessageView.tsx:343-347` |
| 41 | L | The empty state stacks avatar, model name, model description, folder CTA, up to 3 banners, 4 suggestions, favorites and a shortcut row. It is busy, and it changes the default model on click. | `App.tsx:1173-1246` |

### 1.7 Keyboard, feedback and accessibility

| # | Sev | Finding | Where |
|---|-----|---------|-------|
| 42 | H | **Esc stops generation globally** unless one of 5 specific modals is open. Popovers that do not trap Esc (temperature, MCP, export, workspace, combo) let Esc fall through and kill the run. | `App.tsx:968-970`, `QuickControls.tsx:50-68` |
| 43 | M | **Ctrl+K opens the model picker.** In Cursor, Linear, Slack, VS Code-likes and Claude's web app, Ctrl+K means search or command palette. Ctrl+B toggles the *right* panel, while VS Code and Cursor users expect Ctrl+B to toggle the left sidebar. | `App.tsx:959-967` |
| 44 | M | **A single toast slot** with a 5 s timeout carries important information (errors, `/cost`, `/help`, the computer-use warning, "Paused after N steps"). There is no queue, no action button and no `aria-live`. | `App.tsx:187-190`, `App.tsx:1468-1472` |
| 45 | M | Clickable `div`s without roles or keyboard handling: conversation rows, model rows, file rows, suggestion items. | `Sidebar.tsx:94`, `ModelPicker.tsx:166-172`, `FileTree.tsx:67-72`, `Composer.tsx:211` |
| 46 | L | The model picker is a 980 px modal with 9 filter chips and 2 selects. It works, but it is heavy for the common "switch between my 3 favorites" case. | `ModelPicker.tsx:89-216` |

### 1.8 Visual system debt (`styles.css`)

| # | Sev | Finding | Where |
|---|-----|---------|-------|
| 47 | M | **25 distinct `em` font sizes** (0.66em to 1.65em) and no type scale. Nested `em` compounds (e.g. `.tag` 0.68em inside `.model-tags`). | throughout |
| 48 | M | **About 90 unique `padding` values** and 18 different radius declarations (3, 4, 5, 6, 8, 11, 12, 16, 18 px, 30%, 50%, 99px). There is no spacing scale. | throughout |
| 49 | M | **Status colours are hard-coded** as dark-theme rgba values and reused in light theme (`rgba(245,184,74,…)` warn, `rgba(74,222,128,…)` ok, `rgba(242,102,122,0.25)` error border). | `styles.css:164, 177, 271, 278-279, 286, 381, 591, 608-609` |
| 50 | M | Every primary button and the send button use a **purple gradient with glow**, which reads as generic "AI app". There is too much accent everywhere, so nothing stands out. | `styles.css:8, 113, 370` |
| 51 | L | Duplicate `@keyframes pulse` definitions. Mismatched indent between message body (33 px) and footer (29 px). | `styles.css:215, 697`, `styles.css:275, 280` |
| 52 | L | No `prefers-reduced-motion` handling. `fadeUp` runs on every message mount, so long chats re-animate when you switch. | `styles.css:245-246, 265` |
| 53 | L | Native window chrome plus a separate 58 px top bar wastes about 90 px of vertical space. Tauri supports a custom title bar with a drag region. | `tauri.conf.json`, `styles.css:221` |

---

## Part 2: Information architecture for v1

### 2.1 Core model: Chat mode vs Workspace mode

Make the mode **explicit, chosen when a conversation is created, visible at all times, and changeable on purpose**.

| | **Chat** | **Workspace** |
|---|---|---|
| Mental model | ChatGPT / Claude.ai: talk to a model | Cursor / Claude Code / Antigravity: an agent working in a folder |
| Bound to | nothing (optionally a *Project*: shared instructions + files) | a folder on disk (the "workspace") |
| Default tools | none. User adds Web search, Connectors (MCP) or Computer use from the **+ menu**, per chat | file and command tools always on. Connectors on by default (configurable). Computer use available from the + menu |
| Permission control | shown only if a tool that can act is enabled (Connectors with write tools, Computer use) | always visible in the composer: **Read only / Ask / Auto-edit / Full access** |
| Right panel | *Tune* (model and params), *Info* | *Files*, *Changes*, *Plan*, *Terminal*, *Tune* |
| Sidebar list | chats grouped by date (pinned on top), optional projects | workspaces (folders) as collapsible groups, each with its sessions |
| Empty state | prompt suggestions and favorite models | folder summary, git branch/status, AGENTS.md detection, task suggestions |

Rules:
- **Only two ways to get tools.** A chat gets tools only through the + menu. A workspace always has them. MCP servers no longer enable tools in every chat (this fixes #1).
- **Ctrl+N creates a new item in the current mode.** In a workspace, it creates a new session in that workspace. Ctrl+Shift+N always creates a plain chat. "Move to workspace…" / "Detach from folder" is an explicit action in the chat's `⋯` menu (fixes #2).
- **The mode switch is a segmented control at the top of the sidebar**, `[ Chat | Workspace ]`, like the Chat / Code switch in Claude desktop. It filters the sidebar list and sets what "New" creates. The active conversation's mode is also shown as a badge in the top-bar breadcrumb.
- Computer use is a **capability you enable per conversation from the + menu**, with a one-time explainer dialog (not a toast). While it is on, a persistent amber "Controlling your screen · Esc / top-left corner to stop" strip sits above the composer.

### 2.2 App shell

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│ ◧  RouterChat   Workspace ▸ routerchat ▸ "Fix MCP reconnect"  ✎     ◔ 42% · $0.18   ⋯  ◨  ─ □ ✕│  ← custom title bar (36px, drag region)
├──────────────┬───────────────────────────────────────────────────────────┬──────────────────┤
│ [Chat|Work]  │                                                           │ Files Changes    │
│ + New    ⌃N  │                    conversation column                    │ Plan Term Tune   │
│ ⌕ Search ⌃K  │                    (max 760px, centered)                  │──────────────────│
│              │                                                           │                  │
│ ▾ routerchat │                                                           │  right inspector │
│   • Fix MCP… │                                                           │  (resizable,     │
│   ◐ Add tests│                                                           │   320–560px,     │
│ ▸ thesis     │                                                           │   closed by      │
│ ▸ scripts    │                                                           │   default in     │
│              │   ┌───────────────────────────────────────────────────┐   │   Chat mode)     │
│              │   │ Plan 2/5 · Writing tests…                    ▾    │   │                  │
│              │   ├───────────────────────────────────────────────────┤   │                  │
│              │   │ Ask the agent…                                    │   │                  │
│              │   │                                                   │   │                  │
│ ─────────────│   │ +  ⛨ Ask first ▾   ◇ Sonnet 4.5 ▾  ✦ Think: med ▾  ↑│   │                  │
│ ● $12.40 left│   └───────────────────────────────────────────────────┘   │                  │
│ ⚙ Settings   │                                                           │                  │
└──────────────┴───────────────────────────────────────────────────────────┴──────────────────┘
```

**Title bar (36 px, custom, `decorations: false` plus `data-tauri-drag-region`)**
- Left: sidebar toggle (Ctrl+B), app mark.
- Center-left: **breadcrumb** `Mode ▸ Workspace/Project ▸ Title`. The title is click-to-rename (fixes #12).
- Right: **context ring plus cost** (click opens a usage popover: tokens in/out, cached, cost, context % of model, a "Compact now" button, and this chat's cost by model). Then the **`⋯` chat menu** (Rename, Pin, Export ▸ Markdown/JSON/Copy, Branch, Move to workspace / Detach, Duplicate settings, Delete). Then the **right-panel toggle** (Ctrl+Alt+B). Then the Windows caption buttons.
- Remote-control indicator (when on): a small `📱 1` device chip left of the context ring.

**Left sidebar (240 px, resizable 200–360, collapsible to 0, Ctrl+B)**
1. Mode switch `[ Chat | Workspace ]`.
2. `+ New chat` / `+ New session` (label follows the mode). In Workspace mode a split-button arrow offers "Open folder…" plus recent folders.
3. `⌕ Search` row. It opens the command palette pre-filtered to conversations (Ctrl+K).
4. List:
   - Chat mode: Pinned, Today, Yesterday, Previous 7 days, … Optional Projects (v1.1) appear above as collapsible groups.
   - Workspace mode: one collapsible group per folder (name + branch). Sessions sit inside. Each folder row has `⋯` (New session, Reveal in Explorer, Workspace settings, Remove from list).
   - Row: title (one line), plus right-aligned **status glyph**: `◐` running, `●` amber *needs approval*, `●` blue *finished, unread*, `!` error. Hover shows `⋯`. Right-click opens the same context menu. **No model avatar per row**: it is noise (the model is shown in the hover tooltip).
5. Footer: **account chip** (provider logo + remaining credit, e.g. "● $12.40"; click opens the usage page in Settings) and **Settings** (Ctrl+,). Remove the theme toggle here (it moves to the palette and Settings).

**Main column**
- Messages: max-width 760 px, centered. User messages are right-aligned bubbles. Assistant messages are plain text, full width, **no per-message header**. The model name and stats show in the footer on hover, and always on the last message.
- Agent steps in a turn collapse into a **"Worked for 1m 12s · 9 steps"** disclosure (like Claude Code / Cursor). Edits, commands and approvals inside it stay visible. Read-only steps (read, list, search) fold by default.
- Composer anchored at the bottom (section 2.4).
- An **attention bar** above the composer is the one place for transient but important state, stacked, max 2 visible: pending approval ("Agent wants to run `npm test` · Allow / Always / Deny · Ctrl+Enter / Esc"), computer-use active, "Paused after 50 steps · Continue", "Context 92% full · Compact". This replaces toasts for anything actionable (fixes #6, #34, #44).

**Right inspector (single panel, tabbed, resizable, remembers per mode)**
- Icon + label tabs across the top. Ctrl+Alt+B toggles it, and Ctrl+Alt+1…5 jumps to a tab.
- Chat mode tabs: **Tune** · **Info**. Closed by default.
- Workspace mode tabs: **Files** · **Changes** · **Plan** · **Terminal** · **Tune**. Open by default on **Changes** once the first edit happens, otherwise on **Files**.

### 2.3 Where every existing feature goes

| Feature (today) | Today's location | v1 location |
|---|---|---|
| Model picker | top-bar button, Ctrl+K modal | **Composer model chip** (popover with favorites and recents, "Browse all models…" opens the full picker). Shortcut **Ctrl+M**. Also in the palette ("Switch model") |
| Model meta (ctx, price, providers) | top-bar subtitle | model chip popover rows, plus the Tune ▸ Providers section |
| Default model | implicitly, by choosing any model | **Settings ▸ Models**. Picking a model in a chat affects only that chat. The picker has "Set as default" in the row `⋯` |
| Favorites | star in picker, chips on empty state | star in picker. Favorites are the top section of the composer model popover. Settings ▸ Models lists and reorders them |
| System prompt | top of params panel | **Tune ▸ Instructions** (top). Chat mode: also a visible "Instructions" chip in the empty-state header. Workspace: **Workspace settings ▸ Instructions** (merged with AGENTS.md) |
| Default system prompt / params | "Save as default" button | **Settings ▸ Chat defaults** (and "Save as default" stays in Tune's `⋯`) |
| Presets | params panel | renamed **Profiles** (model + instructions + params). A selector at the top of Tune. Apply from the palette ("Profile: …") and from `/profile`. Manage in Settings ▸ Chat defaults |
| Thinking / reasoning effort | composer combo | stays in composer as **Think** chip (only when the model supports it) |
| Web search | composer pill | **+ menu ▸ Web search** toggle. When on, a removable "🌐 Web" token shows in the composer |
| Temperature | composer pill + popover | **Tune ▸ Basics** only |
| All 59 params, extra body | params panel | **Tune ▸ Basics / Providers / Advanced / Raw** (section 2.6) |
| Endpoint list (pin/prefer/ignore) | inside "Provider Routing" group | **Tune ▸ Providers** (first-class section, a table) |
| Preview request / raw JSON | params panel button, message icon | **Tune ▸ Raw** ("Preview next request"). Per message: `⋯ ▸ View raw request/response` |
| Role select (as user/assistant/system) | composer, always | **Composer `⋯` ▸ "Insert message as…"** (hidden unless *Developer mode* is on in Settings ▸ General). "Respond to tool call" stays contextual on custom tool cards |
| Generate from history (▶) | send button morph | send is disabled when empty. "Continue / Regenerate" is offered in the last assistant message's actions and as the attention-bar "Continue" when paused |
| Folder open/switch/close | top-bar pill, empty-state CTA, /folder | **Sidebar (Workspace mode) ▸ + New ▸ Open folder…**, workspace group `⋯`, palette "Open folder…". The active folder shows in the breadcrumb. "Detach" lives in the chat `⋯` menu |
| Permission mode | composer pill (sometimes) | **Composer chip, always visible in Workspace mode** (and in Chat when an acting tool is on). Shift+Tab cycles modes (Claude Code convention). Default in Settings ▸ Agent |
| MCP servers | composer pill/popover, settings section | renamed **Connectors**. Per chat: **+ menu ▸ Connectors ▸** checklist of servers (status dot, tool count). Manage: **Settings ▸ Connectors** (full page). Status problems appear as an amber dot on the + button |
| Computer use | composer pill, /computer, settings | **+ menu ▸ Use my computer** (first use opens an explainer dialog). Persistent amber strip while on. Options in **Settings ▸ Computer use** |
| File tree | sidebar Files tab | **Inspector ▸ Files** (click = preview in the inspector, `@` button = mention, double-click = open externally). Sidebar keeps the session list visible |
| Plan / todos | panel above composer | **Inspector ▸ Plan** (full list) plus a **one-line plan chip** in the attention bar ("Plan 2/5 · Writing tests…", click opens Plan) |
| Diffs / undo | per tool card | per tool card, *plus* **Inspector ▸ Changes**: every file touched this session with +/- counts, per-file diff, **Undo file / Undo all / Open in editor**. A bottom bar "4 files changed · Review · Undo all" appears after a turn that edited files |
| Background commands | `command_output` tool only | **Inspector ▸ Terminal**: running and finished commands with live output and a Stop button |
| Stats (tokens/cost/speed) | under every reply (setting) | hover footer on each reply, always on the last. Chat totals in the title-bar usage popover |
| Logprobs | link under message | `⋯ ▸ Show token probabilities` (only when present) |
| Branch / edit / regenerate / copy / delete | 6 hover icons | hover shows **Copy · Regenerate · Edit · ⋯** (Branch, Raw, Logprobs, Delete with undo toast) |
| Export chat | top-bar download icon | chat `⋯` menu ▸ Export ▸ … |
| Export/import all, delete all | Settings ▸ Data | Settings ▸ Data & storage |
| API key, key info, credits | Settings top | **Settings ▸ Providers ▸ OpenRouter** (key, Test, balance, usage). Balance is also in the sidebar footer chip |
| Request headers (X-Title, Referer, extra) | Settings 2nd section | Settings ▸ Providers ▸ OpenRouter ▸ *Advanced* (collapsed) |
| Theme, font size | Settings + sidebar toggle | Settings ▸ Appearance (System/Light/Dark, accent, font size, density, code font). Palette "Toggle theme" |
| Agent: max steps, AGENTS.md, @mention attach, extra instructions | Settings ▸ Agent | Settings ▸ Agent (global). Per-workspace overrides in Workspace settings |
| Slash commands | composer `/` | unchanged, but every slash command is also a palette command. `/help` opens the palette filtered to commands (not a toast) |
| Compact | `/compact` | `/compact`, the usage popover "Compact now", and the attention bar at ≥85% context |
| Shortcuts | empty-state row | Settings ▸ Keyboard (list + rebind later). `Ctrl+/` opens a shortcuts cheat sheet |
| Remote control (new) | none | Settings ▸ Remote control (pair, devices, permissions). Title-bar device chip when active |
| Other providers (new) | none | Settings ▸ Providers (OpenRouter, OpenAI-compatible endpoint, Anthropic, local Ollama/LM Studio). The model picker groups by provider |

### 2.4 The composer

One row of **at most 4 controls plus send**. Order (left to right): `+`, [permission], model, think, then send on the right.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ [📄 spec.pdf ✕] [🖼 screen.png ✕] [🌐 Web ✕] [🔌 github ✕]                │ ← tokens row (attachments + active tools)
│ Ask anything…                                                             │
│                                                                           │
│ (+)  ⛨ Ask first ▾    ◇ Claude Sonnet 4.5 ▾   ✦ Think · Med ▾        (↑) │
└──────────────────────────────────────────────────────────────────────────┘
```

- **`+` menu** (Claude's "+" / ChatGPT's "+" pattern):
  ```
  📎 Add files or photos…          Ctrl+U
  📁 Add folder context…           (Chat mode: read-only snapshot)
  ─────────────
  🌐 Web search                    [toggle]
  🔌 Connectors              ▸     github ✓, postgres ✓, Manage…
  🖥  Use my computer              [toggle]
  ─────────────
  ⚙  Profile: Default        ▸
  ```
- **Active tools appear as removable tokens** above the text (like ChatGPT's "Search" token), so state is visible where you type.
- **Permission chip**, color-coded by risk: Read only (neutral), Ask (default, neutral with shield), Auto-edit (blue), Full access (red with filled background). Shown always in Workspace mode, and in Chat mode only when an acting tool is enabled.
- **Model chip** shows a short name only. The popover has search, *Favorites*, *Recent*, *Suggested for this task* (tools-capable models in Workspace), "Browse all models… Ctrl+Shift+M" and per-row price/context.
- **Think chip** only when the model supports reasoning: Off / Low / Medium / High / Max (map "Default" to "Auto").
- **Send** (↑) is disabled when empty. While running, it becomes **Stop (■)**. While the agent waits for approval, send is replaced by "Waiting for approval" and the attention bar has focus.
- Placeholder: "Message {model}" (Chat) or "Ask the agent to do something in {folder}" (Workspace). Hints for `@` and `/` move into a faint footer line that appears only when the composer is focused and empty.
- `⋯` (far left of send, only in Developer mode): Insert as assistant/system, Prefill, Raw tool result.

### 2.5 Command palette and keyboard

**Ctrl+K: command palette** (Cursor / Linear / Raycast style). One input, with sections:
- **Conversations** (fuzzy over titles. `>` searches message content through an index)
- **Commands** (every slash command, plus New chat, New session, Open folder, Toggle theme, Toggle inspector, Export chat, Compact, Settings sections, Pair phone…)
- **Models** (prefix `@` or type a model name: "Switch to …")
- **Files** (Workspace mode, prefix `#`: open in inspector preview)
- **Profiles** ("Profile: Coding")
- **Settings** (deep links: "Settings: Connectors")

Shortcut map (Windows; show "Ctrl" glyphs, never ⌘):

| Action | Keys |
|---|---|
| Command palette / search | Ctrl+K |
| New (current mode) | Ctrl+N |
| New plain chat | Ctrl+Shift+N |
| Open folder (new workspace session) | Ctrl+O |
| Switch model (composer popover) | Ctrl+M |
| Browse all models | Ctrl+Shift+M |
| Toggle sidebar | Ctrl+B |
| Toggle inspector | Ctrl+Alt+B |
| Inspector tab 1–5 | Ctrl+Alt+1…5 |
| Cycle permission mode | Shift+Tab (in composer) |
| Focus composer | Ctrl+L or `/` when nothing is focused |
| Stop generation | Esc (**only when the composer or message list is focused and no popover is open**) or Ctrl+. |
| Approve / deny pending action | Ctrl+Enter / Ctrl+Backspace (when attention bar shows an approval) |
| Previous / next conversation | Ctrl+Shift+[ / ] or Ctrl+Tab |
| Edit last user message | ↑ in empty composer |
| Settings | Ctrl+, |
| Shortcut cheat sheet | Ctrl+/ |
| Attach file | Ctrl+U |

Esc rule (fixes #42): popovers, menus and dialogs always consume Esc first. A shared `useDismiss()` hook handles Esc, outside clicks and focus return.

### 2.6 Tune panel (replacement for the Parameters panel)

```
TUNE                                             Profile: Default ▾   ⋯
─────────────────────────────────────────────────────────────────────
INSTRUCTIONS
┌───────────────────────────────────────────────────────────────────┐
│ You are a helpful assistant…                                       │
└───────────────────────────────────────────────────────────────────┘
BASICS                                                     3 changed
 Creativity (temperature)   ○───●──────  0.7          ↺
 Max response length        ○──────●───  8k / 64k     ↺
 Thinking                   [Auto|Off|Low|Med|High|Max]
 Response format            [Text|JSON|Schema…]
 Web search                 [  ●]  engine: Native ▾
PROVIDERS                                  12 serving · sorted by price ▾
 ┌ provider        quant  ctx   $in/$out   TTFT  tok/s  up    ───────┐
 │ ★ Anthropic      —     200k  3/15      0.9s   78    99%   Pin ⋯   │
 │   Google Vertex  —     200k  3/15      1.4s   61    98%   ⋯       │
 │   Amazon Bedrock —     200k  3/15      —      —     97%   Ignored │
 └───────────────────────────────────────────────────────────────────┘
 Fallbacks [on]   Data policy [Deny training]   ZDR [off]   Max price…
ADVANCED  (47)                                           ⌕ filter
 ▸ Sampling (top_p, top_k, penalties, seed…)
 ▸ Output (stop, logprobs, verbosity, modalities…)
 ▸ Tools (custom tools JSON, tool_choice…)
 ▸ OpenRouter (variant, fallback models, transforms…)
RAW
 ▸ Extra body JSON        ▸ Preview next request
```

Rules:
- **Default state = "Auto" (not sent)**. A parameter becomes "set" when you change it. A set value shows an accent left rule and a **↺ reset** icon, which replaces the enable checkbox (fixes #27). Unset controls render at full opacity showing the model default as placeholder text.
- **Unsupported parameters are hidden** (as today). Partially supported ones show a small amber "3/5 providers" text instead of a coloured dot with a legend (fixes #28).
- Mono JSON paths show only on hover or with Developer mode on.
- "N changed" counter per section, plus a section-level "Reset".
- Profile selector at top, with `⋯`: Save as profile…, Save as default for new chats, Reset to defaults.

### 2.7 Settings: full page, left nav

Settings opens **in the main area** (like Claude desktop, Cursor and VS Code), not as a modal. The sidebar is replaced by the settings nav. Esc or "← Back" returns. A search field at the top filters all settings by label and description.

```
← Back to app                ⌕ Search settings
───────────────────
General                      (startup mode, send key, auto-titles, developer mode, language)
Appearance                   (theme System/Light/Dark, accent, density, font size, code font, show stats)
Providers                    (OpenRouter key/test/balance/usage; + add provider; advanced headers)
Models                       (default model per mode, favorites order, title-generation model, hidden models)
Chat defaults                (default instructions, default Tune values, profiles CRUD)
Agent                        (default permission, max steps, project instructions files, @mention attach, global agent instructions, command allow/deny list)
Connectors                   (MCP: list, add, JSON import, logs, tools, auto-approve)
Computer use                 (minimize window, screenshot size, kept screenshots, settle delay, failsafe info)
Remote control               (enable, pair device QR, devices, what remote can do, notifications)
Keyboard                     (shortcut list, later: rebind)
Data & storage               (export/import, storage used, delete all, open data folder)
About                        (version, updates, licenses, logs)
```

Each page is a stack of **setting rows**: label + one-line description on the left, control on the right, max-width 720 px. Long editors (MCP form, JSON) open in a **side sheet** (420 px, slides in from the right) instead of expanding inline.

**Connectors page** (MCP):
```
Connectors                                              [Paste JSON]  [+ Add connector]
Give models extra tools (GitHub, databases, browsers…). Uses the same format as Claude Desktop/Cursor.
┌──────────────────────────────────────────────────────────────────────────────────┐
│ ● github        stdio · npx @modelcontextprotocol/server-github   23 tools   [on]│
│                 Ask before running ▾          Tools · Logs · Edit · ⋯           │
├──────────────────────────────────────────────────────────────────────────────────┤
│ ● postgres      http · https://…/mcp                               error   [on]  │
│   ⚠ connect ECONNREFUSED 127.0.0.1:5432          Retry · Logs · Edit · ⋯        │
└──────────────────────────────────────────────────────────────────────────────────┘
Default for new chats:  ( ) none  (•) Chosen per chat   Default for workspaces: [All enabled ▾]
```
"Run without asking" becomes one per-server select: **Ask before running / Run read-only tools freely / Run all freely** (fixes #31).

### 2.8 Onboarding / first run

A full-window, 4-step, skippable flow. No modal on top of the app (fixes #33).

1. **Welcome**: "RouterChat: every model, one app." Two cards preview the two modes. [Get started]
2. **Connect a provider**: OpenRouter selected by default (other providers shown as "Add later"). Key field with inline validation as you paste: ✓ Valid · "Personal key" · balance **$12.40** · free tier no. A button "Get a key ↗" opens the browser. An option "Sign in with OpenRouter (OAuth PKCE)" is a recommended v1.1 addition, so users don't have to copy-paste.
3. **Pick your default model**: 6 curated cards (Fast & cheap, Smartest, Best for coding/agents, Vision, Free, Open-weights) with price/context, plus "Browse all…". Favorites get pre-seeded with the 6.
4. **How will you use it?** `[ Just chat ]` or `[ Work in a folder → Choose folder… ]`. The second choice sets the startup mode and opens the folder. A small "You can switch any time with the Chat / Workspace toggle" note.

Then land on the right empty state. A dismissible **"Getting started" checklist** card sits in the sidebar footer for the first week: Send a message ✓ · Try a workspace · Add a connector · Pair your phone · Learn Ctrl+K.

### 2.9 Empty states

- **New chat (Chat mode)**: centered greeting ("What can I help with?"), the composer *centered in the page* (ChatGPT / Claude style; it docks to the bottom after the first message), 4 suggestion chips (one line each, no paragraphs), and a faint row "Favorites: [GPT-5] [Sonnet] [Gemini] [Free: Llama]" that **changes only this chat's model**.
- **New session (Workspace)**: header card with folder name, path, git branch and dirty-file count, "AGENTS.md found ✓ / Create with /init", and the permission mode with a one-line explanation. Below it, 4 task chips (Explain project · Find & fix a bug · Add tests · Summarize documents).
- **Inspector ▸ Changes, nothing yet**: "Edits the agent makes will appear here for review. Nothing changed yet."
- **Inspector ▸ Terminal, empty**: "Commands the agent runs show up here."
- **Connectors, none**: illustration-free card with 3 example buttons (Filesystem, GitHub, Browser) that pre-fill the form.
- **Search, no results**: "No chats match 'foo'. Search message contents with >foo".
- **No key**: the composer is replaced by a single inline card "Connect OpenRouter to start · [Add key]" (no auto-opening modal).
- **Model list failed**: inline error with Retry in the model popover, *not* a red box in the picker.

### 2.10 Agent attention and the Agents view

Antigravity's "Agent Manager" and Claude Code's background tasks show that people run several agents at once. v1 should:
- Give sidebar rows the **status glyphs** described in 2.2. The `needs-approval` state is amber and sorts the workspace group to the top.
- Send a **Windows toast notification** when an approval is needed or a long run finishes while the window is unfocused (tauri-plugin-notification). Clicking it focuses that session.
- Add a **badge on the taskbar icon** (count of sessions needing you).
- Optionally (v1.1) add an **"Agents" view** (palette or sidebar header icon): a table of all running/waiting sessions across workspaces with Approve / Stop inline. This is also the main remote-control screen.

### 2.11 Remote control

Goal: approve, monitor and message running agents from a phone on the same network or through a relay.

- **Settings ▸ Remote control**: toggle "Allow remote control". When on, show a **QR code + 6-digit pairing code** (local HTTPS/WebSocket server bound to LAN, token-based pairing; relay mode later). List paired devices (name, last seen, revoke). Scopes: *View only* / *View + approve* / *Full (send messages, start sessions)*. "Require approval on this PC for Full access actions".
- **Remote web UI** (served by the app, mobile-first) mirrors the IA: Agents list, then a session (messages + attention bar with Approve/Deny), plus a composer. No settings, no Tune.
- **Desktop indicator**: title-bar chip "📱 Pixel 9 connected". Messages sent remotely carry a small "from phone" label. An attention-bar strip shows "Remote session active · Disconnect" while a remote device is actively driving.

---

## Part 3: Visual design direction

Principles: **quiet chrome, loud content**. Neutral surfaces, one accent used sparingly (selection, focus, primary action). Colour carries meaning only (risk, status, diff). No gradients except the logo. Dense enough for developers, but with generous line-height in the reading column.

### 3.1 Tokens (paste-ready CSS)

```css
:root {
  /* ── scale knobs */
  --font-scale: 1;                 /* settings: 0.875 – 1.25 (replaces --font-size) */
  --density: 1;                    /* compact = 0.85, comfortable = 1 */

  /* ── type */
  --font-sans: "Inter Variable", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
  --font-mono: "Cascadia Code", "JetBrains Mono", Consolas, ui-monospace, monospace;
  --fs-2xs: calc(11px * var(--font-scale));  /* badges, kbd, meta */
  --fs-xs:  calc(12px * var(--font-scale));  /* captions, sidebar group labels, stats */
  --fs-sm:  calc(13px * var(--font-scale));  /* UI default: buttons, menus, sidebar rows, inputs */
  --fs-md:  calc(14px * var(--font-scale));  /* settings rows, tool cards */
  --fs-base:calc(15px * var(--font-scale));  /* message body / composer */
  --fs-lg:  calc(17px * var(--font-scale));  /* section titles, dialog titles */
  --fs-xl:  calc(20px * var(--font-scale));  /* page titles (Settings) */
  --fs-2xl: calc(26px * var(--font-scale));  /* empty-state greeting */
  --fs-3xl: calc(32px * var(--font-scale));  /* onboarding hero */
  --lh-tight: 1.25;  --lh-ui: 1.4;  --lh-body: 1.65;
  --fw-regular: 400; --fw-medium: 500; --fw-semibold: 600;
  --tracking-tight: -0.011em;  /* ≥ fs-lg */
  --tracking-caps: 0.06em;     /* uppercase group labels (fs-2xs, semibold) */

  /* ── spacing (4px grid; scaled by density for paddings, not for layout widths) */
  --sp-0: 0;    --sp-px: 1px;
  --sp-0-5: calc(2px  * var(--density));
  --sp-1:   calc(4px  * var(--density));
  --sp-1-5: calc(6px  * var(--density));
  --sp-2:   calc(8px  * var(--density));
  --sp-3:   calc(12px * var(--density));
  --sp-4:   calc(16px * var(--density));
  --sp-5:   calc(20px * var(--density));
  --sp-6:   calc(24px * var(--density));
  --sp-8:   calc(32px * var(--density));
  --sp-10:  calc(40px * var(--density));
  --sp-12:  calc(48px * var(--density));

  /* ── control sizes */
  --h-xs: calc(22px * var(--density));   /* chips, tags */
  --h-sm: calc(28px * var(--density));   /* icon buttons, composer chips, menu items */
  --h-md: calc(32px * var(--density));   /* buttons, inputs, sidebar rows */
  --h-lg: calc(40px * var(--density));   /* primary CTAs, palette input */
  --titlebar-h: 36px;

  /* ── radii */
  --r-xs: 4px;  /* tags, kbd, diff gutter */
  --r-sm: 6px;  /* buttons, inputs, menu items, rows */
  --r-md: 8px;  /* cards, tool cards, popovers */
  --r-lg: 12px; /* dialogs, composer, inspector cards */
  --r-xl: 16px; /* onboarding cards, user bubble */
  --r-full: 999px;

  /* ── layout */
  --sidebar-w: 248px;  --inspector-w: 380px;  --content-max: 760px;  --settings-max: 720px;

  /* ── motion */
  --dur-instant: 80ms;  --dur-fast: 140ms;  --dur-base: 200ms;  --dur-slow: 320ms;
  --ease-standard: cubic-bezier(0.2, 0, 0, 1);
  --ease-out: cubic-bezier(0.16, 1, 0.3, 1);     /* enter */
  --ease-in: cubic-bezier(0.4, 0, 1, 1);          /* exit */

  /* ── z-index */
  --z-sticky: 10; --z-dropdown: 30; --z-sheet: 40; --z-dialog: 50; --z-palette: 60; --z-toast: 70; --z-tooltip: 80;
}

/* ── LIGHT (warm-neutral, Claude-like calm) */
:root, :root[data-theme="light"] {
  color-scheme: light;
  --bg-app:        #f7f7f5;  /* window / main */
  --bg-sidebar:    #efefec;
  --bg-surface:    #ffffff;  /* composer, cards, inputs */
  --bg-raised:     #ffffff;  /* popovers, dialogs (+ shadow) */
  --bg-sunken:     #f1f1ee;  /* code, tool output, wells */
  --bg-hover:      rgba(20, 20, 15, 0.05);
  --bg-active:     rgba(20, 20, 15, 0.08);
  --bg-selected:   rgba(20, 20, 15, 0.07);
  --border-subtle: rgba(20, 20, 15, 0.06);
  --border:        rgba(20, 20, 15, 0.10);
  --border-strong: rgba(20, 20, 15, 0.18);
  --text-1: #1b1b18;  --text-2: #5c5c55;  --text-3: #8b8b83;  --text-disabled: #b4b4ad;
  --accent: #5b5bd6;  --accent-hover: #4c4cc4;  --accent-fg: #ffffff;
  --accent-soft: rgba(91, 91, 214, 0.10);  --accent-border: rgba(91, 91, 214, 0.35);
  --focus-ring: 0 0 0 2px var(--bg-app), 0 0 0 4px rgba(91, 91, 214, 0.55);
  --user-bubble: #ebebe6;
  /* semantic: fg / bg / border */
  --ok: #1f8a4c;     --ok-bg: rgba(31, 138, 76, 0.10);    --ok-border: rgba(31, 138, 76, 0.30);
  --warn: #b26b00;   --warn-bg: rgba(214, 140, 0, 0.12);  --warn-border: rgba(214, 140, 0, 0.40);
  --danger: #c8333f; --danger-bg: rgba(200, 51, 63, 0.09); --danger-border: rgba(200, 51, 63, 0.35);
  --info: #2f6fd6;   --info-bg: rgba(47, 111, 214, 0.10); --info-border: rgba(47, 111, 214, 0.35);
  --diff-add-bg: rgba(31, 138, 76, 0.12);  --diff-del-bg: rgba(200, 51, 63, 0.10);
  --shadow-sm: 0 1px 2px rgba(20, 20, 15, 0.06);
  --shadow-md: 0 4px 16px rgba(20, 20, 15, 0.08), 0 1px 3px rgba(20, 20, 15, 0.06);
  --shadow-lg: 0 16px 48px rgba(20, 20, 15, 0.16), 0 2px 6px rgba(20, 20, 15, 0.08);
  --scrim: rgba(20, 20, 15, 0.32);
}

/* ── DARK (neutral graphite, not blue-black) */
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg-app:        #161616;
  --bg-sidebar:    #111111;
  --bg-surface:    #1e1e1e;
  --bg-raised:     #252525;
  --bg-sunken:     #121212;
  --bg-hover:      rgba(255, 255, 255, 0.05);
  --bg-active:     rgba(255, 255, 255, 0.08);
  --bg-selected:   rgba(255, 255, 255, 0.07);
  --border-subtle: rgba(255, 255, 255, 0.06);
  --border:        rgba(255, 255, 255, 0.10);
  --border-strong: rgba(255, 255, 255, 0.18);
  --text-1: #ececea;  --text-2: #a5a5a0;  --text-3: #74746f;  --text-disabled: #55554f;
  --accent: #8b8cf5;  --accent-hover: #9e9ff8;  --accent-fg: #0f0f1a;
  --accent-soft: rgba(139, 140, 245, 0.14);  --accent-border: rgba(139, 140, 245, 0.40);
  --focus-ring: 0 0 0 2px var(--bg-app), 0 0 0 4px rgba(139, 140, 245, 0.65);
  --user-bubble: #2a2a2a;
  --ok: #4cc27f;     --ok-bg: rgba(76, 194, 127, 0.12);   --ok-border: rgba(76, 194, 127, 0.35);
  --warn: #f0b545;   --warn-bg: rgba(240, 181, 69, 0.12); --warn-border: rgba(240, 181, 69, 0.40);
  --danger: #f2707b; --danger-bg: rgba(242, 112, 123, 0.12); --danger-border: rgba(242, 112, 123, 0.38);
  --info: #6aa5ff;   --info-bg: rgba(106, 165, 255, 0.12); --info-border: rgba(106, 165, 255, 0.38);
  --diff-add-bg: rgba(76, 194, 127, 0.14);  --diff-del-bg: rgba(242, 112, 123, 0.13);
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.4);
  --shadow-md: 0 6px 20px rgba(0, 0, 0, 0.45), 0 1px 3px rgba(0, 0, 0, 0.4);
  --shadow-lg: 0 20px 60px rgba(0, 0, 0, 0.6), 0 2px 8px rgba(0, 0, 0, 0.4);
  --scrim: rgba(0, 0, 0, 0.55);
}

/* "System" theme: set data-theme from matchMedia('(prefers-color-scheme: dark)') in JS and listen for changes. */
:root[data-density="compact"] { --density: 0.85; }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 1ms !important; transition-duration: 1ms !important; }
}
```

Optional user accents (Settings ▸ Appearance): Indigo (default), Blue `#3b82f6`, Teal `#14b8a6`, Orange `#e8772e` (Claude-ish), Pink `#e0529c`. Only `--accent*` changes.

### 3.2 Usage rules

- **Primary button**: solid `--accent`, `--accent-fg` text, `--h-md`, `--r-sm`, no gradient, no glow. Use one per view at most.
- **Secondary**: `--bg-surface` + `--border`. **Ghost**: transparent, `--bg-hover` on hover. **Danger**: `--danger` text, solid only in the confirm dialog.
- **Composer chips** (permission, model, think): `--h-sm`, `--r-full`, ghost by default with `--text-2`. On hover, `--bg-hover`. Risk colours apply only to the permission chip: Full access = `--danger-bg` + `--danger`. Auto-edit = `--info-bg` + `--info`.
- **Sidebar rows**: `--h-md`, `--fs-sm`, `--r-sm`, selected row = `--bg-selected` + `--text-1` (no coloured bar). Group labels `--fs-2xs`, caps, `--text-3`.
- **Status glyphs**: running = 12 px spinner `--text-2`. Needs you = 8 px `--warn` dot with a pulse (respecting reduced motion). Unread = 8 px `--info` dot. Error = `--danger` "!".
- **Focus**: `box-shadow: var(--focus-ring)` on `:focus-visible` for every interactive element.
- **Text**: messages `--fs-base`/`--lh-body`. UI chrome `--fs-sm`/`--lh-ui`. Never more than 3 sizes in one component.
- **Icons**: 16 px in chrome, 14 px in chips and tool cards, 1.5 px stroke, `currentColor`. One icon set (keep the custom one, but normalize stroke widths).
- **Code / tool output**: `--bg-sunken`, `--font-mono` at `--fs-xs`, `--r-md`, max-height 320 px with a "Show all" button (not an inner scrollbar for short overflows).
- **Toasts** only for non-actionable confirmations ("Copied", "Chat deleted · Undo"). Bottom-center, stacked queue (max 3), 4 s, `aria-live="polite"`, with an optional single action.

### 3.3 Density and layout

- Comfortable (default): row height 32 px, sidebar 248 px, inspector 380 px.
- Compact: `--density: 0.85`, so rows are about 27 px, which matches Cursor/VS Code density.
- Breakpoints (window width): **≥ 1280** sidebar + content + inspector. **1024–1279** inspector overlays as a sheet when opened. **< 1024** sidebar collapses to a 48 px icon rail (new, search, mode, settings), and the inspector is a full-height overlay. Raise the Tauri `minWidth` concern: at 960 px nothing may be docked except the sidebar.
- The reading column never goes below 520 px. Panels yield first.

### 3.4 Motion

| Element | Enter | Exit |
|---|---|---|
| Popover / menu | opacity 0→1, translateY(4px)→0, scale .98→1, `--dur-fast` `--ease-out` | opacity, `--dur-instant` `--ease-in` |
| Dialog / palette | scrim fade `--dur-base`. Panel scale .97→1 + fade `--dur-base` `--ease-out` | `--dur-fast` |
| Side sheet / inspector open | translateX(16px)→0 + fade, `--dur-base` | `--dur-fast` |
| Sidebar collapse | width transition `--dur-base` `--ease-standard` | same |
| New message | **only the newest** message fades in (`--dur-base`). No animation on chat switch or initial render (fixes #52) | — |
| Streaming caret | 1 px accent bar blinking at 1 s, removed on finish | — |
| Thinking label | shimmer on "Thinking…" (keep) | — |
| Status pulse | 1.6 s ease-in-out opacity 1→.35 | — |

Never animate layout height for streaming text. Rely on scroll anchoring (`overflow-anchor`) and the existing stick-to-bottom logic.

---

## Part 4: Screen wireframes

### 4.1 First run: step 2 of 4 (Connect a provider)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                                                            ● ● ○ ○   Skip    │
│                                                                              │
│                    Connect OpenRouter                                        │
│                    One key gives you 300+ models from every major lab.       │
│                                                                              │
│                    API key                                                   │
│                    ┌──────────────────────────────────────────────┐ [👁]     │
│                    │ sk-or-v1-••••••••••••••••••••••••••••3f2a     │          │
│                    └──────────────────────────────────────────────┘          │
│                    ✓ Valid key · "laptop" · Balance $12.40 · no free-tier    │
│                                                                              │
│                    Get a key at openrouter.ai ↗     Stored only on this PC   │
│                                                                              │
│                    Other providers (OpenAI-compatible, Anthropic, Ollama)    │
│                    can be added later in Settings ▸ Providers.               │
│                                                                              │
│                                               [ Back ]   [ Continue → ]      │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 4.2 Chat mode: new chat (empty)

```
┌ ◧ RouterChat   Chat ▸ New chat                                        ⋯  ◨ ─□✕┐
├──────────────┬─────────────────────────────────────────────────────────────────┤
│[Chat|Work]   │                                                                 │
│+ New chat ⌃N │                                                                 │
│⌕ Search   ⌃K │                    What can I help with?                        │
│              │                                                                 │
│PINNED        │   ┌─────────────────────────────────────────────────────────┐   │
│  Trip plan   │   │ Message GPT-5…                                           │   │
│TODAY         │   │                                                          │   │
│  Rust lifeti…│   │ (+)   ◇ GPT-5 ▾   ✦ Think · Auto ▾                   (↑) │   │
│  Regex help ●│   └─────────────────────────────────────────────────────────┘   │
│YESTERDAY     │    [Explain a concept] [Write code] [Brainstorm] [Compare]      │
│  Thesis outl…│                                                                 │
│              │    Favorites: ◇ GPT-5  ◇ Sonnet 4.5  ◇ Gemini 2.5  ◇ Llama free  │
│              │                                                                 │
│──────────────│                                                                 │
│● $12.40      │                                                                 │
│⚙ Settings    │                                                                 │
└──────────────┴─────────────────────────────────────────────────────────────────┘
```

### 4.3 Chat mode: conversation with web search and Tune open

```
┌ ◧ RouterChat   Chat ▸ "Best SQLite for analytics"  ✎        ◔ 8% · $0.012  ⋯  ◨ ─□✕┐
├──────────────┬───────────────────────────────────────────────┬────────────────────┤
│ …            │                   ┌──────────────────────────┐ │ Tune   Info        │
│              │                   │ Compare SQLite, DuckDB…  │ │ Profile: Default ▾ │
│              │                   └──────────────────────────┘ │ INSTRUCTIONS       │
│              │                                                │ ┌────────────────┐ │
│              │  ▸ Thought for 6s                              │ │ Be concise…    │ │
│              │  Here's a comparison…                          │ └────────────────┘ │
│              │  | Engine | Best for | …                       │ BASICS   1 changed │
│              │                                                │ Creativity  0.7 ↺  │
│              │  [1 duckdb.org] [2 sqlite.org] [3 …]           │ Max length  Auto   │
│              │  ⎘  ↻  ✎  ⋯             GPT-5 · 1.2k tok · $.004│ Thinking   Auto    │
│              │                                                │ PROVIDERS  ▸       │
│              │ ┌────────────────────────────────────────────┐ │ ADVANCED (47) ▸    │
│              │ │ [🌐 Web ✕]                                  │ │ RAW ▸              │
│              │ │ Reply…                                      │ │                    │
│              │ │ (+)  ◇ GPT-5 ▾  ✦ Think · Auto ▾        (↑) │ │                    │
│              │ └────────────────────────────────────────────┘ │                    │
└──────────────┴───────────────────────────────────────────────┴────────────────────┘
```

### 4.4 Workspace mode: agent running, approval pending, Changes open

```
┌ ◧ RouterChat   Workspace ▸ routerchat (main ±3) ▸ "Fix MCP reconnect" ✎   ◔ 41% · $0.21  ⋯  ◨ ─□✕┐
├──────────────┬──────────────────────────────────────────────────┬─────────────────────────────┤
│[Chat|Work]   │  ┌──────────────────────────────────────┐        │ Files [Changes] Plan Term Tune│
│+ New session │  │ MCP servers don't reconnect after…   │        │ 3 files · +48 −12  Undo all │
│⌕ Search      │  └──────────────────────────────────────┘        │ ─────────────────────────── │
│              │  ▾ Worked for 1m 12s · 9 steps                   │ ▸ src/mcp.ts       +31 −6 ↶ │
│▾ routerchat  │    ✓ Read src/mcp.ts                             │ ▾ src/App.tsx      +15 −6 ↶ │
│  ● Fix MCP r…│    ✓ Searched "mcp_status" · 4 results           │   @@ 281,7 @@               │
│  ◐ Add tests │    ✓ Edited src/mcp.ts            +31 −6   ↶     │ - if (!st.alive) …          │
│  ✓ Refactor  │    ✓ Edited src/App.tsx           +15 −6   ↶     │ + if (!st.alive) { retry…   │
│▸ thesis      │    ⛨ Run `npm test`                  waiting     │ ▸ src-tauri/src/mcp.rs +2 −0│
│▸ scripts     │                                                  │                             │
│              │  I updated the reconnect logic… now running the  │                             │
│              │  tests to confirm.                               │                             │
│              │ ┌──────────────────────────────────────────────┐ │                             │
│              │ │⛨ Run command: npm test   (in routerchat/)    │ │                             │
│              │ │  [Allow ⌃↵] [Always allow npm] [Deny ⌃⌫]      │ │  ← attention bar            │
│              │ ├──────────────────────────────────────────────┤ │                             │
│              │ │ Plan 3/5 · Verify with tests             ▾   │ │                             │
│              │ ├──────────────────────────────────────────────┤ │                             │
│──────────────│ │ Waiting for your approval…                   │ │                             │
│● $12.19      │ │ (+) ⛨ Ask first ▾  ◇ Sonnet 4.5 ▾  ✦ Med ▾ (■)│ │                             │
│⚙ Settings    │ └──────────────────────────────────────────────┘ │                             │
└──────────────┴──────────────────────────────────────────────────┴─────────────────────────────┘
```
Notes: the sidebar's amber `●` on "Fix MCP r…" shows *needs you*, and `◐` on "Add tests" shows another agent running in the background. Inline tool rows are single-line, and clicking one expands its detail (diff, output). The approval appears **both** in-stream (row marked ⛨) and in the attention bar (actionable, keyboard-reachable).

### 4.5 Workspace: new session (empty)

```
                 ┌────────────────────────────────────────────────────────┐
                 │ 📁 routerchat        C:\Users\…\GitHub\RouterChat        │
                 │ ⎇ main · 3 changed files · AGENTS.md ✓                    │
                 │ ⛨ Ask first: reads freely, asks before edits & commands   │
                 └────────────────────────────────────────────────────────┘
                 ┌────────────────────────────────────────────────────────┐
                 │ Ask the agent to do something in routerchat…            │
                 │ (+)  ⛨ Ask first ▾   ◇ Sonnet 4.5 ▾   ✦ Med ▾       (↑) │
                 └────────────────────────────────────────────────────────┘
                 [Explain this project] [Find & fix a bug] [Add tests] [/review]
```

### 4.6 Model popover (composer) and the full picker

```
 ┌──────────────────────────────────────────────┐
 │ ⌕ Search models…                              │
 │ FAVORITES                                     │
 │ ✓ Claude Sonnet 4.5     200k  $3/$15   ★      │
 │   GPT-5                 400k  $1.25/$10 ★     │
 │   Gemini 2.5 Pro        1M    $1.25/$10 ★     │
 │ RECENT                                        │
 │   DeepSeek V3.2         128k  $0.27/$0.40     │
 │ ───────────────────────────────────────────── │
 │ Browse all 340 models…            Ctrl+Shift+M│
 └──────────────────────────────────────────────┘
```
Full picker (modal, 960 px): left column of facets (Provider/author, Capabilities: tools, vision, reasoning, image out, structured, free; Price slider; Context min). Right side is a results table with sortable columns (Name, Context, $ in, $ out, Released). A details pane on selection shows description, supported params and endpoints, with "Use in this chat" and "Set as default" buttons.

### 4.7 Command palette

```
 ┌──────────────────────────────────────────────────────────────┐
 │ ⌕ mcp                                                         │
 │ COMMANDS                                                      │
 │   🔌 Settings: Connectors                                     │
 │   🔌 Toggle connectors for this chat                          │
 │ CONVERSATIONS                                                 │
 │   Fix MCP reconnect             routerchat · 2m ago            │
 │   MCP server for Postgres       Chat · yesterday               │
 │ ↑↓ navigate · ↵ open · Ctrl+↵ open in new window · > search content│
 └──────────────────────────────────────────────────────────────┘
```

### 4.8 Settings (full page)

```
┌ ◧ RouterChat   Settings                                                           ─□✕┐
├───────────────────┬──────────────────────────────────────────────────────────────────┤
│ ← Back            │  Providers                                                        │
│ ⌕ Search settings │  Connect model providers. OpenRouter gives access to 300+ models. │
│                   │                                                                   │
│ General           │  ┌───────────────────────────────────────────────────────────┐    │
│ Appearance        │  │ ◉ OpenRouter                         Connected · $12.40    │    │
│▌Providers         │  │   Key  sk-or-v1-••••3f2a   [Change] [Test] [Usage ↗]        │    │
│ Models            │  │   Today $0.31 · Week $4.12 · Month $9.80 · Limit none       │    │
│ Chat defaults     │  │   ▸ Advanced: X-Title, HTTP-Referer, extra headers          │    │
│ Agent             │  └───────────────────────────────────────────────────────────┘    │
│ Connectors        │  [+ Add provider]  OpenAI-compatible · Anthropic · Ollama · LM St.│
│ Computer use      │                                                                   │
│ Remote control    │                                                                   │
│ Keyboard          │                                                                   │
│ Data & storage    │                                                                   │
│ About             │                                                                   │
└───────────────────┴──────────────────────────────────────────────────────────────────┘
```

### 4.9 Remote control

```
 Remote control                                                         [ on ]
 Monitor agents, approve actions and send messages from your phone.
 ┌───────────────┐   1. Open the camera on your phone and scan.
 │ ▄▄▄ ▄ ▄▄▄     │   2. Or open https://192.168.1.20:47821 and enter 418 207
 │ █ █ ▀▄ █ █    │   Code expires in 4:52 · [New code]
 │ ▀▀▀ ▀ ▀▀▀     │
 └───────────────┘
 Paired devices
  📱 Pixel 9       View + approve ▾     last seen now        [Revoke]
 Options
  Notify phone when approval needed       [on]
  Allow starting new sessions remotely    [off]
  Full-access actions still need PC confirm [on]
```

### 4.10 Computer-use explainer (first enable)

```
 ┌───────────────────────────────────────────────────────────┐
 │ 🖥  Let the model use your computer?                        │
 │ It will see screenshots and move the mouse / type.          │
 │ • It asks before each action unless you pick Full access.   │
 │ • RouterChat minimizes while it works and returns to ask.   │
 │ • To stop instantly: press Esc in RouterChat or move the    │
 │   mouse to the top-left corner of the screen.               │
 │ [ ] Don't show again           [Cancel]  [Turn on for chat] │
 └───────────────────────────────────────────────────────────┘
```

---

## Part 5: Implementation notes (UI-facing)

1. **Split `App.tsx` along the new IA.** Suggested folders: `shell/` (TitleBar, Sidebar, Inspector, AttentionBar, CommandPalette, Toasts), `chat/` (MessageList, Message, ToolRow, TurnGroup, Composer, PlusMenu, ModelChip, PermissionChip), `inspector/` (Files, Changes, Plan, Terminal, Tune), `settings/` (one file per page), `onboarding/`. Move state into a small store (`zustand`, about 1 KB, or a hand-rolled `useSyncExternalStore` store) with slices: `conversations`, `runs` (streaming/approvals/status per conversation), `settings`, `catalog`, `mcp`, `ui` (panels, palette, toasts). Components subscribe to slices, so a token stream re-renders only the active message, not the sidebar.
2. **Shared primitives** replace ad-hoc classes: `Button`, `IconButton`, `Chip`, `Menu` (keyboard nav, Esc, outside click, focus return), `Popover`, `Dialog`, `Sheet`, `Tabs`, `SettingRow`, `Switch`, `Segmented`, `Tooltip`, `Kbd`, `StatusDot`. This is where the Esc bug (#42) and the accessibility issues (#45) get fixed once.
3. **Performance UX**: virtualize the message list once it passes about 100 rows (`@tanstack/react-virtual` or a small custom windowing). Memoize Markdown per message and keep the existing 33 ms flush. Move persistence to per-conversation keys (or SQLite on the Rust side) so saving no longer serializes all chats. Index message text in a worker for `>` search. None of this changes the IA, but it is what makes the UI feel instant.
4. **Migration**: map `Conversation.workspace` to Workspace mode and everything else to Chat. Chats that relied on global MCP become Chat with `connectors: [all enabled]` so behavior is preserved, plus a one-time "What's new" note explaining the change.
5. **Tauri**: `decorations: false` + `data-tauri-drag-region` title bar with custom caption buttons (Windows snap layouts need `tauri-plugin-decorum` or careful hit-testing; alternatively keep native decorations and use `titleBarStyle`-like overlay). Use `tauri-plugin-notification` for approvals, and the taskbar overlay icon for the needs-you count.

### Priority order

1. Explicit Chat/Workspace mode, + menu, composer reduced to ≤4 controls, permission chip always visible in Workspace (#1–5, #18–20).
2. Attention bar and sidebar status glyphs, Esc fix, notifications (#34, #42, #44).
3. Settings as a full page with nav; onboarding flow (#29–33).
4. Tune panel (Instructions / Basics / Providers / Advanced / Raw), closed by default (#8, #25–28).
5. Inspector: Files preview, Changes review, Plan, Terminal (#13, #14, #23, #39).
6. Command palette + shortcut remap (#15, #43).
7. Token-based restyle (Part 3) (#47–53).
8. Remote control (2.11) on top of the `runs` store and attention model.
