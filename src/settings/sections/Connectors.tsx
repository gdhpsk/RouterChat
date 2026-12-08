// Settings ▸ Connectors (§2.13): MCP manager (port of v0.3 McpSettings.tsx) with per-server approval policy,
// sheet editor, Paste JSON, tools, logs, Retry and the defaults for new chats and workspaces.
import { useState } from "react";
import type { McpApprovalPolicy, McpServerConfig, McpServerState } from "../../core/types";
import { copyText } from "../../core/format";
import { engine, hasEngine } from "../../core/engine";
import { updateSettings } from "../../state/actions";
import { useStore } from "../../state/createStore";
import { useSettings } from "../../state/hooks";
import { mcpStore } from "../../state/stores";
import { confirm } from "../../state/ui";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/icons";
import { Select } from "../../ui/Select";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Spinner } from "../../ui/Spinner";
import { StatusDot } from "../../ui/StatusDot";
import { Switch } from "../../ui/Switch";
import { toast } from "../../ui/registry/toastStore";
import { errText, SectionHeader } from "../common";
import { APPROVAL_OPTIONS, blankDraft, MCP_EXAMPLES, mergeServers, parseMcpJson, serverSummary, toDraft, toMcpJson, type ServerDraft } from "../connectors/mcpJson";
import { PasteJsonSheet, ServerSheet } from "../connectors/ServerSheet";
import { sectionMeta } from "../entries";

type Status = McpServerState["status"];

const DOT: Record<Status, "ok" | "running" | "error" | "idle"> = { connected: "ok", connecting: "running", error: "error", off: "idle" };

function statusOf(s: McpServerConfig, st: McpServerState | undefined): Status {
  if (!s.enabled) return "off";
  return st?.status ?? "connecting";
}

function ServerCard(p: { server: McpServerConfig; state: McpServerState | undefined; onEdit: () => void }): JSX.Element {
  const { server: s, state: st } = p;
  const status = statusOf(s, st);
  const [showTools, setShowTools] = useState(false);
  const [logs, setLogs] = useState<{ loading: boolean; text: string } | null>(null);
  const toolCount = st?.tools.length ?? 0;
  const update = (patch: Partial<McpServerConfig>) => updateSettings((x) => ({ ...x, mcpServers: x.mcpServers.map((m) => (m.id === s.id ? { ...m, ...patch } : m)) }));

  const toggleLogs = async () => {
    if (logs) return setLogs(null);
    if (!hasEngine()) return setLogs({ loading: false, text: "Logs are available once the app has finished starting." });
    setLogs({ loading: true, text: "" });
    try {
      const text = await engine().mcp.logs(s.id);
      setLogs({ loading: false, text });
    } catch (e) {
      setLogs({ loading: false, text: errText(e) });
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: `Remove ${s.name}?`,
      message: "Chats that use it lose its tools. You can add it again any time.",
      confirmLabel: "Remove",
      danger: true,
    });
    if (ok) updateSettings((x) => ({ ...x, mcpServers: x.mcpServers.filter((m) => m.id !== s.id) }));
  };

  const statusText =
    status === "connected" ? `${toolCount} tool${toolCount === 1 ? "" : "s"}` : status === "connecting" ? "Connecting…" : status === "off" ? "Disabled" : "Error";

  return (
    <article className={`st-card${s.enabled ? "" : " is-disabled"}`} aria-label={s.name}>
      <header className="st-card-head">
        <StatusDot status={DOT[status]} label={statusText} />
        <div className="st-card-title">
          <span className="st-card-name">{s.name}</span>
          {st?.serverInfo?.name && (
            <span className="st-muted">
              {st.serverInfo.name} {st.serverInfo.version ?? ""}
            </span>
          )}
        </div>
        <span className="st-card-status">{status === "connecting" ? <Spinner size={12} label="Connecting" /> : statusText}</span>
        <Switch checked={s.enabled} onChange={(v) => update({ enabled: v })} ariaLabel={`Enable ${s.name}`} />
      </header>
      <div className="st-card-row st-muted ui-mono st-ellipsis" title={serverSummary(s)}>
        {s.transport === "http" ? "http · " : "stdio · "}
        {serverSummary(s)}
      </div>
      {status === "error" && st?.error && <div className="st-card-error ui-mono">{st.error}</div>}
      <footer className="st-card-foot">
        <Select<McpApprovalPolicy>
          ariaLabel={`Approval policy for ${s.name}`}
          size="sm"
          value={s.approval}
          onChange={(v) => update({ approval: v })}
          options={APPROVAL_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: o.hint }))}
        />
        <span className="st-grow" />
        {status === "connected" && (
          <Button size="sm" variant="ghost" onClick={() => setShowTools((v) => !v)}>
            {showTools ? "Hide tools" : "Tools"}
          </Button>
        )}
        {s.enabled && (
          <Button size="sm" variant="ghost" onClick={() => void toggleLogs()}>
            {logs ? "Hide logs" : "Logs"}
          </Button>
        )}
        {s.enabled && status !== "connecting" && (
          <Button size="sm" variant="ghost" icon="refresh" disabled={!hasEngine()} onClick={() => engine().mcp.reconnect(s.id)}>
            {status === "error" ? "Retry" : "Reconnect"}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={p.onEdit}>
          Edit
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void remove()}>
          Remove
        </Button>
      </footer>
      {showTools && st && (
        <ul className="st-tools" aria-label={`${s.name} tools`}>
          {st.tools.map((t) => (
            <li key={t.name}>
              <span className="ui-mono">{t.name}</span>
              {t.annotations?.readOnlyHint && <Badge tone="info">read-only</Badge>}
              {t.annotations?.destructiveHint && <Badge tone="danger">destructive</Badge>}
              {t.description && <span className="st-muted"> {t.description.split("\n")[0].slice(0, 160)}</span>}
            </li>
          ))}
          {st.tools.length === 0 && <li className="st-muted">This server offers no tools.</li>}
        </ul>
      )}
      {logs && (
        <pre className="st-logs" aria-label={`${s.name} logs`}>
          {logs.loading ? "Loading…" : logs.text.trim() || "(no output yet)"}
        </pre>
      )}
    </article>
  );
}

