// Artifact cards: "▣ index.html · HTML · Open" under a candidate fence, and the `artifact-card` slot.
import { memo, useMemo } from "react";
import { shallowEqual, useStore } from "../../state/createStore";
import { artifactStore } from "../../state/stores";
import { openArtifact } from "../../state/ui";
import { Button, Icon } from "../../ui";
import { artifactIndex, fenceCandidate, typeLabel, versionKey } from "./detect";
import { ensureArtifact } from "./sync";
import "./artifacts.css";

/** Slot `artifact-card` ({ artifactId }): a card for a stored artifact. */
export const ArtifactCard = memo(function ArtifactCard({ artifactId }: { artifactId: string }): JSX.Element | null {
  const a = useStore(artifactStore, (s) => s.byId[artifactId]);
  if (!a) return null;
  const n = a.versions.length;
  return (
    <div className="ar-card" role="group" aria-label={`Artifact ${a.title}`}>
      <span className="ar-card-icon" aria-hidden="true">
        <Icon name="artifact" size={14} />
      </span>
      <span className="ar-card-title" title={a.title}>
        {a.title}
      </span>
      <span className="ar-card-meta">
        {typeLabel(a.type)}
        {n > 1 ? ` · v${n}` : ""}
      </span>
      <Button size="sm" variant="ghost" onClick={() => openArtifact(a.id, null)}>
        Open
      </Button>
    </div>
  );
});

/** Card under a fenced block of a finished message; creates the artifact on Open when detection didn't run (older messages). */
export const FenceArtifactCard = memo(function FenceArtifactCard(p: { convId: string; msgId: string; lang: string; info: string; code: string }): JSX.Element | null {
  const cand = useMemo(() => fenceCandidate(p.lang, p.info, p.code), [p.lang, p.info, p.code]);
  const key = useMemo(() => versionKey(p.msgId, p.lang, p.code), [p.msgId, p.lang, p.code]);
  const hit = useStore(artifactStore, (s) => artifactIndex(s.byId).get(key), shallowEqual);
  const stored = useStore(artifactStore, (s) => (hit ? s.byId[hit.id] : undefined));
  if (!cand) return null;
  const title = stored?.title ?? cand.title;
  const type = stored?.type ?? cand.type;
  const versionLabel = stored && stored.versions.length > 1 && hit ? ` · v${hit.version + 1}/${stored.versions.length}` : "";
  const open = () => {
    const r = hit ?? ensureArtifact(p.convId, p.msgId, p.lang, p.info, p.code);
    if (r) openArtifact(r.id, r.version);
  };
  return (
    <div className="ar-card ar-card--fence" role="group" aria-label={`Artifact ${title}`}>
      <span className="ar-card-icon" aria-hidden="true">
        <Icon name="artifact" size={14} />
      </span>
      <span className="ar-card-title" title={title}>
        {title}
      </span>
      <span className="ar-card-meta">
        {typeLabel(type)}
        {versionLabel}
      </span>
      <Button size="sm" variant="ghost" onClick={open}>
        Open
      </Button>
    </div>
  );
});
