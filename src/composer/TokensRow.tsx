// Tokens row above the textarea: attachments (thumbnails), active tools (removable), "Planning" badge,
// image-mode aspect/size chips, and modality-specific quick parameter chips.
import { memo } from "react";
import type { Attachment, ChatTools, McpServerConfig, McpServerState } from "../core/types";
import { useBlobUrl } from "../state/hooks";
import { Chip } from "../ui/Chip";
import { Icon } from "../ui/icons";
import { Menu, type MenuItem } from "../ui/Menu";
import { resolveConnectors } from "./logic/permission";
import { ASPECTS, SIZES } from "./logic/imageMode";
import {
  SPEECH_FORMATS,
  SPEECH_SPEEDS,
  SPEECH_VOICES,
  VIDEO_ASPECTS,
  VIDEO_DURATIONS,
  VIDEO_RESOLUTIONS,
  type SpeechParamView,
  type VideoParamView,
} from "./logic/modality";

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

const KIND_ICON = { image: "image", pdf: "file", audio: "volume", video: "video", text: "file" } as const;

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
  speechMode?: SpeechParamView | null;
  videoMode?: VideoParamView | null;
  audioReply?: { enabled: boolean; voice: string } | null;
  decisionChip?: { label: string; open: boolean; removable: boolean } | null;
  rerankChip?: { count: number; open: boolean } | null;
  onToolOff: (which: "web" | "computer" | "connectors" | { connector: string } | "image") => void;
  onImageOption: (which: "aspect" | "size", value: string | null) => void;
  onSpeechOption?: (which: "voice" | "format" | "speed", value: string | number | null) => void;
  onVideoOption?: (which: "duration" | "resolution" | "aspectRatio", value: string | null) => void;
  onToggleAudioReply?: () => void;
  onAudioVoice?: (voice: string) => void;
  onToggleDecision?: () => void;
  onDisableDecision?: () => void;
  onToggleRerank?: () => void;
}

