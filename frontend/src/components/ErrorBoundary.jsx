import { Component } from 'react';
import { AlertTriangle } from 'lucide-react';

/**
 * Catches render errors in a section of the app so one broken page shows a
 * message instead of blanking the whole screen white.
 * Pass `resetKey` (e.g. the current pathname) to clear the error on navigation.
 */
export class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Page crashed:', error, info?.componentStack);
  }

  componentDidUpdate(prevProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-6 text-center">
        <AlertTriangle className="mx-auto mb-3 h-8 w-8 text-destructive" />
        <p className="font-semibold">Something went wrong showing this page.</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Try reloading. If it keeps happening, please let the Tafuta team know.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          Reload page
        </button>
      </div>
    );
  }
}
