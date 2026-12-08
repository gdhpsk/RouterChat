// Empty states (§2.15): new chat greeting with starters, favorites row, assistant picker slot and the
// Instructions chip; workspace folder card (git, AGENTS.md, permission mode; folder-missing variant);
// Workspace view with no folders.
import { memo, useEffect, useMemo, useState } from "react";
import type { Conversation, ModelRef } from "../core/types";
import { folderName, relativeTime } from "../core/format";
import { gitStatus, pathsExist, projectInstructions, type GitStatus } from "../core/rust";
import { MODE_INFO } from "../core/toolinfo";
import { newConversation, touchWorkspace, updateConversation, updateSettings } from "../state/actions";
import { useStore } from "../state/createStore";
import { useConversation, useSettings } from "../state/hooks";
import { libraryStore } from "../state/stores";
import { Button, Chip, EmptyState, Icon, runCommand, Skeleton, Slot } from "../ui";
import { effectiveKeys } from "../ui/registry/keymap";
import { modelName } from "./helpers";

const CHAT_STARTERS: { label: string; text: string }[] = [
  { label: "Explain a concept", text: "Explain " },
  { label: "Write code", text: "Write code that " },
  { label: "Brainstorm", text: "Brainstorm ideas for " },
  { label: "Compare", text: "Compare " },
];

const WORKSPACE_TASKS: { label: string; text: string }[] = [
  { label: "Explain this project", text: "Explain this project: what it does, how it is structured, and how to build and run it." },
  { label: "Find & fix a bug", text: "Find and fix the bug where " },
  { label: "Add tests", text: "Add tests for " },
  { label: "/review", text: "/review" },
];

const insert = (text: string) => void runCommand("composer.insert", text);

function FavoritesRow({ conv }: { conv: Conversation }): JSX.Element | null {
  const favorites = useSettings((s) => s.favorites);
  if (!favorites.length) return null;
  const pick = (ref: ModelRef) => updateConversation(conv.id, (c) => (c.model === ref ? c : { ...c, model: ref }));
  return (
    <div className="ch-favorites" aria-label="Favorite models">
      <span className="ch-favorites-label">Favorites</span>
      {favorites.slice(0, 6).map((ref) => (
        <button key={ref} type="button" className={`ch-fav${conv.model === ref ? " is-current" : ""}`} onClick={() => pick(ref)} aria-pressed={conv.model === ref} title={ref}>
          <Icon name="sparkles" size={12} />
          {modelName(ref)}
        </button>
      ))}
    </div>
  );
}

/** New chat: greeting, starters, favorites, assistant picker, Instructions chip. */
export const EmptyChat = memo(function EmptyChat({ convId }: { convId: string | null }) {
  const conv = useConversation(convId);
  const assistant = useStore(libraryStore, (s) => (conv?.assistantId ? s.assistants[conv.assistantId] : undefined));
  const starters = assistant?.starters?.length ? assistant.starters.slice(0, 4).map((t) => ({ label: t, text: t })) : CHAT_STARTERS;
  const hasInstructions = !!conv?.systemPrompt.trim();
  return (
    <div className="ch-empty ch-empty--chat">
      <div className="ch-greeting">
        {assistant ? (
          <>
            <div className="ch-greeting-title">
              <span className="ch-greeting-emoji" aria-hidden="true">
                {assistant.emoji}
              </span>{" "}
              {assistant.name}
            </div>
            {assistant.description && <div className="ch-greeting-sub">{assistant.description}</div>}
          </>
        ) : (
          <div className="ch-greeting-title">What can I help with?</div>
        )}
      </div>
      <div className="ch-starters">
        {starters.map((s) => (
          <button key={s.label} type="button" className="ch-starter" onClick={() => insert(s.text)} title={s.text}>
            {s.label}
          </button>
        ))}
      </div>
      {conv && <FavoritesRow conv={conv} />}
      <div className="ch-empty-chips">
        <Slot id="assistant-picker" props={{ convId }} />
        {convId && (
          <Chip
            icon="edit"
            tone={hasInstructions ? "accent" : "neutral"}
            onClick={() => void runCommand("chat.editInstructions")}
            title="Instructions for this chat"
          >
            {hasInstructions ? "Instructions set" : "Instructions"}
          </Chip>
        )}
      </div>
    </div>
  );
});

interface FolderInfo {
  exists: boolean | null;
  git: GitStatus | null;
  gitError: string | null;
  instructions: boolean | null;
}

function useFolderInfo(path: string | undefined): FolderInfo {
  const [info, setInfo] = useState<FolderInfo>({ exists: null, git: null, gitError: null, instructions: null });
  useEffect(() => {
    if (!path) return;
    let alive = true;
    setInfo({ exists: null, git: null, gitError: null, instructions: null });
    void pathsExist([path])
      .then(([exists]) => {
        if (!alive) return;
        setInfo((i) => ({ ...i, exists: !!exists }));
        if (!exists) return;
        gitStatus(path)
          .then((git) => alive && setInfo((i) => ({ ...i, git })))
          .catch((e: unknown) => alive && setInfo((i) => ({ ...i, gitError: e instanceof Error ? e.message : String(e) })));
        projectInstructions(path)
          .then((t) => alive && setInfo((i) => ({ ...i, instructions: !!t && !!t.trim() })))
          .catch(() => alive && setInfo((i) => ({ ...i, instructions: false })));
      })
      .catch(() => alive && setInfo((i) => ({ ...i, exists: true })));
    return () => {
      alive = false;
    };
  }, [path]);
  return info;
}

