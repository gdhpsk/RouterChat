// Context passed from a message to its Markdown blocks (code block actions, artifact cards).
import { createContext, useContext } from "react";

export interface MdContextValue {
  msgId: string | null;
  convId: string | null;
  /** absolute workspace folder (Workspace mode) for "Apply to file" / "Run in terminal" */
  workspace: string | null;
  /** message finished (artifact cards, collapse) */
  final: boolean;
}

export const MdContext = createContext<MdContextValue>({ msgId: null, convId: null, workspace: null, final: true });
export function useMdContext(): MdContextValue {
  return useContext(MdContext);
}
