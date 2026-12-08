// Library ▸ Artifacts: cross-chat gallery of all artifacts (from artifactStore) and generated images in loaded chats.
import { useMemo, useState } from "react";
import type { Artifact, ArtifactType, Conversation } from "../core/types";
import { copyText, relativeTime } from "../core/format";
import { deleteArtifact, setActive } from "../state/actions";
import { useStore } from "../state/createStore";
import { useBlobUrl } from "../state/hooks";
import { artifactStore, convStore, msgStore, type ConvMessages } from "../state/stores";
import { closePage, confirm, highlightMessage, openArtifact, openOverlay } from "../state/ui";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { Icon, type IconName } from "../ui/icons";
import { IconButton } from "../ui/IconButton";
import { toast } from "../ui/registry/toastStore";
import { SearchField, TabHeader } from "./parts";
export { ARTIFACTS_TAB_ITEM } from "./actions";

export type ArtifactFilter = "all" | ArtifactType | "images";

export interface GeneratedImageItem {
  id: string;
  convId: string;
  msgId: string;
  src: string;
  convTitle: string;
  caption: string;
  createdAt: number;
}

const TYPE_META: Record<ArtifactType, { label: string; icon: IconName }> = {
  html: { label: "HTML", icon: "globe" },
  react: { label: "React", icon: "sparkles" },
  svg: { label: "SVG", icon: "image" },
  mermaid: { label: "Mermaid", icon: "branch" },
  markdown: { label: "Markdown", icon: "file" },
  code: { label: "Code", icon: "code" },
};

const TYPE_ORDER: ArtifactType[] = ["html", "react", "svg", "mermaid", "markdown", "code"];

/** Latest version of an artifact (or null if empty). */
export function latestVersion(a: Artifact) {
  return a.versions.length > 0 ? a.versions[a.versions.length - 1] : null;
}

/** Short preview snippet from an artifact's latest content. */
export function artifactSnippet(a: Artifact, maxLines = 4, maxChars = 220): string {
  const raw = latestVersion(a)?.content ?? "";
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l, i, arr) => l.trim().length > 0 || (i > 0 && i < arr.length - 1));
  const joined = lines.slice(0, maxLines).join("\n").trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Collects generated images from already-loaded conversations in msgStore (zero IndexedDB scans). */
export function collectLoadedImages(byConv: Record<string, ConvMessages>, convs: Record<string, Conversation>): GeneratedImageItem[] {
  const items: GeneratedImageItem[] = [];
  for (const convId of Object.keys(byConv)) {
    const entry = byConv[convId];
    if (!entry) continue;
    const convTitle = convs[convId]?.title || "Untitled chat";
    for (const msg of Object.values(entry.byId)) {
      if (!msg.images?.length) continue;
      const caption = msg.content.trim().split(/\r?\n/)[0]?.slice(0, 120) ?? "";
      msg.images.forEach((src, i) => {
        if (!src) return;
        items.push({
          id: `${convId}:${msg.id}:${i}`,
          convId,
          msgId: msg.id,
          src,
          convTitle,
          caption,
          createdAt: msg.createdAt,
        });
      });
    }
  }
  items.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1));
  return items;
}

