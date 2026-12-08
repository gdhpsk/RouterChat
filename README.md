# RouterChat

A Tauri 2 + React desktop app for chatting with any model on [OpenRouter](https://openrouter.ai), with every request parameter under your control.

## Features

- **Any model**: live model list (search, filter by modality/tools/reasoning/free, sort by price/context/newest, favorites) or type any model id.
- **Every parameter**, each with an on/off toggle so only what you enable is sent:
  - Sampling: temperature, top_p, top_k, min_p, top_a, frequency/presence/repetition penalty, seed, logit_bias
  - Output: max_tokens, stop, verbosity, logprobs/top_logprobs, modalities, image_config
  - Reasoning: enabled, effort (xhigh…none), max_tokens, exclude
  - Structured output: response_format (json_object / json_schema templates)
  - Tools: tools JSON, tool_choice, parallel_tool_calls (tool calls render in chat; reply with a tool result)
  - Provider routing: **service_tier** (auto/default/flex/priority/scale or custom), sort, order, only, ignore, allow_fallbacks, require_parameters, data_collection, zdr, quantizations, throughput/latency preferences, max_price
  - Plugins: web search (engine, max_results, search_prompt), web_search_options, PDF file-parser engine, response-healing
  - OpenRouter: model variant suffix (:online, :nitro, :floor, :exacto, :thinking…), fallback models, transforms, user, usage, stream, debug echo
  - **Extra body**: raw JSON deep-merged last, so any parameter (current or future) can be sent. `null` removes a key.
  - Controls are searchable dropdowns fed by live OpenRouter data: providers for the selected model (with their routing tags, quantization, limits, prices and uptime), all providers, the model list (for fallbacks), quantizations offered, and tool names from your Tools JSON.
  - A "Providers serving this model" card lets you Pin / Prefer / Ignore an endpoint in one click.
  - A dot per parameter shows support across the model's providers (all / some / none); unsupported ones are hidden by default, and provider lists that can't serve the model are flagged.
- Quick controls on the message box for thinking effort, web search and temperature.
- Per-chat parameters and system prompt, presets, "save as default", and a **request preview** of the exact JSON body.
- Streaming with reasoning display, Markdown + syntax highlighting + LaTeX, tables, web citations, generated images, logprob heatmap.
- Per-message stats: provider, tokens (prompt/completion/reasoning/cached), cost, TTFT, tokens/sec; per-chat totals and context meter.
- Edit & resend, regenerate, branch a chat from any message, delete, role picker (user/assistant prefill/system), raw request/response view.
- Attach images, PDFs, audio and text/code files (picker, paste, or drag & drop).
- Multiple concurrent chats, search, pin, rename (double-click), export (Markdown/JSON), import, light/dark theme.

Shortcuts: `Ctrl+K` model picker · `Ctrl+B` parameters panel · `Ctrl+N` new chat · `Esc` stop generating.

## Agent harness (work in a folder)

Click **Open folder** in the top bar (or `/folder`). The model then gets local tools that run on your PC through the Rust backend:

| Tool | What it does |
|---|---|
| `list_directory`, `find_files`, `search_text` | Tree listing, glob search, regex content search (respect `.gitignore`) |
| `read_file` | Text with line numbers, plus text extraction from **PDF** (per page), **Word**, **PowerPoint** (with notes), **Excel/ODS** (CSV per sheet) and **Jupyter** notebooks |
| `view_image` | Sends an image to the model so it can look at it |
| `file_info` | Size, type, dates, PDF page count, spreadsheet sheets… |
| `write_file`, `edit_file`, `delete_path`, `move_path`, `make_directory` | File changes, shown as diffs, each with **Undo** (deletes are backed up first) |
| `run_command` | PowerShell/sh commands with timeout; `background: true` for dev servers, then `command_output` / `kill_command` |
| `fetch_url` | Web page → readable text, PDFs, images |
| `todo_write` | A live plan shown above the message box |

**Permission modes** (per chat, in the message box): *Read only*, *Ask first* (default: asks before edits and commands), *Auto-edit* (asks only before commands), *Full access*. Paths outside the folder always need approval unless in Full access. "Always allow" remembers a tool for that chat.

Also: `AGENTS.md` / `CLAUDE.md` / `.cursorrules` in the folder are loaded as project instructions; `@file` mentions autocomplete and attach the file; a **Files** tab in the sidebar shows the folder tree; slash commands `/compact /clear /new /init /review /summarize /folder /mode /computer /mcp /model /params /cost /help`; Stop (Esc) cancels the model, pending approvals and running commands.

## MCP servers

Settings → **MCP servers** (or the **MCP** button under the message box, or `/mcp`). Add a server by hand — a local command (stdio: `npx`, `uvx`, `node`, `python`…, with arguments, env vars and working directory) or a remote **Streamable HTTP** URL with headers — or paste the `mcpServers` JSON from a server's README / Claude Desktop / Cursor / VS Code.

- Enabled servers connect in the background; each shows its status, tools, logs (stderr) and errors, with Reconnect / Edit / Remove. Servers that crash or change their tool list are picked up automatically.
- Their tools join the agent loop as `mcp__<server>__<tool>` in every chat (folder or not); the MCP button turns them off for one chat.
- Approvals follow the chat's permission mode: tools the server marks read-only run freely; others ask first, unless the server has **Run without asking** or the chat is in Full access. Read-only mode offers only read-only tools.
- Server `instructions` are added to the system prompt; image results are shown to the model.

## Computer use

Turn on **Computer** under the message box (or `/computer`) and the model gets a `computer` tool to see and drive the Windows desktop: screenshots (with the mouse pointer), zoom into a region, left/right/middle/double/triple click (optionally holding keys), move, drag, mouse down/up, scroll, type text (any Unicode), key combos (`ctrl+s`, `win+r`, `alt+tab`…), hold keys and wait. Every action returns a fresh screenshot. Multi-monitor and high-DPI displays are handled (coordinates are in the scaled screenshot and mapped to physical pixels).

- In every mode except Full access, each click/keystroke asks first (screenshots don't); "Always allow screen control" skips that for the chat. Read-only mode allows only looking.
- **Emergency stop:** move the mouse into the top-left corner of the screen; the next action is refused and the turn ends. Esc / Stop in the app also works.
- RouterChat minimizes itself while the model works (so it isn't in the screenshots) and comes back to ask for approval and when the turn ends.
- Settings → Computer use: screenshot size (default 1280 px wide), how many recent screenshots stay in context (older ones are dropped to save tokens), and the delay before each follow-up screenshot.

## Develop

Prereqs: Node 18+, Rust (stable, MSVC on Windows), WebView2 (preinstalled on Windows 11).

```powershell
npm install
npm run tauri dev
```

## Build installers

```powershell
npm run tauri build
```

Installers land in `src-tauri/target/release/bundle/` (`nsis/*.exe`, `msi/*.msi`).

> If the project sits in a very deep folder on Windows and the build fails with `LNK1104`, set a short target dir first: `$env:CARGO_TARGET_DIR = "C:\rc-target"`.

## Data

The API key and settings are stored in the app's local WebView storage; chats are stored in IndexedDB. Nothing is sent anywhere except OpenRouter.
