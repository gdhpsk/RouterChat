// Connector editor and "Paste JSON" sheets (Settings ▸ Connectors).
import { useState } from "react";
import type { McpApprovalPolicy, McpServerConfig } from "../../core/types";
import { Button } from "../../ui/Button";
import { InlineError } from "../../ui/InlineError";
import { NumberField } from "../../ui/NumberField";
import { Segmented } from "../../ui/Segmented";
import { Select } from "../../ui/Select";
import { Sheet } from "../../ui/Sheet";
import { Switch } from "../../ui/Switch";
import { TextArea } from "../../ui/TextArea";
import { TextField } from "../../ui/TextField";
import { APPROVAL_OPTIONS, fromDraft, MCP_EXAMPLES, parseMcpJson, type ServerDraft } from "./mcpJson";

export function ServerSheet(p: { initial: ServerDraft; isNew: boolean; taken: string[]; onSave: (s: McpServerConfig) => void; onClose: () => void }): JSX.Element {
  const [d, setD] = useState<ServerDraft>(p.initial);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<ServerDraft>) => {
    setD((x) => ({ ...x, ...patch }));
    setError(null);
  };
  const save = () => {
    const r = fromDraft(d, p.taken);
    if (!r.ok) return setError(r.error);
    p.onSave(r.server);
  };
  return (
    <Sheet
      open
      onClose={p.onClose}
      title={p.isNew ? "Add connector" : `Edit ${p.initial.name}`}
      footer={
        <div className="st-sheet-footer">
          <span className="st-grow" />
          <Button size="sm" variant="ghost" onClick={p.onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" onClick={save}>
            {p.isNew ? "Add and connect" : "Save"}
          </Button>
        </div>
      }
    >
      <form
        className="st-form"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label className="st-field">
          <span className="st-field-label">Name</span>
          <TextField size="sm" value={d.name} placeholder="github" autoFocus onChange={(e) => set({ name: e.target.value })} />
        </label>
        <div className="st-field">
          <span className="st-field-label">Type</span>
          <Segmented<"stdio" | "http">
            ariaLabel="Connector type"
            size="sm"
            value={d.transport}
            onChange={(v) => set({ transport: v })}
            options={[
              { value: "stdio", label: "Local command" },
              { value: "http", label: "Remote URL" },
            ]}
          />
        </div>
        {d.transport === "stdio" ? (
          <>
            <label className="st-field">
              <span className="st-field-label">Command</span>
              <TextField size="sm" monospace spellCheck={false} value={d.command} placeholder="npx" onChange={(e) => set({ command: e.target.value })} />
            </label>
            <label className="st-field">
              <span className="st-field-label">Arguments (one per line)</span>
              <TextArea monospace rows={3} spellCheck={false} value={d.args} placeholder={"-y\n@modelcontextprotocol/server-filesystem\nC:\\Users\\you\\Documents"} onChange={(e) => set({ args: e.target.value })} />
            </label>
            <label className="st-field">
              <span className="st-field-label">Environment variables (KEY=value per line)</span>
              <TextArea monospace rows={2} spellCheck={false} value={d.env} placeholder="API_TOKEN=…" onChange={(e) => set({ env: e.target.value })} />
              <span className="st-hint">Stored in settings as plain text (not in Credential Manager); redacted in exports and never sent to your phone.</span>
            </label>
            <label className="st-field">
              <span className="st-field-label">Working directory (optional)</span>
              <TextField size="sm" monospace spellCheck={false} value={d.cwd} onChange={(e) => set({ cwd: e.target.value })} />
            </label>
          </>
        ) : (
          <>
            <label className="st-field">
              <span className="st-field-label">Server URL (Streamable HTTP)</span>
              <TextField size="sm" monospace spellCheck={false} value={d.url} placeholder="https://example.com/mcp" onChange={(e) => set({ url: e.target.value })} />
            </label>
            <label className="st-field">
              <span className="st-field-label">Headers (Name: value per line, e.g. for an API token)</span>
              <TextArea monospace rows={2} spellCheck={false} value={d.headers} placeholder="Authorization: Bearer …" onChange={(e) => set({ headers: e.target.value })} />
              <span className="st-hint">Stored in settings as plain text; redacted in exports.</span>
            </label>
          </>
        )}
        <div className="st-field">
          <span className="st-field-label">Approval</span>
          <Select<McpApprovalPolicy>
            ariaLabel="Approval policy"
            size="sm"
            width="full"
            value={d.approval}
            onChange={(v) => set({ approval: v })}
            options={APPROVAL_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: o.hint }))}
          />
        </div>
        <div className="st-inline">
          <span className="st-field-label">Timeout</span>
          <NumberField ariaLabel="Timeout in seconds" size="sm" min={5} max={3600} placeholder="120" value={d.timeoutSeconds} onChange={(v) => set({ timeoutSeconds: v })} />
          <span className="st-unit">s</span>
          <span className="st-grow" />
          <Switch checked={d.enabled} onChange={(v) => set({ enabled: v })} label="Enabled" />
          <span className="st-muted">Enabled</span>
        </div>
        {error && <InlineError message={error} />}
      </form>
    </Sheet>
  );
}

export function PasteJsonSheet(p: { onAdd: (servers: McpServerConfig[]) => void; onClose: () => void }): JSX.Element {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    try {
      p.onAdd(parseMcpJson(text));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Sheet
      open
      onClose={p.onClose}
      title="Paste connector JSON"
      footer={
        <div className="st-sheet-footer">
          <span className="st-grow" />
          <Button size="sm" variant="ghost" onClick={p.onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={!text.trim()} onClick={add}>
            Add connectors
          </Button>
        </div>
      }
    >
      <div className="st-form">
        <label className="st-field">
          <span className="st-field-label">An mcpServers config from a server's README, Claude Desktop, Cursor or VS Code</span>
          <TextArea
            monospace
            rows={10}
            spellCheck={false}
            autoFocus
            value={text}
            invalid={!!error}
            placeholder={MCP_EXAMPLES[0].json}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
          />
        </label>
        {error && <InlineError message={error} />}
        <div className="st-inline st-wrap">
          <span className="st-muted">Examples:</span>
          {MCP_EXAMPLES.map((ex) => (
            <Button key={ex.id} size="sm" variant="ghost" onClick={() => setText(JSON.stringify(JSON.parse(ex.json), null, 2))}>
              {ex.label}
            </Button>
          ))}
        </div>
        <div className="st-hint">A connector with the same name as an existing one replaces it.</div>
      </div>
    </Sheet>
  );
}
