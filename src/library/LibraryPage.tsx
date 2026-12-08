// Library page (§2.13b): left nav Assistants · Prompts · Projects · Memory; each tab in its own ErrorBoundary.
// Lazy chunk: loaded through the LibraryPage wrapper in ./index.ts.
import { useCallback, useMemo } from "react";
import type { LibraryTab } from "../core/types";
import { useStore } from "../state/createStore";
import { useUi } from "../state/hooks";
import { artifactStore, convStore, libraryStore, msgStore, uiStore } from "../state/stores";
import { closePage, openPage } from "../state/ui";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { Icon, type IconName } from "../ui/icons";
import { ARTIFACTS_TAB_ITEM, ArtifactsTab, collectLoadedImages } from "./ArtifactsTab";
import { AssistantsTab } from "./AssistantsTab";
import { listAssistants } from "./actions";
import { MemoryTab } from "./MemoryTab";
import { ProjectsTab } from "./ProjectsTab";
import { PromptsTab } from "./PromptsTab";
import "./library.css";

type PageTab = LibraryTab | "artifacts";

const NAV: { tab: PageTab; label: string; icon: IconName }[] = [
  { tab: "assistants", label: "Assistants", icon: "bot" },
  { tab: "prompts", label: "Prompts", icon: "book" },
  { tab: "projects", label: "Projects", icon: "folder" },
  { tab: "memory", label: "Memory", icon: "brain" },
  { tab: "artifacts", label: "Artifacts", icon: "artifact" },
];

export default function LibraryPage(): JSX.Element {
  const page = useUi((s) => s.page);
  const isArtifacts = page.kind === "library" && page.itemId === ARTIFACTS_TAB_ITEM;
  const tab: PageTab = isArtifacts ? "artifacts" : page.kind === "library" ? page.tab : "assistants";
  const itemId = !isArtifacts && page.kind === "library" ? page.itemId : undefined;
  const lib = useStore(libraryStore, (s) => s);
  const artifacts = useStore(artifactStore, (s) => s.byId);
  const convs = useStore(convStore, (s) => s.byId);
  const byConv = useStore(msgStore, (s) => s.byConv);
  const counts = useMemo(
    () => ({
      assistants: listAssistants(lib.assistants).length,
      prompts: Object.keys(lib.prompts).length,
      projects: Object.values(lib.projects).filter((p) => !p.archived).length,
      memory: Object.keys(lib.memory).length,
      artifacts: Object.keys(artifacts).length + collectLoadedImages(byConv, convs).length,
    }),
    [lib.assistants, lib.prompts, lib.projects, lib.memory, artifacts, byConv, convs],
  );

  const select = useCallback((t: PageTab) => {
    if (t === "artifacts") openPage({ kind: "library", tab: "assistants", itemId: ARTIFACTS_TAB_ITEM });
    else openPage({ kind: "library", tab: t });
  }, []);
  // drop the deep-link id once the tab has handled it, so opening the same item again works
  const clearItem = useCallback(() => {
    const p = uiStore.get().page;
    if (p.kind === "library" && p.itemId !== undefined && p.itemId !== ARTIFACTS_TAB_ITEM) openPage({ kind: "library", tab: p.tab });
  }, []);

  return (
    <div className="lb-page">
      <nav className="lb-nav" aria-label="Library">
        <button type="button" className="lb-back" onClick={() => closePage()}>
          <Icon name="chevron-left" size={16} />
          <span>Back to app</span>
        </button>
        <h1 className="lb-nav-title">Library</h1>
        <ul className="lb-nav-list">
          {NAV.map((n) => (
            <li key={n.tab}>
              <button
                type="button"
                className={`lb-nav-item${n.tab === tab ? " is-active" : ""}`}
                aria-current={n.tab === tab ? "page" : undefined}
                onClick={() => select(n.tab)}
              >
                <Icon name={n.icon} size={16} />
                <span className="lb-nav-label">{n.label}</span>
                {counts[n.tab] > 0 && <span className="lb-nav-count">{counts[n.tab].toLocaleString()}</span>}
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <section className="lb-main" aria-label={NAV.find((n) => n.tab === tab)?.label}>
        <div className="lb-content">
          <ErrorBoundary key={tab} region={`library:${tab}`}>
            {tab === "assistants" && <AssistantsTab itemId={itemId} clearItem={clearItem} />}
            {tab === "prompts" && <PromptsTab itemId={itemId} clearItem={clearItem} />}
            {tab === "projects" && <ProjectsTab itemId={itemId} clearItem={clearItem} />}
            {tab === "memory" && <MemoryTab itemId={itemId} clearItem={clearItem} />}
            {tab === "artifacts" && <ArtifactsTab />}
          </ErrorBoundary>
        </div>
      </section>
    </div>
  );
}
