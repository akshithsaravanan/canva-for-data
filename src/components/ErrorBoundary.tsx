import { Component, type ReactNode } from 'react';

/** If something breaks while drawing, show a plain message instead of a blank page. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="state" role="alert">
        <p className="state-title">This page ran into a problem and stopped.</p>
        <p className="state-sub">Your files weren’t changed. Reload the page to start again.</p>
        <button className="btn" onClick={() => location.reload()}>
          Reload the page
        </button>
      </div>
    );
  }
}
