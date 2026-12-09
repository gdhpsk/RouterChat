// Audio & Video media players for assistant outputs and user video attachments.
import { memo } from "react";
import type { Attachment, GeneratedAudio, GeneratedVideo } from "../../core/types";
import { downloadBlob, safeFilename } from "../../core/format";
import { useBlobUrl } from "../../state/hooks";
import { Icon, IconButton } from "../../ui";
import { fmtBytes } from "../helpers";
import "./modalities.css";

function cleanMime(mime: string | undefined): string {
  return (mime ?? "").split(";")[0].trim().toLowerCase();
}

export function audioFormatLabel(mime: string | undefined): string {
  const m = cleanMime(mime);
  if (!m) return "AUDIO";
  if (m.includes("opus")) return "OPUS";
  if (m === "audio/mpeg" || m === "audio/mp3") return "MP3";
  if (m === "audio/wav" || m === "audio/x-wav" || m === "audio/wave") return "WAV";
  if (m === "audio/flac" || m === "audio/x-flac") return "FLAC";
  if (m === "audio/ogg") return "OGG";
  if (m === "audio/webm") return "WEBM";
  if (m === "audio/aac") return "AAC";
  if (m === "audio/mp4" || m === "audio/x-m4a" || m === "audio/m4a") return "M4A";
  if (m === "audio/pcm" || m === "audio/l16") return "PCM";
  const sub = m.split("/")[1]?.replace(/^x-/, "");
  return sub ? sub.toUpperCase() : "AUDIO";
}

export function audioExtension(mime: string | undefined): string {
  const m = cleanMime(mime);
  if (m.includes("opus")) return "opus";
  if (m === "audio/mpeg" || m === "audio/mp3") return "mp3";
  if (m === "audio/wav" || m === "audio/x-wav" || m === "audio/wave") return "wav";
  if (m === "audio/flac" || m === "audio/x-flac") return "flac";
  if (m === "audio/ogg") return "ogg";
  if (m === "audio/webm") return "webm";
  if (m === "audio/aac") return "aac";
  if (m === "audio/mp4" || m === "audio/x-m4a" || m === "audio/m4a") return "m4a";
  if (m === "audio/pcm" || m === "audio/l16") return "pcm";
  const sub = m.split("/")[1]?.replace(/^x-/, "").replace(/[^a-z0-9]/g, "");
  return sub || "wav";
}

export function videoExtension(mime: string | undefined): string {
  const m = cleanMime(mime);
  if (m === "video/mp4") return "mp4";
  if (m === "video/webm") return "webm";
  if (m === "video/quicktime") return "mov";
  if (m === "video/ogg") return "ogv";
  if (m === "video/x-matroska") return "mkv";
  const sub = m.split("/")[1]?.replace(/^x-/, "").replace(/[^a-z0-9]/g, "");
  return sub || "mp4";
}

export function videoFormatLabel(mime: string | undefined): string {
  return videoExtension(mime).toUpperCase();
}

export function formatMediaDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  if (sec < 60) {
    const rounded = Number.isInteger(sec) ? String(sec) : sec.toFixed(1).replace(/\.0$/, "");
    return `${rounded}s`;
  }
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

