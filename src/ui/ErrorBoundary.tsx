import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";
import { Icon } from "./icons";

interface Props {
  /** region name for logs, e.g. "pane:files", "settings:providers", "message" */
  region: string;
  children: ReactNode;
  compact?: boolean;
  onError?: (e: Error) => void;
}

interface State {
  error: Error | null;
  details: boolean;
  /** bumped by "Reload pane" to remount children */
  generation: number;
}

/** Per-region error boundary: "Couldn't render this · Show details · Reload pane" (reload remounts children via a key bump). */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, details: false, generation: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)), details: false };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const e = error instanceof Error ? error : new Error(String(error));
    console.error(`[ErrorBoundary:${this.props.region}]`, e, info.componentStack);
    try {
      this.props.onError?.(e);
    } catch {
      /* never let the reporter crash the fallback */
    }
  }

  private reload = (): void => {
    this.setState((s) => ({ error: null, details: false, generation: s.generation + 1 }));
  };

  private toggle = (): void => {
    this.setState((s) => ({ details: !s.details }));
  };

  render(): ReactNode {
    const { error, details, generation } = this.state;
    if (!error) return <Fragment key={generation}>{this.props.children}</Fragment>;
    const compact = !!this.props.compact;
    return (
      <div className={`ui-errbound${compact ? " ui-errbound--compact" : ""}`} role="alert" data-region={this.props.region}>
        <div className="ui-errbound-row">
          <Icon name="warning" size={14} className="ui-errbound-icon" />
          <span className="ui-errbound-msg">Couldn't render this</span>
          <span className="ui-errbound-sep" aria-hidden="true">
            ·
          </span>
          <button type="button" className="ui-errbound-link" onClick={this.toggle} aria-expanded={details}>
            {details ? "Hide details" : "Show details"}
          </button>
          <span className="ui-errbound-sep" aria-hidden="true">
            ·
          </span>
          <button type="button" className="ui-errbound-link" onClick={this.reload}>
            Reload pane
          </button>
        </div>
        {details && (
          <pre className="ui-errbound-details">
            {error.name}: {error.message}
            {error.stack ? `\n\n${error.stack}` : ""}
          </pre>
        )}
      </div>
    );
  }
}
