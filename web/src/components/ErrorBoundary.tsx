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
      <div className="dv-grid-bg font-ui-sans flex h-full w-full items-center justify-center p-6 text-center">
        <div className="dv-card w-full max-w-md px-7 py-7">
          <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-[10px] border border-rose-200 bg-rose-50 text-rose-600">
            <AlertCircle className="h-5 w-5" />
          </div>
          <h3 className="text-[15px] font-bold tracking-tight text-slate-900">当前视图渲染异常</h3>
          <p className="font-mono-code mt-1.5 break-all text-xs leading-relaxed text-slate-500">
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
