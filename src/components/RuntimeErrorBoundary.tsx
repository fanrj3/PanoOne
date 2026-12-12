import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportRuntimeError } from "../lib/runtimeLogger";
import { RuntimeFailureScreen } from "./RuntimeFailureScreen";

export class RuntimeErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean; error: unknown }> {
  state = { failed: false, error: null };
  static getDerivedStateFromError(error: unknown) { return { failed: true, error }; }
  componentDidCatch(error: Error, info: ErrorInfo) {
    const renderingError = Object.assign(new Error(error.message), { cause: error });
    renderingError.stack = `${error.stack ?? ""}\n${info.componentStack ?? ""}`;
    reportRuntimeError(renderingError, "REACT_RENDER_FAILED", "react");
  }
  render() {
    return this.state.failed ? <RuntimeFailureScreen error={this.state.error} /> : this.props.children;
  }
}
