// Root application composition (SPEC §4.7, §5 P99). Kept under 200 lines; heavy pages & overlays are lazy.
import { Component, lazy, Suspense, type ErrorInfo, type ReactNode } from "react";
import { ChatView } from "./chat";
import { ComposerArea, ModelPickerHost } from "./composer";
import { copyText } from "./core/format";
import { AppLayout } from "./shell";
import { Button } from "./ui/Button";
import { Icon } from "./ui/icons";

const SettingsPage = lazy(() => import("./settings").then((m) => ({ default: m.SettingsPage })));
const LibraryPage = lazy(() => import("./library").then((m) => ({ default: m.LibraryPage })));
const Onboarding = lazy(() => import("./onboarding").then((m) => ({ default: m.Onboarding })));

interface CrashState {
  error: Error | null;
  componentStack: string;
  copied: boolean;
  showDetails: boolean;
}

/** Top-level error boundary with "Reload" and "Copy details" (§5 P99). Region boundaries live in each package. */
class AppErrorBoundary extends Component<{ children: ReactNode }, CrashState> {
  state: CrashState = { error: null, componentStack: "", copied: false, showDetails: false };

  static getDerivedStateFromError(error: unknown): Partial<CrashState> {
    return { error: error instanceof Error ? error : new Error(String(error)), copied: false };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const e = error instanceof Error ? error : new Error(String(error));
    console.error("[ErrorBoundary:app]", e, info.componentStack);
    this.setState({ componentStack: info.componentStack ?? "" });
  }

  private detailsText(): string {
    const { error, componentStack } = this.state;
    if (!error) return "";
    const parts = [`${error.name}: ${error.message}`];
    if (error.stack) parts.push(error.stack);
    if (componentStack.trim()) parts.push(`Component stack:${componentStack}`);
    return parts.join("\n\n");
  }

  private handleCopy = (): void => {
    void copyText(this.detailsText())
      .then(() => this.setState({ copied: true }))
      .catch(() => {});
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    const { error, copied, showDetails } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="rc-boot" role="alert">
        <div className="rc-boot-card">
          <div className="rc-boot-head">
            <span className="rc-boot-icon" aria-hidden="true">
              <Icon name="warning" size={16} />
            </span>
            <div>
              <h1 className="rc-boot-title">Something went wrong</h1>
              <p className="rc-boot-sub">{error.message || "An unexpected error occurred in RouterChat."}</p>
            </div>
          </div>
          <div className="rc-boot-actions">
            <Button variant="primary" icon="refresh" onClick={this.handleReload}>
              Reload
            </Button>
            <Button variant="secondary" icon="copy" onClick={this.handleCopy}>
              {copied ? "Copied details" : "Copy details"}
            </Button>
            <Button variant="ghost" onClick={() => this.setState((s) => ({ showDetails: !s.showDetails }))}>
              {showDetails ? "Hide details" : "Show details"}
            </Button>
          </div>
          {showDetails && <pre className="rc-boot-details">{this.detailsText()}</pre>}
        </div>
      </div>
    );
  }
}

export function App(): JSX.Element {
  return (
    <AppErrorBoundary>
      <AppLayout
        chatView={<ChatView />}
        composer={<ComposerArea />}
        settingsPage={
          <Suspense fallback={null}>
            <SettingsPage />
          </Suspense>
        }
        libraryPage={
          <Suspense fallback={null}>
            <LibraryPage />
          </Suspense>
        }
        onboarding={
          <Suspense fallback={null}>
            <Onboarding />
          </Suspense>
        }
        overlays={<ModelPickerHost />}
      />
    </AppErrorBoundary>
  );
}

export default App;
