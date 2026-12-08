// OverlayHost: renders uiStore.overlay for the built-in kinds (confirm, lightbox, json, shortcuts, computer-explainer,
// approval-review) and `custom` overlays from the registry (§4.6.7). `model-picker` is P11's ModelPickerHost.
// Also hosts the shell's own dialogs (move to project) and the project-editor / workspace-settings slots.
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { Conversation } from "../core/types";
import { copyText } from "../core/format";
import { useStore } from "../state/createStore";
import { useConversation, useUi } from "../state/hooks";
import { libraryStore, uiStore, type Overlay } from "../state/stores";
import { closeOverlay } from "../state/ui";
import { updateConversation, updateSettings } from "../state/actions";
import { Button, Checkbox, ConfirmDialog, Dialog, ErrorBoundary, Select } from "../ui";
import { Layer } from "../ui/registry/layers";
import { getOverlay, subscribeOverlays } from "../ui/registry/overlays";
import { Slot } from "../ui/registry/slots";
import { toast } from "../ui/registry/toastStore";
import { moveToProject } from "./services";
import { patchShell, useShell } from "./store";

const ShortcutsSheet = lazy(() => import("./ShortcutsSheet"));
const ReviewSheet = lazy(() => import("./ReviewSheet"));

export function OverlayHost() {
  const overlay = useUi((s) => s.overlay);
  return (
    <>
      {overlay && <OverlayView o={overlay} />}
      <ShellDialogs />
    </>
  );
}

function OverlayView({ o }: { o: Overlay }) {
  switch (o.kind) {
    case "confirm":
      return (
        <ErrorBoundary region="overlay:confirm" compact>
          <ConfirmDialog
            open
            title={o.title}
            message={<span className="sh-prewrap">{o.message}</span>}
            confirmLabel={o.confirmLabel}
            danger={o.danger}
            requireText={o.requireText}
            onConfirm={() => {
              o.onConfirm();
              if (uiStore.get().overlay === o) closeOverlay();
            }}
            onClose={() => {
              if (uiStore.get().overlay === o) closeOverlay();
            }}
          />
        </ErrorBoundary>
      );
    case "lightbox":
      return <Lightbox src={o.src} />;
    case "json":
      return <JsonDialog title={o.title} data={o.data} />;
    case "shortcuts":
      return (
        <ErrorBoundary region="overlay:shortcuts" compact>
          <Suspense fallback={null}>
            <ShortcutsSheet onClose={closeOverlay} />
          </Suspense>
        </ErrorBoundary>
      );
    case "computer-explainer":
      return <ComputerExplainer convId={o.convId} />;
    case "approval-review":
      return (
        <ErrorBoundary region="overlay:approval-review" compact>
          <Suspense fallback={null}>
            <ReviewSheet callId={o.callId} onClose={closeOverlay} />
          </Suspense>
        </ErrorBoundary>
      );
    case "custom":
      return <CustomOverlay id={o.id} props={o.props} />;
    default:
      // "model-picker" is rendered by P11's ModelPickerHost (passed to AppLayout as `overlays`)
      return null;
  }
}

/* ───────────────────────── custom overlays */

function CustomOverlay({ id, props }: { id: string; props?: Record<string, unknown> }) {
  const [, force] = useState(0);
  useEffect(() => subscribeOverlays(() => force((n) => n + 1)), []);
  const C = getOverlay(id);
  if (!C) {
    console.warn(`[shell] overlay "${id}" is not registered`);
    return null;
  }
  return (
    <Layer zIndex="dialog" onEscape={closeOverlay}>
      <ErrorBoundary region={`overlay:${id}`}>
        <C props={props} onClose={closeOverlay} />
      </ErrorBoundary>
    </Layer>
  );
}

/* ───────────────────────── lightbox */

function Lightbox({ src }: { src: string }) {
  return (
    <Layer zIndex="dialog" trapFocus onEscape={closeOverlay}>
      <div className="sh-lightbox" role="dialog" aria-modal="true" aria-label="Image" onClick={closeOverlay}>
        <img src={src} alt="" className="sh-lightbox-img" onClick={(e) => e.stopPropagation()} />
        <Button className="sh-lightbox-close" variant="secondary" size="sm" icon="close" onClick={closeOverlay} autoFocus>
          Close
        </Button>
      </div>
    </Layer>
  );
}

/* ───────────────────────── JSON viewer */

