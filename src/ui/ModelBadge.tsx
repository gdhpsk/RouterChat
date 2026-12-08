import type { CSSProperties } from "react";

/** hue 0–359 from a string (FNV-1a) */
export function hueFromId(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 360;
}

/** "openrouter" → "O", "lm-studio" → "LS", "anthropic" → "A" */
export function monogram(id: string): string {
  const words = id.replace(/^[^a-z0-9]+/i, "").split(/[^a-z0-9]+/i).filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0][0].toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

/** monogram avatar, hue from id */
export function ModelBadge(p: { providerId: string; size?: 16 | 20 | 24 }): JSX.Element {
  const size = p.size ?? 20;
  const style = { width: size, height: size, ["--mb-h" as string]: String(hueFromId(p.providerId)) } as CSSProperties;
  return (
    <span className={`ui-model-badge ui-model-badge--${size}`} style={style} title={p.providerId} aria-hidden="true">
      {monogram(p.providerId)}
    </span>
  );
}