export const TokensRow = memo(function TokensRow(p: TokensRowProps): JSX.Element | null {
  const connectorIds = resolveConnectors(p.tools.connectors, p.servers);
  const named = p.servers.filter((s) => connectorIds.includes(s.id));
  const any =
    p.attachments.length ||
    p.tools.web ||
    p.tools.computer ||
    named.length ||
    p.planning ||
    p.imageMode ||
    p.speechMode ||
    p.videoMode ||
    p.audioReply ||
    p.decisionChip ||
    p.rerankChip;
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
      {p.speechMode && (
        <>
          <Menu
            items={SPEECH_VOICES.map<MenuItem>((v) => ({
              id: v,
              type: "radio",
              group: "speech-voice",
              label: v,
              checked: p.speechMode?.voice === v,
              onSelect: () => p.onSpeechOption?.("voice", v),
            }))}
            placement="top-start"
            trigger={
              <button type="button" className="cp-mini-chip" title="Speech voice">
                <Icon name="volume" size={12} />
                {p.speechMode.voice}
                <Icon name="chevron-down" size={12} />
              </button>
            }
          />
          <Menu
            items={SPEECH_FORMATS.map<MenuItem>((f) => ({
              id: f,
              type: "radio",
              group: "speech-format",
              label: f.toUpperCase(),
              checked: p.speechMode?.format === f,
              onSelect: () => p.onSpeechOption?.("format", f),
            }))}
            placement="top-start"
            trigger={
              <button type="button" className="cp-mini-chip" title="Audio format">
                {p.speechMode.format.toUpperCase()}
                <Icon name="chevron-down" size={12} />
              </button>
            }
          />
          <Menu
            items={SPEECH_SPEEDS.map<MenuItem>((sp) => ({
              id: String(sp),
              type: "radio",
              group: "speech-speed",
              label: sp === 1 ? "1.0×" : `${sp}×`,
              checked: p.speechMode?.speed === sp,
              onSelect: () => p.onSpeechOption?.("speed", sp),
            }))}
            placement="top-start"
            trigger={
              <button type="button" className="cp-mini-chip" title="Speech speed">
                {p.speechMode.speed === 1 ? "1.0×" : `${p.speechMode.speed}×`}
                <Icon name="chevron-down" size={12} />
              </button>
            }
          />
        </>
      )}
      {p.videoMode && (
        <>
          <Menu
            items={[
              { id: "auto", type: "radio", group: "vid-dur", label: "Model default", checked: p.videoMode.duration === null, onSelect: () => p.onVideoOption?.("duration", null) },
              ...VIDEO_DURATIONS.map<MenuItem>((d) => ({
                id: d,
                type: "radio",
                group: "vid-dur",
                label: `${d}s`,
                checked: p.videoMode?.duration === d,
                onSelect: () => p.onVideoOption?.("duration", d),
              })),
            ]}
            placement="top-start"
            trigger={
              <button type="button" className="cp-mini-chip" title="Video duration">
                <Icon name="video" size={12} />
                {p.videoMode.duration ? `${p.videoMode.duration}s` : "Duration"}
                <Icon name="chevron-down" size={12} />
              </button>
            }
          />
          <Menu
            items={[
              { id: "auto", type: "radio", group: "vid-res", label: "Model default", checked: p.videoMode.resolution === null, onSelect: () => p.onVideoOption?.("resolution", null) },
              ...VIDEO_RESOLUTIONS.map<MenuItem>((r) => ({
                id: r,
                type: "radio",
                group: "vid-res",
                label: r,
                checked: p.videoMode?.resolution === r,
                onSelect: () => p.onVideoOption?.("resolution", r),
              })),
            ]}
            placement="top-start"
            trigger={
              <button type="button" className="cp-mini-chip" title="Video resolution">
                {p.videoMode.resolution ?? "Resolution"}
                <Icon name="chevron-down" size={12} />
              </button>
            }
          />
          <Menu
            items={[
              { id: "auto", type: "radio", group: "vid-ar", label: "Model default", checked: p.videoMode.aspectRatio === null, onSelect: () => p.onVideoOption?.("aspectRatio", null) },
              ...VIDEO_ASPECTS.map<MenuItem>((ar) => ({
                id: ar,
                type: "radio",
                group: "vid-ar",
                label: ar,
                checked: p.videoMode?.aspectRatio === ar,
                onSelect: () => p.onVideoOption?.("aspectRatio", ar),
              })),
            ]}
            placement="top-start"
            trigger={
              <button type="button" className="cp-mini-chip" title="Video aspect ratio">
                {p.videoMode.aspectRatio ?? "Aspect"}
                <Icon name="chevron-down" size={12} />
              </button>
            }
          />
        </>
      )}
      {p.audioReply && (
        <>
          <button
            type="button"
            className={`cp-mini-chip${p.audioReply.enabled ? " is-active" : ""}`}
            aria-pressed={p.audioReply.enabled}
            title="Request spoken audio reply alongside text"
            onClick={p.onToggleAudioReply}
          >
            <Icon name="waveform" size={12} />
            Audio reply
          </button>
          {p.audioReply.enabled && (
            <Menu
              items={SPEECH_VOICES.map<MenuItem>((v) => ({
                id: v,
                type: "radio",
                group: "audio-voice",
                label: v,
                checked: p.audioReply?.voice === v,
                onSelect: () => p.onAudioVoice?.(v),
              }))}
              placement="top-start"
              trigger={
                <button type="button" className="cp-mini-chip" title="Audio reply voice">
                  {p.audioReply.voice}
                  <Icon name="chevron-down" size={12} />
                </button>
              }
            />
          )}
        </>
      )}
      {p.decisionChip && (
        <span className="cp-mini-chip-group">
          <button
            type="button"
            className={`cp-mini-chip${p.decisionChip.open ? " is-active" : ""}`}
            aria-expanded={p.decisionChip.open}
            title="Edit Decisions API rubric"
            onClick={p.onToggleDecision}
          >
            <Icon name="list-check" size={12} />
            {p.decisionChip.label}
          </button>
          {p.decisionChip.removable && (
            <button
              type="button"
              className="cp-att-x"
              aria-label="Disable Decisions rubric"
              onClick={p.onDisableDecision}
            >
              <Icon name="x" size={12} />
            </button>
          )}
        </span>
      )}
      {p.rerankChip && (
        <button
          type="button"
          className={`cp-mini-chip${p.rerankChip.open ? " is-active" : ""}`}
          aria-expanded={p.rerankChip.open}
          title="Edit candidate documents for reranking"
          onClick={p.onToggleRerank}
        >
          <Icon name="sort" size={12} />
          {p.rerankChip.count} {p.rerankChip.count === 1 ? "doc" : "docs"}
        </button>
      )}
    </div>
  );
});
