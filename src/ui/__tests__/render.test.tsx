/**
 * Render smoke test without a DOM (jsdom is not installed): server-render each primitive in its
 * closed/initial state and check the markup carries the expected roles and labels.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Badge } from "../Badge";
import { Button } from "../Button";
import { Chip } from "../Chip";
import { Combo } from "../Combo";
import { DiffView } from "../DiffView";
import { Disclosure } from "../Disclosure";
import { EmptyState } from "../EmptyState";
import { ErrorBoundary } from "../ErrorBoundary";
import { highlightMatch } from "../highlight";
import { IconButton } from "../IconButton";
import { Icon, ICON_NAMES } from "../icons";
import { InlineError } from "../InlineError";
import { Kbd } from "../Kbd";
import { KeyRecorder } from "../KeyRecorder";
import { Menu } from "../Menu";
import { ModelBadge } from "../ModelBadge";
import { NumberField } from "../NumberField";
import { ProgressRing } from "../ProgressRing";
import { Resizer } from "../Resizer";
import { Segmented } from "../Segmented";
import { Select } from "../Select";
import { SettingGroup, SettingRow } from "../SettingRow";
import { Skeleton } from "../Skeleton";
import { Slider } from "../Slider";
import { StatusDot } from "../StatusDot";
import { Checkbox, Switch } from "../Switch";
import { Tabs } from "../Tabs";
import { TextArea } from "../TextArea";
import { TextField } from "../TextField";
import { Tooltip } from "../Tooltip";
import { VirtualList } from "../VirtualList";
import { Slot, registerSlot } from "../registry/slots";
import { Dialog } from "../Dialog";
import { Sheet } from "../Sheet";
import { Popover } from "../Popover";

const html = (el: JSX.Element) => renderToStaticMarkup(el);

// the server renderer warns about useLayoutEffect (measuring components); irrelevant here
const realError = console.error;
beforeAll(() => {
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("useLayoutEffect does nothing on the server")) return;
    realError(...args);
  };
});
afterAll(() => {
  console.error = realError;
});
const noop = () => {};

describe("primitives render", () => {
  it("every icon renders an svg", () => {
    for (const n of ICON_NAMES) expect(html(<Icon name={n} />)).toMatch(/^<svg[^>]*class="ui-icon"/);
    // the Record<IconName, …> in icons.tsx makes TypeScript enforce completeness; 97 names in §4.5
    expect(new Set(ICON_NAMES).size).toBe(100);
    expect(html(<Icon name="check" title="Done" />)).toContain('aria-label="Done"');
  });

  it("buttons", () => {
    expect(html(<Button variant="primary" icon="send" kbd="Ctrl+Enter">Send</Button>)).toMatch(/ui-btn--primary.*Send.*<kbd>Ctrl<\/kbd><kbd>Enter<\/kbd>/);
    expect(html(<Button loading>Save</Button>)).toContain('aria-busy="true"');
    const ib = html(<IconButton icon="panel-left" label="Toggle sidebar" badge={3} />);
    expect(ib).toContain('aria-label="Toggle sidebar (3)"');
    expect(ib).toContain("ui-iconbtn-badge--count");
  });

  it("chips, badges, kbd, status", () => {
    expect(html(<Chip tone="danger" solid caret onClick={noop} onRemove={noop}>Full access</Chip>)).toMatch(/ui-chip--solid.*Remove Full access/);
    expect(html(<Badge tone="warn">3</Badge>)).toContain("ui-tone-warn");
    expect(html(<Kbd keys="Alt+Left" />)).toContain("←");
    expect(html(<StatusDot status="needs-you" />)).toMatch(/aria-label="Needs you".*ui-status-diamond/);
    expect(html(<StatusDot status="error" label="Failed" />)).toMatch(/aria-label="Failed".*!/);
    expect(html(<StatusDot status="idle" />)).toContain('aria-hidden="true"');
    expect(html(<ProgressRing value={0.5} label="50%" />)).toContain('aria-valuenow="50"');
    expect(html(<ModelBadge providerId="lm-studio" />)).toContain(">LS<");
  });

  it("form controls", () => {
    expect(html(<Switch checked onChange={noop} label="Web" />)).toMatch(/role="switch" aria-checked="true"/);
    expect(html(<Checkbox checked="mixed" onChange={noop} label="All" />)).toContain('aria-checked="mixed"');
    expect(html(<Select ariaLabel="Effort" value="b" onChange={noop} options={[{ value: "a", label: "Low" }, { value: "b", label: "High" }]} />)).toMatch(/aria-haspopup="listbox".*High/);
    expect(html(<Combo ariaLabel="Model" value="x/y" onChange={noop} options={[{ value: "x/y", label: "Y" }]} />)).toContain(">Y<");
    expect(html(<Combo ariaLabel="Order" multiple ordered value={["a", "b"]} onChange={noop} options={[]} />)).toMatch(/ui-combo-chip-n">1<.*ui-combo-chip-n">2</);
    expect(html(<TextField icon="search" suffix="⌘" invalid placeholder="Search" />)).toContain('aria-invalid="true"');
    expect(html(<TextArea autoGrow maxHeight="40vh" />)).toContain("max-height:40vh");
    expect(html(<NumberField ariaLabel="Steps" value={50} onChange={noop} min={1} />)).toContain('value="50"');
    expect(html(<Slider ariaLabel="Temp" value={0.7} min={0} max={2} onChange={noop} format={(v) => v.toFixed(1)} />)).toContain("0.7");
    expect(html(<KeyRecorder ariaLabel="Shortcut" value="Ctrl+K" onChange={noop} />)).toContain("<kbd>K</kbd>");
    expect(html(<Segmented ariaLabel="Mode" value="b" onChange={noop} options={[{ value: "a", label: "Chat" }, { value: "b", label: "Work", badge: 2 }]} />)).toMatch(/role="radiogroup".*aria-checked="true"[^>]*>.*Work.*ui-seg-badge/);
    expect(html(<Resizer side="left" value={248} min={200} max={360} onChange={noop} ariaLabel="Sidebar width" />)).toContain('aria-valuenow="248"');
  });

  it("tabs and menu triggers", () => {
    const t = html(<Tabs ariaLabel="Inspector" value="b" onChange={noop} items={[{ id: "a", label: "Files" }, { id: "b", label: "Changes", badge: 4 }]} />);
    expect(t).toMatch(/role="tablist".*aria-selected="true"[^>]*>.*Changes/);
    const m = html(<Menu items={[{ id: "x", label: "X" }]} trigger={<button type="button">Open</button>} />);
    expect(m).toContain('aria-haspopup="menu"');
    expect(m).toContain('aria-expanded="false"');
  });

  it("closed overlays render nothing", () => {
    expect(html(<Dialog open={false} onClose={noop} title="T" />)).toBe("");
    expect(html(<Sheet open={false} onClose={noop} title="T">x</Sheet>)).toBe("");
    expect(html(<Popover open={false} onOpenChange={noop} anchorRef={{ current: null }}>x</Popover>)).toBe("");
    expect(html(<Tooltip content="Hi"><button type="button">x</button></Tooltip>)).toBe('<button type="button">x</button>');
  });

  it("states", () => {
    expect(html(<EmptyState icon="messages" title="No chats yet" description="Start one" />)).toContain("No chats yet");
    expect(html(<InlineError message="Couldn't load" onRetry={noop} details="stack" />)).toMatch(/role="alert".*Retry/);
    expect(html(<Skeleton delayMs={300} />)).toBe("");
    expect(html(<Skeleton rows={2} delayMs={0} />)).toContain("ui-skeleton-row");
    expect(html(<Disclosure title="More" defaultOpen>Body</Disclosure>)).toMatch(/aria-expanded="true".*Body/);
    expect(html(<SettingGroup title="General"><SettingRow id="send-enter" label="Send with Enter" control={<span />} /></SettingGroup>)).toContain('id="send-enter"');
  });

  it("diff view (unified and split, Show all)", () => {
    const lines = [
      { type: "ctx" as const, text: "a", a: 1, b: 1 },
      { type: "del" as const, text: "b", a: 2 },
      { type: "add" as const, text: "B", b: 2 },
    ];
    const u = html(<DiffView lines={lines} path="src\\a.ts" />);
    expect(u).toMatch(/\+1.*−1/);
    expect(u).toContain("ui-diff-del");
    expect(html(<DiffView lines={lines} mode="split" />)).toContain("ui-diff-split");
    expect(html(<DiffView lines={lines} maxLines={1} />)).toContain("Show all 3 lines");
  });

  it("virtual list renders a window of rows", () => {
    const items = Array.from({ length: 10_000 }, (_, i) => i);
    const out = html(<VirtualList items={items} getKey={(i) => String(i)} render={(i) => <span>row {i}</span>} rowHeight={20} />);
    const rows = out.match(/ui-vlist-row/g)?.length ?? 0;
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThan(1000);
    expect(out).toContain("height:200000px");
  });

  it("error boundary fallback", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const Boom = () => {
      throw new Error("x");
    };
    // server rendering doesn't run error boundaries; check the class renders its children when healthy
    expect(html(<ErrorBoundary region="t"><span>ok</span></ErrorBoundary>)).toBe("<span>ok</span>");
    expect(ErrorBoundary.getDerivedStateFromError(new Error("boom"))).toMatchObject({ error: expect.any(Error) });
    expect(() => html(<Boom />)).toThrow();
    err.mockRestore();
  });

  it("slots render the registered component or the fallback", () => {
    expect(html(<Slot id="remote-badge" props={{}} fallback={<i>none</i>} />)).toBe("<i>none</i>");
    const off = registerSlot("remote-badge", () => <b>Remote</b>);
    expect(html(<Slot id="remote-badge" props={{}} />)).toBe("<b>Remote</b>");
    off();
    expect(html(<Slot id="remote-badge" props={{}} />)).toBe("");
  });

  it("highlightMatch marks matched runs", () => {
    expect(html(<span>{highlightMatch("New chat", "nch")}</span>)).toBe('<span><mark class="ui-hl">N</mark>ew <mark class="ui-hl">ch</mark>at</span>');
    expect(html(<span>{highlightMatch("New chat", "zz")}</span>)).toBe("<span>New chat</span>");
  });
});