async function downloadMedia(url: string, filename: string): Promise<void> {
  try {
    const res = await fetch(url);
    const blob = await res.blob();
    downloadBlob(filename, blob);
  } catch {
    if (typeof document === "undefined") return;
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}

function AudioCard({
  item,
  index,
  total,
  messageText,
}: {
  item: GeneratedAudio;
  index: number;
  total: number;
  messageText?: string;
}): JSX.Element {
  const src = useBlobUrl(item.ref);
  const fmt = audioFormatLabel(item.mime);
  const ext = audioExtension(item.mime);
  const transcript = item.transcript?.trim();
  const normalizedMsg = messageText?.trim() ?? "";
  const showTranscript = !!transcript && transcript !== normalizedMsg;
  const filename = `audio-${index + 1}.${ext}`;

  return (
    <div className="ch-media-card ch-audio-card" data-modality="audio">
      <div className="ch-media-head">
        <span className="ch-media-icon" aria-hidden="true">
          <Icon name="waveform" size={14} />
        </span>
        <span className="ch-media-title">{total > 1 ? `Audio clip ${index + 1}` : "Audio"}</span>
        <span className="ch-mod-badge">{fmt}</span>
        <span className="ch-mod-head-actions">
          <IconButton
            icon="download"
            size="xs"
            label={`Download audio (${fmt})`}
            disabled={!src}
            onClick={() => {
              if (src) void downloadMedia(src, filename);
            }}
          />
        </span>
      </div>
      <div className="ch-audio-body">
        {src ? (
          <audio className="ch-audio-el" controls preload="metadata" src={src} />
        ) : (
          <div className="ch-media-loading">Loading audio…</div>
        )}
      </div>
      {showTranscript && (
        <details className="ch-audio-transcript">
          <summary className="ch-audio-transcript-summary">
            <Icon name="chevron-right" size={12} className="ch-mod-chev" />
            <span>Transcript</span>
          </summary>
          <p className="ch-audio-transcript-text">{transcript}</p>
        </details>
      )}
    </div>
  );
}

export interface AudioBlockProps {
  audio: GeneratedAudio[];
  messageText?: string;
}

export const AudioBlock = memo(function AudioBlock({ audio, messageText }: AudioBlockProps) {
  if (!audio.length) return null;
  return (
    <div className="ch-media-stack" role="group" aria-label="Generated audio">
      {audio.map((item, i) => (
        <AudioCard key={item.id ?? `${i}:${item.ref.slice(0, 64)}`} item={item} index={i} total={audio.length} messageText={messageText} />
      ))}
    </div>
  );
});

function VideoCard({ item, index, total }: { item: GeneratedVideo; index: number; total: number }): JSX.Element {
  const src = useBlobUrl(item.ref);
  const posterSrc = useBlobUrl(item.posterRef);
  const fmt = videoFormatLabel(item.mime);
  const ext = videoExtension(item.mime);
  const dur = item.durationSec !== undefined ? formatMediaDuration(item.durationSec) : "";
  const filename = `video-${index + 1}.${ext}`;

  return (
    <figure className="ch-media-card ch-video-card" data-modality="video" style={{ margin: 0 }}>
      <figcaption className="ch-media-head">
        <span className="ch-media-icon" aria-hidden="true">
          <Icon name="video" size={14} />
        </span>
        <span className="ch-media-title">{total > 1 ? `Video ${index + 1}` : "Video"}</span>
        <span className="ch-mod-badge">{fmt}</span>
        {dur && <span className="ch-mod-badge">{dur}</span>}
        <span className="ch-mod-head-actions">
          <IconButton
            icon="download"
            size="xs"
            label={`Download video (${fmt})`}
            disabled={!src}
            onClick={() => {
              if (src) void downloadMedia(src, filename);
            }}
          />
        </span>
      </figcaption>
      <div className="ch-video-frame">
        {src ? (
          <video className="ch-video-el" controls playsInline preload="metadata" src={src} poster={posterSrc} />
        ) : (
          <div className="ch-media-loading ch-video-ph">Loading video…</div>
        )}
      </div>
    </figure>
  );
}

export interface VideoBlockProps {
  videos: GeneratedVideo[];
}

export const VideoBlock = memo(function VideoBlock({ videos }: VideoBlockProps) {
  if (!videos.length) return null;
  return (
    <div className="ch-media-stack" role="group" aria-label="Generated video">
      {videos.map((item, i) => (
        <VideoCard key={`${i}:${item.ref.slice(0, 64)}`} item={item} index={i} total={videos.length} />
      ))}
    </div>
  );
});

export interface UserVideoAttachmentProps {
  attachment: Attachment;
}

export const UserVideoAttachment = memo(function UserVideoAttachment({ attachment }: UserVideoAttachmentProps) {
  const src = useBlobUrl(attachment.dataUrl);
  const fmt = videoFormatLabel(attachment.mime);
  const ext = videoExtension(attachment.mime);
  const displayName = attachment.name || `video.${ext}`;

  return (
    <figure className="ch-media-card ch-user-video" data-attachment-kind="video" style={{ margin: 0 }}>
      <figcaption className="ch-media-head">
        <span className="ch-media-icon" aria-hidden="true">
          <Icon name="video" size={14} />
        </span>
        <span className="ch-media-title ch-user-video-name" title={attachment.path ?? displayName}>
          {displayName}
        </span>
        <span className="ch-mod-badge">{fmt}</span>
        {attachment.size > 0 && <span className="ch-media-meta">{fmtBytes(attachment.size)}</span>}
        {src && (
          <span className="ch-mod-head-actions">
            <IconButton
              icon="download"
              size="xs"
              label={`Download ${displayName}`}
              onClick={() => void downloadMedia(src, safeFilename(displayName))}
            />
          </span>
        )}
      </figcaption>
      <div className="ch-video-frame">
        {src ? (
          <video className="ch-video-el" controls playsInline preload="metadata" src={src} />
        ) : (
          <div className="ch-media-loading ch-video-ph">Video preview unavailable</div>
        )}
      </div>
    </figure>
  );
});
