import type { ReactNode } from "react";

export type Tone = "neutral" | "accent" | "info" | "warn" | "danger" | "ok";

export function Badge(p: { children: ReactNode; tone?: Tone }): JSX.Element {
  return <span className={`ui-badge ui-tone-${p.tone ?? "neutral"}`}>{p.children}</span>;
}
