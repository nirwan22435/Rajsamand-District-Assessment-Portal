import React, { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorRef: string;
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorRef: '',
    };
  }

  public static getDerivedStateFromError(error: Error): State {
    const errorRef = `ERR-${Date.now().toString(36).toUpperCase()}`;
    return { hasError: true, error, errorRef };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error(`[ErrorBoundary ${this.state.errorRef}] Uncaught React Error:`, error, errorInfo);
  }

  private handleSoftRecover = () => {
    this.setState({ hasError: false, error: null, errorRef: '' });
  };

  public render() {
    if (this.state.hasError) {
      const isDev = Boolean((import.meta as any).env?.DEV);

      return (
        <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-slate-800 border border-slate-700 rounded-2xl p-6 text-center space-y-4 shadow-2xl">
            <div className="w-14 h-14 bg-amber-500/20 text-amber-400 rounded-2xl flex items-center justify-center mx-auto">
              <AlertTriangle className="w-8 h-8" />
            </div>
            <h2 className="text-xl font-bold">Portal Render Recovered</h2>
            <p className="text-sm text-slate-300">
              An unexpected display issue occurred. Your saved progress is protected—try restoring the screen or reloading.
            </p>
            {this.state.errorRef && (
              <p className="text-xs font-mono text-slate-400">
                Reference ID: {this.state.errorRef}
              </p>
            )}
            {isDev && this.state.error && (
              <pre className="text-xs bg-slate-950 p-3 rounded-lg text-rose-300 text-left overflow-x-auto max-h-32">
                {this.state.error.message || String(this.state.error)}
              </pre>
            )}
            <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
              <button
                type="button"
                onClick={this.handleSoftRecover}
                className="flex-1 py-2.5 px-4 bg-slate-700 hover:bg-slate-600 text-white rounded-xl font-semibold flex items-center justify-center gap-2 transition-all cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Try Again</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  this.setState({ hasError: false, error: null, errorRef: '' });
                  window.location.reload();
                }}
                className="flex-1 py-2.5 px-4 bg-amber-600 hover:bg-amber-500 text-white rounded-xl font-bold flex items-center justify-center gap-2 transition-all cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Reload Page</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