/** New workspace session: folder card + task chips; folder-missing variant. */
export const EmptyWorkspace = memo(function EmptyWorkspace({ conv }: { conv: Conversation }) {
  const path = conv.workspace;
  const info = useFolderInfo(path);
  const defaultMode = useSettings((s) => s.defaultAgentMode);
  const mode = conv.agentMode ?? defaultMode;
  if (!path) return <EmptyChat convId={conv.id} />;
  if (info.exists === false) {
    return (
      <div className="ch-empty ch-empty--workspace">
        <div className="ch-folder ch-folder--missing" role="alert">
          <div className="ch-folder-line">
            <Icon name="warning" size={16} />
            <span className="ch-folder-name">Folder not found</span>
            <span className="ch-folder-path" title={path}>
              {path}
            </span>
          </div>
          <div className="ch-folder-actions">
            <Button size="sm" variant="secondary" icon="folder-open" onClick={() => void runCommand("workspace.locate", path)}>
              Locate…
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void runCommand("chat.detach")}>
              Detach to chat
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                updateSettings((s) => ({ ...s, workspaces: s.workspaces.filter((w) => w.path.toLowerCase() !== path.toLowerCase()) }));
                void runCommand("chat.detach");
              }}
            >
              Remove
            </Button>
          </div>
        </div>
      </div>
    );
  }
  const git = info.git;
  const changed = git?.files.length ?? 0;
  const info2 = MODE_INFO[mode];
  return (
    <div className="ch-empty ch-empty--workspace">
      <div className="ch-folder">
        <div className="ch-folder-line">
          <Icon name="folder" size={16} />
          <span className="ch-folder-name">{folderName(path)}</span>
          <span className="ch-folder-path" title={path}>
            {path}
          </span>
        </div>
        <div className="ch-folder-line ch-folder-meta">
          {info.exists === null ? (
            <Skeleton rows={1} height={12} delayMs={300} />
          ) : (
            <>
              <Icon name="git-branch" size={14} />
              {git ? (
                !git.gitAvailable ? (
                  <span>Git not found on PATH</span>
                ) : !git.isRepo ? (
                  <span>Not a git repository</span>
                ) : (
                  <span>
                    {git.branch ?? "detached HEAD"} · {changed === 0 ? "no changes" : `${changed.toLocaleString()} changed file${changed === 1 ? "" : "s"}`}
                  </span>
                )
              ) : info.gitError ? (
                <span>Git status unavailable</span>
              ) : (
                <span>…</span>
              )}
              <span className="ch-dot-sep">·</span>
              {info.instructions === null ? (
                <span>…</span>
              ) : info.instructions ? (
                <span>
                  AGENTS.md <Icon name="check" size={12} />
                </span>
              ) : (
                <button type="button" className="ch-link-btn" onClick={() => insert("/init")}>
                  Create AGENTS.md with /init
                </button>
              )}
            </>
          )}
        </div>
        <div className={`ch-folder-line ch-folder-mode ch-risk--${info2.risk}`}>
          <Icon name="shield" size={14} />
          <span className="ch-folder-mode-label">{info2.label}:</span>
          <span className="ch-folder-mode-hint">{info2.hint}</span>
        </div>
      </div>
      <div className="ch-starters">
        {WORKSPACE_TASKS.map((s) => (
          <button key={s.label} type="button" className="ch-starter" onClick={() => insert(s.text)} title={s.text}>
            {s.label}
          </button>
        ))}
      </div>
    </div>
  );
});

/** Workspace view with no folders (or none active). */
export function NoFolders(): JSX.Element {
  const workspaces = useSettings((s) => s.workspaces);
  const recent = useMemo(() => [...workspaces].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.lastUsedAt - a.lastUsedAt).slice(0, 8), [workspaces]);
  const open = (path: string) => {
    touchWorkspace(path);
    newConversation({ mode: "workspace", workspace: path }, { reuseEmpty: true });
  };
  return (
    <div className="ch-empty ch-empty--nofolders">
      <EmptyState
        icon="folder-open"
        title="Open a folder to let an agent work in it"
        description="The agent reads, edits and runs commands only inside the folder you choose, and asks before risky steps."
        actions={
          <Button variant="primary" icon="folder-open" kbd={effectiveKeys("app.openFolder")[0]} onClick={() => void runCommand("app.openFolder")}>
            Open folder…
          </Button>
        }
      />
      {recent.length > 0 && (
        <div className="ch-recent">
          <div className="ch-recent-title">Recent folders</div>
          {recent.map((w) => (
            <button key={w.path} type="button" className="ch-recent-row" onClick={() => open(w.path)} title={w.path}>
              <Icon name={w.pinned ? "pin" : "folder"} size={14} />
              <span className="ch-recent-name">{w.name || folderName(w.path)}</span>
              <span className="ch-recent-path">{w.path}</span>
              <span className="ch-recent-time">{relativeTime(w.lastUsedAt)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
