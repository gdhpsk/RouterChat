// Inspector pane "tune" (Alt+5): the Tune editor bound to the active conversation.
import type { PaneProps } from "../ui/registry/panes";
import { EmptyState } from "../ui";
import { TuneEditor } from "./TuneEditor";
import "./tune.css";

export default function TunePane(p: PaneProps): JSX.Element {
  if (!p.convId) {
    return (
      <div className="tn-pane">
        <EmptyState icon="sliders" title="Nothing to tune" description="Open or start a conversation to set its instructions and parameters." compact />
      </div>
    );
  }
  return (
    <div className="tn-pane">
      <TuneEditor mode="conversation" convId={p.convId} active={p.active} />
    </div>
  );
}
