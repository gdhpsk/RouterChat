// Settings page (§2.13): left nav from the section registry, fuzzy search over every entry (plus Library entries),
// each section in its own ErrorBoundary. Lazy chunk: reached only through `SettingsPage` in ./index.ts.
import { Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { SettingsSection } from "../core/types";
import { useUi } from "../state/hooks";
import { closePage, openSettings } from "../state/ui";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { highlightMatch } from "../ui/highlight";
import { Icon } from "../ui/icons";
import { Skeleton } from "../ui/Skeleton";
import { TextField } from "../ui/TextField";
import { getSettingsSearchEntries, useSettingsSections } from "../ui/registry/settingsSections";
import { flattenHits, searchSettings, type SettingsSearchHit } from "./search";
import "./settings.css";

const FLASH_MS = 1600;

/** Scrolls the anchored element of the open section into view and flashes it (waits for lazy sections to render). */
function useAnchorFlash(container: RefObject<HTMLElement>, anchor: string | undefined, key: unknown): void {
  useEffect(() => {
    if (!anchor) return;
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const started = performance.now();
    const find = () => {
      const root = container.current;
      const sel = `[data-anchor="${CSS.escape(anchor)}"]`;
      const el = (root?.querySelector(sel) ?? document.getElementById(anchor)) as HTMLElement | null;
      if (el) {
        el.scrollIntoView({ block: "center", behavior: "auto" });
        el.classList.remove("is-flash");
        // restart the animation
        void el.offsetWidth;
        el.classList.add("is-flash");
        const focusable = el.querySelector<HTMLElement>("button, input, select, textarea, [tabindex]:not([tabindex='-1'])");
        focusable?.focus({ preventScroll: true });
        timer = setTimeout(() => el.classList.remove("is-flash"), FLASH_MS);
        return;
      }
      if (performance.now() - started < 4000) raf = requestAnimationFrame(find);
    };
    raf = requestAnimationFrame(find);
    return () => {
      cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
    };
  }, [container, anchor, key]);
}

export function SettingsPageImpl(): JSX.Element {
  const page = useUi((s) => s.page);
  const sections = useSettingsSections();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const contentRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const requested: SettingsSection = page.kind === "settings" ? page.section : "general";
  const anchor = page.kind === "settings" ? page.anchor : undefined;
  const current = sections.find((s) => s.id === requested) ?? sections[0];

  const trimmed = query.trim();
  const groups = useMemo(() => {
    if (!trimmed) return [];
    const internal = sections.map((s) => ({ id: s.id, title: s.title, entries: s.entries }));
    return searchSettings(trimmed, internal, getSettingsSearchEntries());
  }, [trimmed, sections]);
  const flat = useMemo(() => flattenHits(groups), [groups]);
  const navSections = useMemo(() => {
    if (!trimmed) return sections;
    const matched = new Set<SettingsSection>();
    for (const g of groups) {
      if (g.sectionId) matched.add(g.sectionId);
    }
    const q = trimmed.toLowerCase();
    for (const s of sections) {
      if (s.title.toLowerCase().includes(q)) matched.add(s.id);
    }
    return sections.filter((s) => matched.has(s.id));
  }, [trimmed, groups, sections]);

  useEffect(() => setCursor(0), [query]);
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [current?.id]);
  useAnchorFlash(contentRef, query ? undefined : anchor, page);

  const openHit = (h: SettingsSearchHit) => {
    if (h.open) {
      h.open();
      return;
    }
    if (h.sectionId) {
      setQuery("");
      openSettings(h.sectionId, h.anchor);
    }
  };

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" && flat.length) {
      e.preventDefault();
      setCursor((c) => Math.min(flat.length - 1, c + 1));
    } else if (e.key === "ArrowUp" && flat.length) {
      e.preventDefault();
      setCursor((c) => Math.max(0, c - 1));
    } else if (e.key === "Enter" && flat[cursor]) {
      e.preventDefault();
      openHit(flat[cursor]);
    } else if (e.key === "Escape" && query) {
      // clear the search first; a second Esc goes back (P09's page rule)
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
    }
  };

  const Comp = current?.component;
  let hitIndex = -1;

  return (
    <div className="st-page">
      <nav className="st-nav" aria-label="Settings sections">
        <button type="button" className="st-back" onClick={() => closePage()}>
          <Icon name="chevron-left" size={16} />
          <span>Back to app</span>
        </button>
        <h1 className="st-nav-title">Settings</h1>
        <div className="st-search">
          <TextField
            ref={searchRef}
            size="sm"
            icon="search"
            placeholder="Search settings"
            aria-label="Search settings"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
            aria-controls="st-results"
            aria-activedescendant={query && flat[cursor] ? `st-hit-${cursor}` : undefined}
          />
        </div>
        <ul className="st-nav-list" role="list">
          {navSections.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                className={`st-nav-item${s.id === current?.id && !query ? " is-active" : ""}`}
                aria-current={s.id === current?.id ? "page" : undefined}
                onClick={() => {
                  setQuery("");
                  openSettings(s.id);
                }}
              >
                <Icon name={s.icon} size={16} />
                <span>{s.title}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <div className="st-content" ref={contentRef}>
        <div className="st-inner">
          {query.trim() ? (
            <div id="st-results" className="st-results" role="listbox" aria-label="Search results">
              {groups.length === 0 && (
                <div className="st-empty">
                  No settings match “{query.trim()}”.
                </div>
              )}
              {groups.map((g) => (
                <section key={g.key} className="st-result-group" aria-label={g.title}>
                  <h2 className="st-result-title">
                    {g.external ? <Icon name="book" size={14} /> : null}
                    {g.title}
                  </h2>
                  {g.hits.map((h) => {
                    hitIndex++;
                    const i = hitIndex;
                    return (
                      <button
                        key={`${g.key}:${h.anchor ?? h.label}:${i}`}
                        id={`st-hit-${i}`}
                        type="button"
                        role="option"
                        aria-selected={i === cursor}
                        className={`st-result${i === cursor ? " is-cursor" : ""}`}
                        onMouseEnter={() => setCursor(i)}
                        onClick={() => openHit(h)}
                      >
                        <span className="st-result-label">{highlightMatch(h.label, query.trim())}</span>
                        {h.description && <span className="st-result-desc">{h.description}</span>}
                        <Icon name={h.open ? "external" : "chevron-right"} size={14} className="st-result-go" />
                      </button>
                    );
                  })}
                </section>
              ))}
            </div>
          ) : Comp && current ? (
            <ErrorBoundary key={current.id} region={`settings:${current.id}`}>
              <Suspense fallback={<Skeleton rows={6} />}>
                <Comp anchor={anchor} />
              </Suspense>
            </ErrorBoundary>
          ) : (
            <Skeleton rows={6} />
          )}
        </div>
      </div>
    </div>
  );
}
