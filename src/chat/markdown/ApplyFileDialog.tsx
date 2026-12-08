// "Apply to workspace file…" (§1.3 C7): diff preview of a code block against a workspace file, then write_file.
// Registered as custom overlay "chat-apply-file" with props { root, code, path }.
import { useEffect, useMemo, useState } from "react";
import type { DiffLine } from "../../core/types";
import { diffStats, lineDiff } from "../../core/diff";
import { filePreview, resolvePath } from "../../core/rust";
import { errorText } from "../../core/tauri";
import { Button, Dialog, DiffView, InlineError, Skeleton, TextField } from "../../ui";
import { writeWorkspaceFile } from "./codeActions";

type Loaded = { kind: "idle" } | { kind: "loading" } | { kind: "ready"; before: string; exists: boolean; rel: string } | { kind: "error"; message: string };

export function ApplyFileDialog({ props, onClose }: { props?: Record<string, unknown>; onClose: () => void }): JSX.Element {
  const root = typeof props?.root === "string" ? props.root : "";
  const code = typeof props?.code === "string" ? props.code : "";
  const [path, setPath] = useState(typeof props?.path === "string" ? props.path : "");
  const [target, setTarget] = useState(path);
  const [state, setState] = useState<Loaded>({ kind: "idle" });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const p = target.trim();
    if (!p || !root) {
      setState({ kind: "idle" });
      return;
    }
    let alive = true;
    setState({ kind: "loading" });
    (async () => {
      const r = await resolvePath(root, p);
      if (!r.inside) throw new Error("That path is outside the workspace folder.");
      if (r.exists && r.is_dir) throw new Error("That path is a folder.");
      if (!r.exists) return { kind: "ready" as const, before: "", exists: false, rel: r.rel || p };
      const prev = await filePreview(root, p, { maxBytes: 4 * 1024 * 1024 });
      if (prev.kind !== "text") throw new Error("That file isn't a text file.");
      if (prev.truncated) throw new Error("That file is too large to compare here.");
      return { kind: "ready" as const, before: prev.text ?? "", exists: true, rel: r.rel || p };
    })()
      .then((s) => alive && setState(s))
      .catch((e: unknown) => alive && setState({ kind: "error", message: errorText(e) }));
    return () => {
      alive = false;
    };
  }, [root, target]);

  const diff = useMemo<DiffLine[] | null>(() => (state.kind === "ready" ? lineDiff(state.before, code) : null), [state, code]);
  const stats = diff ? diffStats(diff) : null;
  const unchanged = state.kind === "ready" && state.before === code;

  const apply = async () => {
    if (state.kind !== "ready") return;
    setBusy(true);
    const ok = await writeWorkspaceFile(root, target.trim(), code);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="xl"
      title="Apply to workspace file"
      description="This writes the code block into the file. It isn't recorded in the session's undo history."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={state.kind !== "ready" || unchanged} onClick={() => void apply()}>
            {state.kind === "ready" && !state.exists ? "Create file" : "Apply"}
          </Button>
        </>
      }
    >
      <form
        className="md-apply-path"
        onSubmit={(e) => {
          e.preventDefault();
          setTarget(path);
        }}
      >
        <TextField
          monospace
          aria-label="File path relative to the workspace"
          placeholder="src/file.ts"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          onBlur={() => setTarget(path)}
        />
        <Button type="submit" variant="secondary">
          Compare
        </Button>
      </form>
      <div className="md-apply-body">
        {state.kind === "idle" && <div className="md-apply-hint">Enter the file to replace, relative to {root || "the workspace"}.</div>}
        {state.kind === "loading" && <Skeleton rows={6} delayMs={150} />}
        {state.kind === "error" && <InlineError message={state.message} />}
        {state.kind === "ready" && diff && (
          <>
            <div className="md-apply-hint">
              {state.exists ? `${state.rel}: +${stats?.added ?? 0} −${stats?.removed ?? 0}` : `${state.rel} will be created (${code.split("\n").length.toLocaleString()} lines)`}
              {unchanged ? " · no changes" : ""}
            </div>
            <DiffView lines={diff} path={state.rel} />
          </>
        )}
      </div>
    </Dialog>
  );
}
