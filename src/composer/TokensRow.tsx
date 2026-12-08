// Tokens row above the textarea: attachments (thumbnails), active tools (removable), "Planning" badge and the
// image-mode aspect/size chips.
import { memo } from "react";
import type { Attachment, ChatTools, McpServerConfig, McpServerState } from "../core/types";
import { useBlobUrl } from "../state/hooks";
import { Chip } from "../ui/Chip";
import { Icon } from "../ui/icons";
import { Menu, type MenuItem } from "../ui/Menu";
import { resolveConnectors } from "./logic/permission";
import { ASPECTS, SIZES } from "./logic/imageMode";

export interface PendingAttachment {
  att: Attachment;
  /** object URL of the picked/pasted file (images), revoked when removed */
  url?: string;
  /** true when the model can't take this input */
  unsupported?: boolean;
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const KIND_ICON = { image: "image", pdf: "file", audio: "volume", text: "file" } as const;

const AttachmentToken = memo(function AttachmentToken({ p, onRemove }: { p: PendingAttachment; onRemove: (id: string) => void }) {
  const ref = p.url ? undefined : p.att.thumbRef ?? (p.att.dataUrl?.startsWith("rcblob:") ? p.att.dataUrl : undefined);
  const blobUrl = useBlobUrl(ref);
  const src = p.url ?? blobUrl;
  const title = p.unsupported ? "The selected model can't take this input" : `${p.att.name} · ${p.att.mime} · ${fmtSize(p.att.size)}`;
  return (
    <span className={`cp-att${p.unsupported ? " is-warn" : ""}`} title={title}>
      {p.att.kind === "image" && src ? <img className="cp-att-thumb" src={src} alt="" /> : <Icon name={KIND_ICON[p.att.kind] ?? "file"} size={14} />}
      <span className="cp-att-name">{p.att.path ?? p.att.name}</span>
      <button type="button" className="cp-att-x" aria-label={`Remove ${p.att.name}`} onClick={() => onRemove(p.att.id)}>
        <Icon name="x" size={12} />
      </button>
    </span>
  );
});

export interface TokensRowProps {
  attachments: PendingAttachment[];
  onRemoveAttachment: (id: string) => void;
  tools: ChatTools;
  servers: McpServerConfig[];
  states: Record<string, McpServerState>;
  planning: boolean;
  imageMode: { aspect: string | null; size: string | null } | null;
  onToolOff: (which: "web" | "computer" | "connectors" | { connector: string } | "image") => void;
  onImageOption: (which: "aspect" | "size", value: string | null) => void;
}

export const TokensRow = memo(function TokensRow(p: TokensRowProps): JSX.Element | null {
  const connectorIds = resolveConnectors(p.tools.connectors, p.servers);
  const named = p.servers.filter((s) => connectorIds.includes(s.id));
  const any = p.attachments.length || p.tools.web || p.tools.computer || named.length || p.planning || p.imageMode;
  if (!any) return null;
  const optionItems = (which: "aspect" | "size", current: string | null): MenuItem[] => [
    { id: "auto", type: "radio", group: which, label: "Model default", checked: current === null, onSelect: () => p.onImageOption(which, null) },
    ...(which === "aspect" ? ASPECTS : SIZES).map<MenuItem>((v) => ({ id: v, type: "radio", group: which, label: v, checked: current === v, onSelect: () => p.onImageOption(which, v) })),
  ];
  return (
    <div className="cp-tokens" aria-label="Attachments and tools">
      {p.planning && (
        <Chip tone="accent" icon="plan" size="sm" title="Plan mode: the agent reads and proposes a plan; nothing changes until you approve">
          Planning
        </Chip>
      )}
      {p.attachments.map((a) => (
        <AttachmentToken key={a.att.id} p={a} onRemove={p.onRemoveAttachment} />
      ))}
      {p.tools.web && (
        <Chip icon="globe" size="sm" tone="accent" onRemove={() => p.onToolOff("web")} title="Web search is on for this chat">
          Web
        </Chip>
      )}
      {p.tools.connectors === "all" && named.length > 1 ? (
        <Chip icon="plug" size="sm" tone={named.some((s) => p.states[s.id]?.status === "error") ? "warn" : "accent"} onRemove={() => p.onToolOff("connectors")} title={named.map((s) => s.name).join(", ")}>
          {`All connectors (${named.length})`}
        </Chip>
      ) : (
        named.map((s) => {
          const st = p.states[s.id];
          return (
            <Chip
              key={s.id}
              icon="plug"
              size="sm"
              tone={st?.status === "error" ? "warn" : "accent"}
              onRemove={() => p.onToolOff({ connector: s.id })}
              title={st?.status === "error" ? `${s.name}: ${st.error ?? "error"}` : st?.status === "connecting" ? `${s.name}: connecting…` : `${s.name}${st?.tools.length ? ` · ${st.tools.length} tools` : ""}`}
            >
              {s.name}
            </Chip>
          );
        })
      )}
      {p.tools.computer && (
        <Chip icon="monitor" size="sm" tone="warn" onRemove={() => p.onToolOff("computer")} title="The model can see your screen and use the mouse and keyboard (asks first unless Full access)">
          Computer
        </Chip>
      )}
      {p.imageMode && (
        <>
          <Chip icon="image" size="sm" tone="accent" onRemove={() => p.onToolOff("image")} title="Image mode: the model is asked for images">
            Image
          </Chip>
          <Menu
            items={optionItems("aspect", p.imageMode.aspect)}
            placement="top-start"
            trigger={
              <button type="button" className="cp-mini-chip" title="Aspect ratio">
                {p.imageMode.aspect ?? "Aspect"}
                <Icon name="chevron-down" size={12} />
              </button>
            }
          />
          <Menu
            items={optionItems("size", p.imageMode.size)}
            placement="top-start"
            trigger={
              <button type="button" className="cp-mini-chip" title="Image size">
                {p.imageMode.size ?? "Size"}
                <Icon name="chevron-down" size={12} />
              </button>
            }
          />
        </>
      )}
    </div>
  );
});
