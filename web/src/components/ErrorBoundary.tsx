import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertCircle, RotateCw } from 'lucide-react';

interface Props {
  children: ReactNode;
  resetKey?: string;
}

interface State {
  hasError: boolean;
  message: string;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || '页面渲染异常' };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[DevDeck ErrorBoundary]', error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: '' });
    }
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <div className="dv-hero-backdrop font-ui-sans flex h-full w-full items-center justify-center p-6 text-center">
        <div className="dv-card w-full max-w-md rounded-xl px-7 py-7 shadow-md">
          <div className="mx-auto mb-3.5 flex h-10 w-10 items-center justify-center rounded-lg border border-danger-border bg-danger-soft text-danger-fg">
            <AlertCircle className="h-5 w-5" />
          </div>
          <h3 className="text-base font-semibold text-fg">当前视图渲染异常</h3>
          <p className="font-mono-code mt-1.5 break-all text-xs leading-relaxed text-fg-3">
            {this.state.message}
          </p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, message: '' })}
            className="dv-btn-primary mt-5"
          >
            <RotateCw className="h-3.5 w-3.5" />
            重试渲染
          </button>
        </div>
      </div>
    );
  }
}
