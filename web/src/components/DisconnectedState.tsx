import { lazy, Suspense, type ReactNode } from 'react';
import { Plus, RefreshCw, ShieldAlert } from 'lucide-react';
import { friendlyConnError } from '../utils';
import Badge from './Badge';
import LatticeLoader from './fx/LatticeLoader';
import StatusMark from './fx/StatusMark';

const Radar = lazy(() => import('./fx/Radar'));

interface Props {
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connError?: string;
  icon?: ReactNode;
  tagLabel?: string;
  title?: string;
  description?: string;
  onAddServer: () => void;
  onRetry?: () => void;
  onResetHostKey?: () => void;
}

/** 未连接或仅限远程 SSH 时的统一引导卡片（集成 Radar 扫描与 StatusMark 错误动画）。 */
export default function DisconnectedState({
  isLocal,
  connecting = false,
  retrying = false,
  connError = '',
  icon,
  tagLabel,
  title,
  description,
  onAddServer,
  onRetry,
  onResetHostKey,
}: Props) {
  if (connecting && !tagLabel) {
    return (
      <div className="dv-hero-backdrop font-ui-sans relative flex h-full items-center justify-center overflow-hidden p-6">
        <div className="relative flex flex-col items-center justify-center gap-3">
          <div className="relative flex h-[280px] w-[280px] items-center justify-center">
            <Suspense fallback={null}>
              <Radar state="scanning" size={280} className="absolute inset-0" />
            </Suspense>
            <div className="relative z-10 flex flex-col items-center gap-3 rounded-xl border border-line bg-surface/90 px-6 py-4 shadow-sm backdrop-blur-sm">
              <LatticeLoader />
              <span className="text-xs font-medium text-fg-2">
                正在连接{isLocal ? '本机 Docker 引擎' : '远程 SSH 主机'}…
              </span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const isHostKeyAlert = Boolean(onResetHostKey);
  const resolvedIcon =
    icon ??
    (isHostKeyAlert ? (
      <ShieldAlert className="h-5 w-5" />
    ) : (
      <StatusMark variant="error" className="h-5 w-5" />
    ));
  const resolvedTag = tagLabel ?? (isLocal ? 'PIPE 未连接' : 'SSH 未连接');
  const resolvedTitle = title ?? (isLocal ? '本机未连接 Docker 引擎' : '当前远程主机未连接');
  const resolvedDescription = description ?? friendlyConnError(connError, isLocal);

  return (
    <div className="dv-hero-backdrop font-ui-sans relative flex h-full items-center justify-center overflow-hidden p-6">
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <Suspense fallback={null}>
          <Radar state="error" size={420} className="opacity-65" />
        </Suspense>
      </div>
      <div className="dv-view-in relative z-10 w-full max-w-md rounded-xl border border-line bg-surface/95 px-7 py-7 text-center shadow-md backdrop-blur-sm">
        <div
          className={`mx-auto mb-3.5 flex h-10 w-10 items-center justify-center rounded-lg border ${
            isHostKeyAlert
              ? 'border-danger-border bg-danger-soft text-danger-fg'
              : 'border-danger-border bg-danger-soft text-danger-fg'
          }`}
        >
          {resolvedIcon}
        </div>
        <Badge tone={isHostKeyAlert ? 'danger' : 'neutral'} dot>
          {resolvedTag}
        </Badge>
        <p className="mt-3 text-base font-semibold text-fg">{resolvedTitle}</p>
        <p className="mt-1.5 break-words text-xs leading-relaxed text-fg-3">
          {resolvedDescription}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {onRetry && (
            <button type="button" disabled={retrying} onClick={onRetry} className="dv-btn-secondary">
              <RefreshCw className={`h-3.5 w-3.5 ${retrying ? 'animate-spin' : ''}`} />
              重试连接
            </button>
          )}
          {onResetHostKey && (
            <button type="button" onClick={onResetHostKey} className="dv-btn-danger">
              <ShieldAlert className="h-3.5 w-3.5" />
              重置主机指纹
            </button>
          )}
          <button type="button" onClick={onAddServer} className="dv-btn-primary">
            <Plus className="h-3.5 w-3.5" />
            添加远程 SSH 主机
          </button>
        </div>
      </div>
    </div>
  );
}
