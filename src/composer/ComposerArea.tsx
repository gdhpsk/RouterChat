// Composer for the active conversation (centered variant when the conversation is empty, §4.7).
import { useStore } from "../state/createStore";
import { useUi } from "../state/hooks";
import { convStore } from "../state/stores";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { Composer } from "./Composer";
import { FullAccessDialog } from "./parts";
import "./composer.css";

export function ComposerArea(): JSX.Element {
  const convId = useUi((s) => s.activeId);
  const exists = useStore(convStore, (s) => !!(convId && s.byId[convId]));
  return (
    <ErrorBoundary region="composer">
      {convId && exists ? <Composer key={convId} convId={convId} /> : null}
      <FullAccessDialog />
    </ErrorBoundary>
  );
}
