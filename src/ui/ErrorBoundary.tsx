import { Component, type ErrorInfo, type ReactNode } from "react";
import { logs } from "../engine/ipc";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** Last line of defence: a render error shows a message instead of a blank window, and is logged. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    void logs.write(`[render] ${error.name}: ${error.message}\n${error.stack ?? ""}\n${info.componentStack ?? ""}`);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 bg-main p-8 text-center text-primary">
        <h1 className="text-xl font-semibold">Something went wrong</h1>
        <p className="selectable max-w-xl text-sm text-secondary">{this.state.error.message}</p>
        <p className="text-xs text-tertiary">Details were written to the logs folder (Settings → Data → Open folder).</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-fg"
        >
          Reload
        </button>
      </div>
    );
  }
}
