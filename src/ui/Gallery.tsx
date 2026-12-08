/**
 * Dev-only gallery (P99 mounts it at ?gallery=1 in dev): every primitive in both themes and all accents
 * for visual QA. Lazy-load it; it must never be reachable from the entry chunk.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DiffLine, Settings } from "../core/types";
import { applyAppearance } from "./appearance";
import { Badge } from "./Badge";
import { Button } from "./Button";
import { Chip } from "./Chip";
import { Combo } from "./Combo";
import { contrastRatio } from "./contrast";
import { ConfirmDialog, Dialog } from "./Dialog";
import { DiffView } from "./DiffView";
import { Disclosure } from "./Disclosure";
import { EmptyState } from "./EmptyState";
import { ErrorBoundary } from "./ErrorBoundary";
import { highlightMatch } from "./highlight";
import { IconButton } from "./IconButton";
import { Icon, ICON_NAMES } from "./icons";
import { InlineError } from "./InlineError";
import { Kbd } from "./Kbd";
import { KeyRecorder } from "./KeyRecorder";
import { ContextMenu, Menu, type MenuItem } from "./Menu";
import { ModelBadge } from "./ModelBadge";
import { NumberField } from "./NumberField";
import { Popover } from "./Popover";
import { ProgressRing } from "./ProgressRing";
import { Resizer } from "./Resizer";
import { Segmented } from "./Segmented";
import { Select } from "./Select";
import { SettingGroup, SettingRow } from "./SettingRow";
import { Sheet } from "./Sheet";
import { SimpleMarkdown } from "./SimpleMarkdown";
import { Skeleton } from "./Skeleton";
import { Slider } from "./Slider";
import { Spinner } from "./Spinner";
import { StatusDot } from "./StatusDot";
import { Checkbox, Switch } from "./Switch";
import { Tabs } from "./Tabs";
import { TextArea } from "./TextArea";
import { TextField } from "./TextField";
import { Tooltip } from "./Tooltip";
import { VirtualList, type VirtualListHandle } from "./VirtualList";
import { toast, ToastHost } from "./registry/toast";

type Accent = Settings["accent"];
const ACCENTS: Accent[] = ["indigo", "blue", "teal", "orange", "pink"];

function Card({ title, children, wide }: { title: string; children: ReactNode; wide?: boolean }) {
  return (
    <section className={`ui-gallery-card${wide ? " ui-gallery-card--wide" : ""}`}>
      <div className="ui-gallery-card-title">{title}</div>
      <ErrorBoundary region={`gallery:${title}`}>{children}</ErrorBoundary>
    </section>
  );
}

function Boom(): JSX.Element {
  throw new Error("Gallery test crash");
}

const DIFF: DiffLine[] = [
  { type: "ctx", text: "export function connect(url: string) {", a: 10, b: 10 },
  { type: "del", text: "  const ws = new WebSocket(url);", a: 11 },
  { type: "del", text: "  ws.onclose = () => {};", a: 12 },
  { type: "add", text: "  const ws = new WebSocket(url, ['mcp']);", b: 11 },
  { type: "add", text: "  ws.onclose = () => reconnect(url);", b: 12 },
  { type: "add", text: "  ws.onerror = (e) => log(e);", b: 13 },
  { type: "ctx", text: "  return ws;", a: 13, b: 14 },
  { type: "gap", text: "@@ 40,6 @@" },
  { type: "ctx", text: "function reconnect(url: string) {", a: 40, b: 41 },
  { type: "del", text: "  setTimeout(() => connect(url), 1000);", a: 41 },
  { type: "add", text: "  setTimeout(() => connect(url), backoff());", b: 42 },
  { type: "ctx", text: "}", a: 42, b: 43 },
];

const MD = `**Plan** for the fix:

1. Reconnect with *exponential* backoff
2. Keep \`ws.onerror\` logging

| Step | Status |
|---|---|
| Tests | ✓ |

[Docs](https://example.com) · ![diagram](https://example.com/x.png) · <b>raw html is skipped</b>`;

function ContrastTable({ appearance }: { appearance: string }) {
  const [rows, setRows] = useState<{ label: string; ratio: number }[]>([]);
  useEffect(() => {
    // the parent applies the appearance in its own effect (which runs after this one): read a frame later
    const raf = requestAnimationFrame(() => {
      const cs = getComputedStyle(document.documentElement);
      const v = (n: string) => cs.getPropertyValue(n).trim();
      const pairs: [string, string, string][] = [
        ["text-1 / bg-app", "--text-1", "--bg-app"],
        ["text-2 / bg-app", "--text-2", "--bg-app"],
        ["text-1 / bg-surface", "--text-1", "--bg-surface"],
        ["text-2 / bg-surface", "--text-2", "--bg-surface"],
        ["on-accent / accent-solid", "--on-accent", "--accent-solid"],
        ["accent / bg-app", "--accent", "--bg-app"],
      ];
      const out: { label: string; ratio: number }[] = [];
      for (const [label, fg, bg] of pairs) {
        try {
          out.push({ label, ratio: contrastRatio(v(fg), v(bg)) });
        } catch {
          out.push({ label, ratio: NaN });
        }
      }
      setRows(out);
    });
    return () => cancelAnimationFrame(raf);
  }, [appearance]);
  return (
    <div className="ui-gallery-contrast">
      {rows.map((r) => (
        <div key={r.label} style={{ display: "contents" }}>
          <StatusDot status={r.ratio >= 4.5 ? "ok" : "error"} label={r.ratio >= 4.5 ? "Passes" : "Fails"} />
          <span>{r.label}</span>
          <span>{Number.isFinite(r.ratio) ? `${r.ratio.toFixed(2)}:1` : "n/a"}</span>
        </div>
      ))}
    </div>
  );
}

export function Gallery(): JSX.Element {
  const [theme, setTheme] = useState<Settings["theme"]>("system");
  const [accent, setAccent] = useState<Accent>("indigo");
  const [density, setDensity] = useState<Settings["density"]>("comfortable");
  const [dialog, setDialog] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [pop, setPop] = useState(false);
  const popRef = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState("files");
  const [seg, setSeg] = useState<"chat" | "workspace">("chat");
  const [sw, setSw] = useState(true);
  const [cb, setCb] = useState<boolean | "mixed">("mixed");
  const [sel, setSel] = useState("med");
  const [combo, setCombo] = useState<string | string[]>("anthropic/claude-sonnet-4.5");
  const [multi, setMulti] = useState<string | string[]>(["openai", "anthropic"]);
  const [num, setNum] = useState<number | null>(50);
  const [slider, setSlider] = useState(0.7);
  const [key, setKey] = useState<string | null>("Ctrl+Shift+K");
  const [width, setWidth] = useState(260);
  const [web, setWeb] = useState(true);
  const [radio, setRadio] = useState("ask");
  const [crash, setCrash] = useState(false);
  const [query, setQuery] = useState("nc");
  const vref = useRef<VirtualListHandle>(null);
  const vitems = useMemo(() => Array.from({ length: 2000 }, (_, i) => ({ id: `r${i}`, text: `Row ${i + 1} ${"lorem ipsum ".repeat(i % 7)}` })), []);

  useEffect(() => applyAppearance({ theme, accent, density, fontScale: 1, codeFont: "", reduceMotion: "system" }), [theme, accent, density]);

  const menuItems: MenuItem[] = [
    { id: "h", type: "header", label: "Chat" },
    { id: "rename", label: "Rename", icon: "edit", kbd: "F2", onSelect: () => toast.show("Rename") },
    { id: "pin", label: "Pin", icon: "pin", onSelect: () => toast.show({ text: "Pinned", tone: "ok" }) },
    { id: "web", type: "toggle", label: "Web search", checked: web, keepOpen: true, onSelect: () => setWeb((w) => !w) },
    { id: "s1", type: "separator" },
    { id: "plan", type: "radio", group: "perm", label: "Plan", checked: radio === "plan", onSelect: () => setRadio("plan") },
    { id: "ask", type: "radio", group: "perm", label: "Ask first", hint: "Asks before edits and commands", checked: radio === "ask", onSelect: () => setRadio("ask") },
    { id: "full", type: "radio", group: "perm", label: "Full access", checked: radio === "full", danger: true, onSelect: () => setRadio("full") },
    {
      id: "export",
      type: "submenu",
      label: "Export",
      icon: "download",
      items: [
        { id: "md", label: "Markdown", onSelect: () => toast.show("Markdown") },
        { id: "json", label: "JSON", onSelect: () => toast.show("JSON") },
        { id: "html", label: "HTML", disabled: true },
      ],
    },
    { id: "s2", type: "separator" },
    { id: "del", label: "Delete", icon: "trash", danger: true, onSelect: () => setConfirm(true) },
  ];

  return (
    <div className="ui-gallery">
      <header className="ui-gallery-head">
        <span className="ui-gallery-title">RouterChat UI gallery</span>
        <Segmented
          ariaLabel="Theme"
          size="sm"
          value={theme}
          onChange={setTheme}
          options={[
            { value: "system", label: "System", icon: "monitor" },
            { value: "light", label: "Light", icon: "sun" },
            { value: "dark", label: "Dark", icon: "moon" },
          ]}
        />
        <Segmented ariaLabel="Accent" size="sm" value={accent} onChange={setAccent} options={ACCENTS.map((a) => ({ value: a, label: a[0].toUpperCase() + a.slice(1) }))} />
        <Segmented
          ariaLabel="Density"
          size="sm"
          value={density}
          onChange={setDensity}
          options={[
            { value: "comfortable", label: "Comfortable" },
            { value: "compact", label: "Compact" },
          ]}
        />
      </header>

      <div className="ui-gallery-grid">
        <Card title="Buttons">
          <div className="ui-gallery-row">
            <Button variant="primary" icon="send" kbd="Ctrl+Enter">
              Send
            </Button>
            <Button>Secondary</Button>
            <Button variant="ghost" icon="refresh">
              Ghost
            </Button>
            <Button variant="danger" icon="trash">
              Danger
            </Button>
            <Button variant="danger-solid">Delete</Button>
          </div>
          <div className="ui-gallery-row">
            <Button size="sm">Small</Button>
            <Button size="lg" variant="primary">
              Large
            </Button>
            <Button loading>Loading</Button>
            <Button disabled>Disabled</Button>
            <Button iconRight="chevron-down">Menu</Button>
          </div>
          <div className="ui-gallery-row">
            <IconButton icon="panel-left" label="Toggle sidebar" kbd="Ctrl+B" />
            <IconButton icon="panel-right" label="Toggle inspector" kbd="Ctrl+Shift+B" badge="dot" />
            <IconButton icon="bell" label="Approvals" badge={3} variant="secondary" />
            <IconButton icon="warning" label="Warning" badge="warn" size="md" />
            <IconButton icon="trash" label="Delete" variant="danger" size="xs" />
            <IconButton icon="star" label="Favorite" active />
          </div>
        </Card>

        <Card title="Chips, badges, status">
          <div className="ui-gallery-row">
            <Chip icon="shield" caret onClick={() => {}}>
              Ask first
            </Chip>
            <Chip icon="zap" tone="info" caret onClick={() => {}}>
              Auto-edit
            </Chip>
            <Chip icon="lock" tone="danger" solid caret onClick={() => {}}>
              Full access
            </Chip>
            <Chip icon="globe" size="xs" onRemove={() => toast.show("Removed")}>
              Web
            </Chip>
            <Chip tone="accent">Accent</Chip>
          </div>
          <div className="ui-gallery-row">
            {(["neutral", "accent", "info", "warn", "danger", "ok"] as const).map((t) => (
              <Badge key={t} tone={t}>
                {t}
              </Badge>
            ))}
          </div>
          <div className="ui-gallery-row">
            {(["running", "needs-you", "unread", "error", "ok", "idle"] as const).map((s) => (
              <span key={s} className="ui-gallery-row" style={{ gap: 4 }}>
                <StatusDot status={s} /> <span>{s}</span>
              </span>
            ))}
          </div>
          <div className="ui-gallery-row">
            <ProgressRing value={0.41} label="41% context" />
            <ProgressRing value={0.88} tone="warn" size={20} label="88%" />
            <ProgressRing value={0.97} tone="danger" size={24} label="97%" />
            <Spinner size={16} label="Loading" />
            <ModelBadge providerId="openrouter" size={16} />
            <ModelBadge providerId="anthropic" />
            <ModelBadge providerId="lm-studio" size={24} />
            <Kbd keys="Ctrl+Shift+[" />
            <Kbd keys="Alt+Left" />
          </div>
        </Card>

        <Card title="Menus and popovers">
          <div className="ui-gallery-row">
            <Menu items={menuItems} trigger={<Button iconRight="chevron-down">Chat menu</Button>} />
            <Menu items={menuItems} searchable trigger={<IconButton icon="more-horizontal" label="Searchable menu" />} />
            <Button ref={popRef} onClick={() => setPop((o) => !o)} aria-expanded={pop}>
              Popover
            </Button>
            <Popover open={pop} onOpenChange={setPop} anchorRef={popRef} label="Usage" width={260}>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <strong>Usage</strong>
                <span>41% of context · $0.21</span>
                <Button size="sm" variant="primary">
                  Compact now
                </Button>
              </div>
            </Popover>
          </div>
          <ContextMenu items={menuItems}>
            <div tabIndex={0} style={{ padding: 16, border: "1px dashed var(--border-strong)", borderRadius: 8, color: "var(--text-2)" }}>
              Right-click (or Shift+F10) here
            </div>
          </ContextMenu>
          <Tooltip content="Tooltip with a shortcut" kbd="Ctrl+K" side="right">
            <Button variant="ghost">Hover for tooltip</Button>
          </Tooltip>
        </Card>

        <Card title="Dialogs and sheets">
          <div className="ui-gallery-row">
            <Button onClick={() => setDialog(true)}>Dialog</Button>
            <Button variant="danger" onClick={() => setConfirm(true)}>
              Confirm (type DELETE)
            </Button>
            <Button onClick={() => setSheet(true)}>Sheet</Button>
            <Button onClick={() => toast.show({ text: "Chat deleted", action: { label: "Undo", run: () => toast.show({ text: "Restored", tone: "ok" }) } })}>Toast with Undo</Button>
            <Button onClick={() => toast.show({ text: "Couldn't save", tone: "danger", durationMs: 0 })}>Sticky toast</Button>
          </div>
          <Dialog
            open={dialog}
            onClose={() => setDialog(false)}
            title="Workspace settings"
            description="Focus is trapped; Esc closes only the top layer."
            footer={
              <>
                <Button variant="ghost" onClick={() => setDialog(false)}>
                  Cancel
                </Button>
                <Button variant="primary" onClick={() => setDialog(false)}>
                  Save
                </Button>
              </>
            }
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <TextField placeholder="Display name" />
              <Select ariaLabel="Default permission" value={radio} onChange={setRadio} options={[{ value: "plan", label: "Plan" }, { value: "ask", label: "Ask first" }, { value: "full", label: "Full access" }]} />
              <Menu items={menuItems} trigger={<Button iconRight="chevron-down">Nested menu</Button>} />
            </div>
          </Dialog>
          <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} title="Delete all chats?" message="This removes every conversation. It can't be undone." confirmLabel="Delete all" danger requireText="DELETE" onConfirm={() => toast.show({ text: "Deleted", tone: "danger" })} />
          <Sheet open={sheet} onClose={() => setSheet(false)} title="Review changes" footer={<Button variant="primary" onClick={() => setSheet(false)}>Allow</Button>}>
            <DiffView lines={DIFF} path="src/mcp.ts" />
          </Sheet>
        </Card>

        <Card title="Tabs and segmented">
          <Tabs
            ariaLabel="Inspector"
            value={tab}
            onChange={setTab}
            overflowMenu
            collapseAt={420}
            items={[
              { id: "files", label: "Files", icon: "folder" },
              { id: "changes", label: "Changes", icon: "diff", badge: 4 },
              { id: "plan", label: "Plan", icon: "plan", badge: "2/5" },
              { id: "terminal", label: "Terminal", icon: "terminal" },
              { id: "tune", label: "Tune", icon: "sliders" },
              { id: "artifacts", label: "Artifacts", icon: "artifact" },
              { id: "info", label: "Info", icon: "info" },
            ]}
          />
          <div style={{ width: width, maxWidth: "100%", border: "1px dashed var(--border)", borderRadius: 8, padding: 4 }}>
            <Tabs
              ariaLabel="Narrow inspector"
              variant="pill"
              size="sm"
              value={tab}
              onChange={setTab}
              overflowMenu
              items={[
                { id: "files", label: "Files", icon: "folder" },
                { id: "changes", label: "Changes", icon: "diff" },
                { id: "plan", label: "Plan", icon: "plan" },
                { id: "terminal", label: "Terminal", icon: "terminal" },
                { id: "tune", label: "Tune", icon: "sliders" },
              ]}
            />
          </div>
          <div className="ui-gallery-row">
            <span style={{ color: "var(--text-3)" }}>Resize:</span>
            <Resizer side="left" value={width} min={120} max={420} onChange={setWidth} ariaLabel="Narrow tabs width" />
            <span>{width}px</span>
          </div>
          <Segmented
            ariaLabel="Mode"
            value={seg}
            onChange={setSeg}
            options={[
              { value: "chat", label: "Chat", icon: "message", badge: 1 },
              { value: "workspace", label: "Workspace", icon: "workspace", badge: 2 },
            ]}
          />
        </Card>

        <Card title="Form controls">
          <SettingGroup title="General" description="Rows use SettingRow">
            <SettingRow label="Send with Enter" description="Shift+Enter inserts a newline" control={<Switch checked={sw} onChange={setSw} />} />
            <SettingRow label="Thinking" control={<Select ariaLabel="Thinking" value={sel} onChange={setSel} options={[{ value: "auto", label: "Auto" }, { value: "low", label: "Low" }, { value: "med", label: "Medium" }, { value: "high", label: "High", hint: "Slower" }]} />} />
            <SettingRow label="Temperature" control={<Slider ariaLabel="Temperature" value={slider} min={0} max={2} step={0.1} marks={[1]} onChange={setSlider} format={(v) => v.toFixed(1)} />} stacked />
            <SettingRow label="Max steps" control={<NumberField ariaLabel="Max steps" value={num} onChange={setNum} min={1} max={200} step={1} />} />
            <SettingRow label="Quick ask" control={<KeyRecorder ariaLabel="Quick ask shortcut" value={key} onChange={setKey} />} />
            <SettingRow label="Delete all chats" danger control={<Button variant="danger">Delete…</Button>} />
          </SettingGroup>
          <Checkbox checked={cb} onChange={(v) => setCb(v)} label="Mixed checkbox" />
          <Switch checked={sw} onChange={setSw} label="Labelled switch" size="sm" />
          <TextField icon="search" placeholder="Search" suffix={<Kbd keys="Ctrl+K" />} />
          <TextField invalid defaultValue="bad value" monospace />
          <TextArea autoGrow maxHeight="160px" placeholder="Auto-growing textarea" />
          <Combo ariaLabel="Model" value={combo} onChange={setCombo} allowCustom options={["anthropic/claude-sonnet-4.5", "openai/gpt-5", "google/gemini-2.5-pro", "meta/llama-4", "mistral/large", "qwen/qwen3", "deepseek/r1", "x-ai/grok-4", "cohere/command"].map((v) => ({ value: v, hint: v.split("/")[0], group: v.split("/")[0] === "openai" ? "Popular" : undefined }))} />
          <Combo ariaLabel="Providers" multiple ordered value={multi} onChange={setMulti} options={[{ value: "openai" }, { value: "anthropic" }, { value: "google", dim: true }, { value: "groq" }]} />
        </Card>

        <Card title="States">
          <EmptyState icon="messages" title="No chats yet" description="Start a chat (Ctrl+N)" actions={<Button variant="primary">New chat</Button>} />
          <EmptyState icon="terminal" compact title="Commands the agent runs show up here." />
          <InlineError message="Couldn't load this chat" onRetry={() => toast.show("Retry")} details={"Error: IDB blocked\n  at open()"} />
          <Skeleton rows={4} delayMs={0} />
          <Disclosure title="Thought for 6s" right="▸ reasoning">
            <span style={{ color: "var(--text-2)" }}>Hidden reasoning text.</span>
          </Disclosure>
          <div className="ui-gallery-row">
            <Button size="sm" onClick={() => setCrash(true)}>
              Crash a region
            </Button>
          </div>
          <ErrorBoundary region="gallery:crash">{crash ? <Boom /> : <span>Region renders normally.</span>}</ErrorBoundary>
        </Card>

        <Card title="Fuzzy highlight">
          <TextField value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Query" />
          {["New chat", "app.newChat", "Toggle inspector", "Settings: Providers", "Open folder…"].map((t) => (
            <div key={t}>{highlightMatch(t, query)}</div>
          ))}
        </Card>

        <Card title="Contrast (current theme/accent)">
          <ContrastTable appearance={`${theme}/${accent}/${density}`} />
        </Card>

        <Card title="Simple markdown" wide>
          <SimpleMarkdown text={MD} />
        </Card>

        <Card title="Diff view" wide>
          <DiffView lines={DIFF} path="src/mcp.ts" maxLines={8} />
        </Card>

        <Card title="Virtual list (2,000 dynamic rows)" wide>
          <div className="ui-gallery-row">
            <Button size="sm" onClick={() => vref.current?.scrollToIndex(1000, "center")}>
              Jump to 1001
            </Button>
            <Button size="sm" onClick={() => vref.current?.scrollToBottom()}>
              Bottom
            </Button>
          </div>
          <div className="ui-gallery-vlist">
            <VirtualList handleRef={vref} items={vitems} getKey={(r) => r.id} render={(r) => <div className="ui-gallery-vrow">{r.text}</div>} stickToBottom ariaLabel="Demo rows" />
          </div>
        </Card>

        <Card title={`Icons (${ICON_NAMES.length})`} wide>
          <div className="ui-gallery-icons">
            {ICON_NAMES.map((n) => (
              <div key={n} className="ui-gallery-icon" title={n}>
                <Icon name={n} size={20} />
                <span>{n}</span>
              </div>
            ))}
          </div>
        </Card>
      </div>
      <ToastHost />
    </div>
  );
}

export default Gallery;