export default function ConnectorsSection(): JSX.Element {
  const servers = useSettings((s) => s.mcpServers);
  const defaults = useSettings((s) => s.connectorDefaults);
  const states = useStore(mcpStore, (s) => s.states);
  const [editing, setEditing] = useState<{ draft: ServerDraft; isNew: boolean } | null>(null);
  const [pasting, setPasting] = useState(false);
  const meta = sectionMeta("connectors")!;

  const saveServer = (srv: McpServerConfig, isNew: boolean) => {
    updateSettings((x) => ({ ...x, mcpServers: isNew ? [...x.mcpServers, srv] : x.mcpServers.map((m) => (m.id === srv.id ? srv : m)) }));
    setEditing(null);
  };

  const fromExample = (json: string) => {
    const [s] = parseMcpJson(json);
    setEditing({ draft: toDraft(s), isNew: true });
  };

  return (
    <div className="st-section">
      <SectionHeader
        title={meta.title}
        description="Give models extra tools: GitHub, databases, browsers, your own scripts. Uses the same format as Claude Desktop and Cursor."
        actions={
          <>
            {servers.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                icon="copy"
                onClick={() => {
                  void copyText(toMcpJson(servers)).then(() => toast.show({ text: "Connector config copied", tone: "ok" }));
                }}
              >
                Copy JSON
              </Button>
            )}
            <Button size="sm" onClick={() => setPasting(true)}>
              Paste JSON
            </Button>
            <Button size="sm" variant="primary" icon="plus" onClick={() => setEditing({ draft: blankDraft(), isNew: true })}>
              Add connector
            </Button>
          </>
        }
      />

      <div data-anchor="connectors-add" className="st-anchor" />
      <div className="st-cards" data-anchor="connectors-list">
        {servers.length === 0 ? (
          <div className="st-card st-examples">
            <div className="st-examples-head">
              <Icon name="plug" size={16} />
              <span>No connectors yet. Start from an example:</span>
            </div>
            <div className="st-examples-grid">
              {MCP_EXAMPLES.filter((e) => e.id !== "fetch").map((ex) => (
                <button key={ex.id} type="button" className="st-example" onClick={() => fromExample(ex.json)}>
                  <span className="st-example-title">{ex.label}</span>
                  <span className="st-muted">{ex.description}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          servers.map((s) => <ServerCard key={s.id} server={s} state={states[s.id]} onEdit={() => setEditing({ draft: toDraft(s), isNew: false })} />)
        )}
      </div>

      <SettingGroup title="Defaults" description="In Chat mode a conversation becomes an agent only when it has at least one connector (or computer use) turned on.">
        <SettingRow
          id="connectors-defaults"
          label="New chats"
          description="Connectors new Chat-mode conversations start with. Pick per chat from the composer's + menu."
          control={
            <Select<"none" | "all">
              ariaLabel="Connectors for new chats"
              size="sm"
              value={defaults.chat}
              onChange={(v) => updateSettings((x) => ({ ...x, connectorDefaults: { ...x.connectorDefaults, chat: v } }))}
              options={[
                { value: "none", label: "None (choose per chat)" },
                { value: "all", label: "All enabled" },
              ]}
            />
          }
        />
        <SettingRow
          id="connectors-defaults-workspace"
          label="New workspaces"
          description="Each workspace can override this in its settings."
          control={
            <Select<"none" | "all">
              ariaLabel="Connectors for new workspaces"
              size="sm"
              value={defaults.workspace}
              onChange={(v) => updateSettings((x) => ({ ...x, connectorDefaults: { ...x.connectorDefaults, workspace: v } }))}
              options={[
                { value: "all", label: "All enabled" },
                { value: "none", label: "None" },
              ]}
            />
          }
        />
      </SettingGroup>

      <SettingGroup title="How approvals work">
        <div className="st-pad st-help">
          <p>
            <strong>Ask before running</strong> asks for every tool call. <strong>Run read-only tools freely</strong> runs tools the server marks as read-only and
            asks for the rest. <strong>Run all freely</strong> never asks.
          </p>
          <p>
            Read-only marks come from the server itself, so they never skip approval on their own. In Plan and Read only modes only read-only tools are offered and
            “Run all freely” acts like “Run read-only tools freely”. Full access skips connector approvals only when the policy isn't “Ask before running”.
          </p>
          <p>Environment variables and headers are stored in settings as plain text. They are redacted in exports and never sent to paired phones.</p>
        </div>
      </SettingGroup>

      {editing && (
        <ServerSheet
          initial={editing.draft}
          isNew={editing.isNew}
          taken={servers.filter((x) => x.id !== editing.draft.id).map((x) => x.name.toLowerCase())}
          onSave={(srv) => saveServer(srv, editing.isNew)}
          onClose={() => setEditing(null)}
        />
      )}
      {pasting && (
        <PasteJsonSheet
          onClose={() => setPasting(false)}
          onAdd={(parsed) => {
            const r = mergeServers(servers, parsed);
            updateSettings((x) => ({ ...x, mcpServers: mergeServers(x.mcpServers, parsed).servers }));
            setPasting(false);
            toast.show({ text: `${r.added} added${r.replaced ? `, ${r.replaced} replaced` : ""}`, tone: "ok" });
          }}
        />
      )}
    </div>
  );
}
