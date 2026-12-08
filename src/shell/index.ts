// P09 App shell (§4.7): AppLayout + registerShell. P99 also passes `shellEscape` to installKeymap as `onEscape`.
import "./shell.css";
import { registerShellRegistrations } from "./commands";

export { AppLayout, type AppLayoutProps } from "./AppLayout";
export { shellEscape, commandContext } from "./commands";

/** commands, command-context provider, pane opener (§4.7). Returns an unregister function. */
export function registerShell(): () => void {
  return registerShellRegistrations();
}
