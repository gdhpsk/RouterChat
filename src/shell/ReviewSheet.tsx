// Review sheet (overlay `approval-review`, lazy): a wide Sheet with the full DiffView (unified/split), the full
// command or JSON, and Allow / Always / Deny.
import { useEffect, useMemo } from "react";
import { folderName } from "../core/format";
import { useStore } from "../state/createStore";
import { convStore, runStore } from "../state/stores";
import { Button, DiffView, Icon, Sheet } from "../ui";
import { effectiveKeys } from "../ui/registry/keymap";
import { approvalSourceLabel } from "./model/attention";
import { decideApproval } from "./services";

function pretty(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

export default function ReviewSheet({ callId, onClose }: { callId: string; onClose: () => void }) {
  const a = useStore(runStore, (s) => s.approvals[callId]);
  const workspace = useStore(convStore, (s) => (a ? s.byId[a.convId]?.workspace : undefined));
  // decided elsewhere (phone, Agents sheet, keyboard): close
  useEffect(() => {
    if (!a) onClose();
  }, [a, onClose]);
  const json = useMemo(() => (a ? pretty(a.args) : ""), [a]);
  if (!a) return null;
  const decide = (d: "once" | "always" | "deny") => {
    decideApproval(a.callId, d);
    onClose();
  };
  const p = a.preview;
  return (
    <Sheet
      open
      onClose={onClose}
      title={a.title}
      width={760}
      footer={
        <>
          <Button variant="primary" kbd={effectiveKeys("approval.allow")[0]} onClick={() => decide("once")}>
            Allow
          </Button>
          {a.canAlways && <Button onClick={() => decide("always")}>Always allow</Button>}
          <Button variant="ghost" kbd={effectiveKeys("approval.deny")[0]} onClick={() => decide("deny")}>
            Deny
          </Button>
        </>
      }
    >
      <div className="sh-review">
        <div className="sh-review-meta">
          <span className="sh-approval-source">{approvalSourceLabel(a.source)}</span>
          {workspace && <span className="sh-muted">in {folderName(workspace)}</span>}
          <span className="sh-muted">· {a.risk}</span>
        </div>
        {a.reason && <p className="sh-review-reason">{a.reason}</p>}
        {a.outside.length > 0 && (
          <div className="sh-approval-outside">
            <Icon name="warning" size={12} /> Outside the folder:
            <ul>
              {a.outside.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </div>
        )}
        {p?.kind === "diff" && <DiffView lines={p.hunks} path={p.path} maxLines={2000} />}
        {p?.kind === "command" && (
          <>
            <h3 className="sh-caps">Command</h3>
            <pre className="sh-json">{p.command}</pre>
            {p.cwd && <p className="sh-muted sh-small">Working folder: {p.cwd}</p>}
          </>
        )}
        {p?.kind === "paths" && (
          <>
            <h3 className="sh-caps">Paths</h3>
            <ul className="sh-review-paths">
              {p.paths.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </>
        )}
        {p?.kind === "computer" && <p>{p.description}</p>}
        <h3 className="sh-caps">Arguments</h3>
        <pre className="sh-json">{p?.kind === "json" ? p.json : json}</pre>
      </div>
    </Sheet>
  );
}