/** Filter and sort artifacts newest-first by query (title, type, language, source chat) and optional type filter. */
export function filterArtifacts(
  list: Artifact[],
  convs: Record<string, Conversation>,
  opts: { query: string; type: ArtifactType | null },
): Artifact[] {
  const q = opts.query.trim().toLowerCase();
  return list
    .filter((a) => {
      if (opts.type && a.type !== opts.type) return false;
      if (!q) return true;
      const latest = latestVersion(a);
      const convTitle = convs[a.convId]?.title ?? "";
      return (
        a.title.toLowerCase().includes(q) ||
        a.type.toLowerCase().includes(q) ||
        TYPE_META[a.type].label.toLowerCase().includes(q) ||
        (latest?.language?.toLowerCase().includes(q) ?? false) ||
        convTitle.toLowerCase().includes(q)
      );
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
}

function GeneratedImageCard({ item }: { item: GeneratedImageItem }): JSX.Element {
  const url = useBlobUrl(item.src);
  return (
    <article className="lb-card lb-img-card" aria-label={item.caption || `Generated image from ${item.convTitle}`}>
      <button
        type="button"
        className="lb-img-thumb"
        disabled={!url}
        onClick={() => {
          if (url) openOverlay({ kind: "lightbox", src: url });
        }}
        title="Preview image"
      >
        {url ? <img src={url} alt={item.caption || item.convTitle} loading="lazy" /> : <Icon name="image" size={20} />}
      </button>
      <div className="lb-card-titles">
        <h3 className="lb-card-title">{item.caption || "Generated image"}</h3>
        <div className="lb-card-meta">
          <span className="lb-art-conv">{item.convTitle}</span>
          <span>· {relativeTime(item.createdAt)}</span>
        </div>
      </div>
      <div className="lb-card-actions">
        <Button size="sm" variant="secondary" icon="external" onClick={() => highlightMessage(item.convId, item.msgId)}>
          Open in chat
        </Button>
      </div>
    </article>
  );
}

export function ArtifactsTab(): JSX.Element {
  const artifactMap = useStore(artifactStore, (s) => s.byId);
  const convs = useStore(convStore, (s) => s.byId);
  const byConv = useStore(msgStore, (s) => s.byConv);

  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<ArtifactFilter>("all");

  const allArtifacts = useMemo(() => Object.values(artifactMap), [artifactMap]);
  const allImages = useMemo(() => collectLoadedImages(byConv, convs), [byConv, convs]);

  const typeCounts = useMemo(() => {
    const counts: Record<ArtifactType, number> = { html: 0, react: 0, svg: 0, mermaid: 0, markdown: 0, code: 0 };
    for (const a of allArtifacts) counts[a.type] = (counts[a.type] ?? 0) + 1;
    return counts;
  }, [allArtifacts]);

  const shownArtifacts = useMemo(
    () => (filter === "images" ? [] : filterArtifacts(allArtifacts, convs, { query: q, type: filter === "all" ? null : filter })),
    [allArtifacts, convs, q, filter],
  );

  const shownImages = useMemo(() => {
    if (filter !== "all" && filter !== "images") return [];
    const needle = q.trim().toLowerCase();
    if (!needle) return allImages;
    return allImages.filter((im) => im.convTitle.toLowerCase().includes(needle) || im.caption.toLowerCase().includes(needle) || "image".includes(needle));
  }, [allImages, filter, q]);

  const openInChat = async (a: Artifact) => {
    await setActive(a.convId);
    openArtifact(a.id);
    closePage();
  };

  const copyArtifact = async (a: Artifact) => {
    const content = latestVersion(a)?.content ?? "";
    try {
      await copyText(content);
      toast.show({ text: `Copied "${a.title}"`, tone: "ok" });
    } catch {
      toast.show({ text: "Could not copy to clipboard", tone: "danger" });
    }
  };

  const removeArtifact = async (a: Artifact) => {
    const vCount = a.versions.length;
    const ok = await confirm({
      title: "Delete artifact?",
      message: `Delete "${a.title}" (${vCount} version${vCount === 1 ? "" : "s"})? This cannot be undone.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    deleteArtifact(a.id);
    toast.show({ text: `Deleted "${a.title}"` });
  };

  const hasAny = allArtifacts.length > 0 || allImages.length > 0;
  const hasMatches = shownArtifacts.length > 0 || shownImages.length > 0;

  return (
    <div className="lb-tab">
      <TabHeader
        title="Artifacts"
        description="Documents, pages, diagrams, SVGs, code and generated images created across your chats."
      />

      {hasAny && (
        <>
          <div className="lb-toolbar">
            <SearchField value={q} onChange={setQ} placeholder="Search artifacts by title, type, language or chat" />
          </div>

          <div className="lb-tagbar" role="group" aria-label="Filter artifacts by type">
            <button type="button" className={`lb-tagfilter${filter === "all" ? " is-on" : ""}`} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
              All <span className="lb-tagcount">{(allArtifacts.length + allImages.length).toLocaleString()}</span>
            </button>
            {TYPE_ORDER.map((t) => (
              <button
                key={t}
                type="button"
                className={`lb-tagfilter${filter === t ? " is-on" : ""}`}
                aria-pressed={filter === t}
                onClick={() => setFilter((cur) => (cur === t ? "all" : t))}
              >
                {TYPE_META[t].label}
                {typeCounts[t] > 0 && <span className="lb-tagcount">{typeCounts[t].toLocaleString()}</span>}
              </button>
            ))}
            {allImages.length > 0 && (
              <button
                type="button"
                className={`lb-tagfilter${filter === "images" ? " is-on" : ""}`}
                aria-pressed={filter === "images"}
                onClick={() => setFilter((cur) => (cur === "images" ? "all" : "images"))}
              >
                Images <span className="lb-tagcount">{allImages.length.toLocaleString()}</span>
              </button>
            )}
          </div>
        </>
      )}

      {!hasAny ? (
        <EmptyState
          icon="artifact"
          title="No artifacts yet"
          description="Web pages, React components, SVGs, Mermaid diagrams, Markdown docs and code created in chats appear here."
        />
      ) : !hasMatches ? (
        <EmptyState
          icon="search"
          title="No artifacts match"
          description={q ? `Nothing matches "${q}".` : `No ${filter === "images" ? "generated images" : `${TYPE_META[filter as ArtifactType]?.label ?? filter} artifacts`} yet.`}
          compact
        />
      ) : (
        <>
          {shownArtifacts.length > 0 && (
            <div className="lb-cards" role="list" aria-label="Artifacts">
              {shownArtifacts.map((a) => {
                const meta = TYPE_META[a.type];
                const latest = latestVersion(a);
                const snippet = artifactSnippet(a);
                const convTitle = convs[a.convId]?.title || "Untitled chat";
                const versionCount = a.versions.length;
                const badge = a.type === "code" && latest?.language ? `${meta.label} · ${latest.language}` : meta.label;
                return (
                  <article key={a.id} id={`lb-art-${a.id}`} className="lb-card lb-art-card" role="listitem" aria-label={a.title}>
                    <div className="lb-card-top">
                      <span className="lb-card-emoji lb-art-icon" aria-hidden="true">
                        <Icon name={meta.icon} size={16} />
                      </span>
                      <div className="lb-card-titles">
                        <h3 className="lb-card-title" title={a.title}>
                          {a.title}
                        </h3>
                        <div className="lb-card-meta">
                          <span className="lb-art-badge">{badge}</span>
                          <span>· {versionCount} {versionCount === 1 ? "version" : "versions"}</span>
                          <span>· {relativeTime(a.updatedAt)}</span>
                        </div>
                      </div>
                    </div>

                    <div className="lb-art-source" title={convTitle}>
                      <Icon name="message" size={12} />
                      <span className="lb-art-conv">{convTitle}</span>
                    </div>

                    {snippet && <pre className="lb-art-snippet">{snippet}</pre>}

                    <div className="lb-card-actions">
                      <Button size="sm" variant="secondary" icon="external" onClick={() => void openInChat(a)}>
                        Open in chat
                      </Button>
                      <IconButton icon="copy" label={`Copy ${a.title}`} size="sm" onClick={() => void copyArtifact(a)} />
                      <IconButton icon="trash" label={`Delete ${a.title}`} size="sm" onClick={() => void removeArtifact(a)} />
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {shownImages.length > 0 && (
            <section className="lb-art-section" aria-label="Generated images">
              {filter === "all" && <h3 className="lb-mem-title">Generated images (loaded chats)</h3>}
              <div className="lb-cards lb-img-grid">
                {shownImages.map((im) => (
                  <GeneratedImageCard key={im.id} item={im} />
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