function JsonDialog({ title, data }: { title: string; data: unknown }) {
  const text = useMemo(() => {
    if (typeof data === "string") return data;
    if (Array.isArray(data) && data.every((x) => typeof x === "string")) return (data as string[]).join("\n");
    try {
      return JSON.stringify(data, null, 2);
    } catch {
      return String(data);
    }
  }, [data]);
  return (
    <Dialog
      open
      onClose={closeOverlay}
      title={title}
      size="lg"
      footer={
        <>
          <Button
            icon="copy"
            onClick={() => {
              void copyText(text).then(() => toast.show({ text: "Copied", tone: "ok" }));
            }}
          >
            Copy
          </Button>
          <Button variant="primary" onClick={closeOverlay}>
            Close
          </Button>
        </>
      }
    >
      <pre className="sh-json">{text}</pre>
    </Dialog>
  );
}

/* ───────────────────────── computer-use explainer (§2.16, ux-audit §4.10) */

function ComputerExplainer({ convId }: { convId: string }) {
  const conv = useConversation(convId);
  const [dontShow, setDontShow] = useState(true);
  const turnOn = () => {
    updateConversation(convId, (c: Conversation) => ({ ...c, tools: { ...c.tools, computer: true } }), { touch: false });
    if (dontShow) updateSettings((s) => ({ ...s, computer: { ...s.computer, explainerSeen: true } }));
    closeOverlay();
  };
  return (
    <Dialog
      open
      onClose={closeOverlay}
      title="Let the model use your computer?"
      description="It will see screenshots and move the mouse or type."
      size="md"
      footer={
        <>
          <span className="sh-dialog-left">
            <Checkbox checked={dontShow} onChange={setDontShow} label="Don't show again" />
          </span>
          <Button onClick={closeOverlay}>Cancel</Button>
          <Button variant="primary" onClick={turnOn} disabled={!conv}>
            Turn on for chat
          </Button>
        </>
      }
    >
      <ul className="sh-explainer">
        <li>It asks before each action unless you pick Full access.</li>
        <li>RouterChat minimizes while it works and comes back to ask.</li>
        <li>To stop instantly: press Esc in RouterChat or move the mouse to the top-left corner of the screen.</li>
      </ul>
    </Dialog>
  );
}

/* ───────────────────────── shell dialogs + slot hosts */

function ShellDialogs() {
  const move = useShell((s) => s.moveToProject);
  const projectEditor = useShell((s) => s.projectEditor);
  const wsSettings = useShell((s) => s.workspaceSettings);
  return (
    <>
      {move && <MoveToProjectDialog ids={move} />}
      {projectEditor && (
        <ErrorBoundary region="slot:project-editor" compact>
          <Slot
            id="project-editor"
            props={{ projectId: projectEditor.projectId, onClose: () => patchShell({ projectEditor: null }) }}
            fallback={<SlotMissing title="Projects" onClose={() => patchShell({ projectEditor: null })} />}
          />
        </ErrorBoundary>
      )}
      {wsSettings && (
        <ErrorBoundary region="slot:workspace-settings" compact>
          <Slot
            id="workspace-settings"
            props={{ path: wsSettings, onClose: () => patchShell({ workspaceSettings: null }) }}
            fallback={<SlotMissing title="Workspace settings" onClose={() => patchShell({ workspaceSettings: null })} />}
          />
        </ErrorBoundary>
      )}
    </>
  );
}

function SlotMissing({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title={title} size="sm" footer={<Button onClick={onClose}>Close</Button>}>
      <p className="sh-muted">This editor isn't available in this build.</p>
    </Dialog>
  );
}

function MoveToProjectDialog({ ids }: { ids: string[] }) {
  const projects = useStore(libraryStore, (s) => s.projects);
  const list = Object.values(projects)
    .filter((p) => !p.archived)
    .sort((a, b) => a.name.localeCompare(b.name));
  const first = useConversation(ids[0] ?? null);
  const [value, setValue] = useState<string>(first?.projectId ?? "");
  const close = () => patchShell({ moveToProject: null });
  return (
    <Dialog
      open
      onClose={close}
      title={ids.length === 1 ? "Move to project" : `Move ${ids.length} chats to a project`}
      size="sm"
      footer={
        <>
          <Button
            variant="ghost"
            icon="plus"
            onClick={() => {
              close();
              patchShell({ projectEditor: { projectId: null } });
            }}
          >
            New project…
          </Button>
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => {
              moveToProject(ids, value || null);
              close();
            }}
          >
            Move
          </Button>
        </>
      }
    >
      <Select
        ariaLabel="Project"
        width="full"
        value={value}
        onChange={setValue}
        options={[{ value: "", label: "No project" }, ...list.map((p) => ({ value: p.id, label: `${p.emoji ? `${p.emoji} ` : ""}${p.name}` }))]}
      />
    </Dialog>
  );
}
