// User slash commands (S, W10): Markdown files in `<workspace>\.routerchat\commands\*.md` and
// `%APPDATA%\RouterChat\commands\*.md`. Optional front matter: description, argument-hint, model. The body is sent as a
// prompt with $ARGUMENTS (or {{args}}) replaced by the text after the command. Workspace commands win over global ones;
// names already registered by the app (e.g. /model, /review) are skipped.
import { findSlash, registerCommand, type CommandDef } from "../ui/registry/commands";
import { convStore, uiStore } from "../state/stores";
import { EngineError } from "../core/engine";
import { getConv, samePath, type Runtime } from "./runtime";

export interface UserCommand {
  name: string;
  description: string;
  argumentHint?: string;
  model?: string;
  body: string;
  scope: "workspace" | "global";
  file: string;
}

const NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,40}$/;
const WS_DIR = ".routerchat/commands";

/** Splits optional `---` front matter (simple `key: value` lines) from the body. */
export function parseCommandFile(name: string, text: string, scope: UserCommand["scope"], file: string): UserCommand | null {
  const clean = name.replace(/\.md$/i, "").replace(/[\\/]+/g, ".").toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  if (!NAME_RE.test(clean)) return null;
  let body = text.replace(/^\uFEFF/, "");
  const meta: Record<string, string> = {};
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line);
      if (m) meta[m[1].toLowerCase()] = m[2].trim().replace(/^["']|["']$/g, "");
    }
    body = body.slice(fm[0].length);
  }
  body = body.trim();
  if (!body) return null;
  const firstLine = body.split(/\r?\n/)[0].replace(/^#+\s*/, "").trim();
  const cmd: UserCommand = { name: clean, description: (meta.description || firstLine).slice(0, 120), body, scope, file };
  if (meta["argument-hint"]) cmd.argumentHint = meta["argument-hint"];
  if (meta.model) cmd.model = meta.model;
  return cmd;
}

/** Fills the body with the command's argument text. */
export function expandCommand(cmd: UserCommand, arg: string): string {
  const a = arg.trim();
  if (/\$ARGUMENTS|\{\{\s*args\s*\}\}/.test(cmd.body)) return cmd.body.replace(/\$ARGUMENTS|\{\{\s*args\s*\}\}/g, a);
  return a ? `${cmd.body}\n\n${a}` : cmd.body;
}

interface ToolText {
  text: string;
}

async function loadDir(rt: Runtime, root: string, rel: string | null, scope: UserCommand["scope"]): Promise<UserCommand[]> {
  let listing: ToolText;
  try {
    listing = await rt.call<ToolText>("find_files", { root, pattern: "*.md", path: rel, allowOutside: scope === "global" });
  } catch {
    return [];
  }
  const files = String(listing?.text ?? "")
    .split(/\r?\n/)
    .slice(1)
    .map((l) => /^(.*?)\s{2}\(.*\)$/.exec(l)?.[1]?.trim())
    .filter((p): p is string => !!p && /\.md$/i.test(p))
    .slice(0, 100);
  const out: UserCommand[] = [];
  for (const f of files) {
    try {
      const p = await rt.call<{ kind: string; text?: string | null }>("file_preview", { root, path: f, maxBytes: 64 * 1024, pages: null });
      if (p?.kind !== "text" || typeof p.text !== "string") continue;
      const base = rel ? f.replace(/\\/g, "/").replace(new RegExp(`^${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?`, "i"), "") : f;
      const cmd = parseCommandFile(base, p.text, scope, f);
      if (cmd) out.push(cmd);
    } catch {
      /* unreadable: skip */
    }
  }
  return out;
}

function parentDir(p: string): string {
  return p.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
}

export function startUserCommands(rt: Runtime): () => void {
  let global: UserCommand[] = [];
  let ws: UserCommand[] = [];
  let wsRoot: string | null = null;
  let unregs: (() => void)[] = [];
  let disposed = false;
  let gen = 0;

  const apply = () => {
    for (const u of unregs.splice(0)) u();
    if (disposed) return;
    const merged = new Map<string, UserCommand>();
    for (const c of global) merged.set(c.name, c);
    for (const c of ws) merged.set(c.name, c);
    for (const c of merged.values()) {
      if (findSlash(c.name)) continue;
      const def: CommandDef = {
        id: `usercmd.${c.name}`,
        title: `/${c.name} — ${c.description}`,
        section: "Prompts",
        keywords: ["command", c.scope],
        run: async (ctx, arg) => {
          const id = ctx.activeConvId;
          if (!id || !getConv(id)) throw new EngineError("not_found", "Open a conversation first.");
          await rt.api.send(id, { text: expandCommand(c, arg ?? ""), ...(c.model ? { model: c.model } : {}) });
        },
        slash: { name: c.name, hint: c.description, ...(c.argumentHint ? { args: c.argumentHint } : {}), remoteSafe: true, ...(c.scope === "workspace" ? { modes: ["workspace" as const] } : {}) },
      };
      try {
        unregs.push(registerCommand(def));
      } catch {
        /* name clash registered meanwhile: skip */
      }
    }
  };

  const loadWorkspace = async (root: string | null) => {
    const my = ++gen;
    const list = root ? await loadDir(rt, root, WS_DIR, "workspace") : [];
    if (my !== gen || disposed) return;
    ws = list;
    apply();
  };

  const activeWorkspace = (): string | null => {
    const id = uiStore.get().activeId;
    const c = id ? convStore.get().byId[id] : undefined;
    return c?.mode === "workspace" && c.workspace ? c.workspace : null;
  };

  const check = () => {
    const root = activeWorkspace();
    if (samePath(root, wsRoot) && (root === null) === (wsRoot === null)) return;
    wsRoot = root;
    void loadWorkspace(root);
  };

  void (async () => {
    try {
      const info = await rt.call<{ configDir?: string; config_dir?: string; dataDir?: string; data_dir?: string }>("app_info");
      const base = info?.configDir ?? info?.config_dir ?? info?.dataDir ?? info?.data_dir;
      if (!base) return;
      const dir = `${parentDir(base)}\\RouterChat\\commands`;
      const list = await loadDir(rt, dir, null, "global");
      if (disposed) return;
      global = list;
      apply();
    } catch {
      /* not in the desktop app */
    }
  })();

  const unUi = uiStore.subscribe(check);
  const unConv = convStore.subscribe(check);
  const unEvt = rt.api.on((e) => {
    if (e.type === "files:changed" && wsRoot && samePath(e.root, wsRoot) && (e.paths.some((p) => /[\\/]\.routerchat[\\/]commands[\\/]/i.test(p) || /^\.routerchat[\\/]commands/i.test(p)))) {
      void loadWorkspace(wsRoot);
    }
  });
  check();

  return () => {
    disposed = true;
    unUi();
    unConv();
    unEvt();
    for (const u of unregs.splice(0)) u();
  };
}
