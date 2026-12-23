import type { ReactNode } from 'react';
import { Plus, RefreshCw, ShieldAlert, Unplug } from 'lucide-react';
import { friendlyConnError } from '../utils';
import LatticeLoader from './fx/LatticeLoader';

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

/** 日志/编排/镜像/数据卷/网络/文件在主机未连接或仅限远程 SSH 时的统一空态引导卡片。 */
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
      <div className="dv-grid-bg font-ui-sans flex h-full items-center justify-center p-6">
        <div className="flex items-center gap-2.5 text-xs text-slate-500">
          <LatticeLoader />
          <span>正在连接{isLocal ? '本机 Docker 引擎' : '远程 SSH 主机'}…</span>
        </div>
      </div>
    );
  }
  const isHostKeyAlert = Boolean(onResetHostKey);
  const resolvedIcon =
    icon ?? (isHostKeyAlert ? <ShieldAlert className="h-5 w-5" /> : <Unplug className="h-5 w-5" />);
  const resolvedTag = tagLabel ?? (isLocal ? 'PIPE 未连接' : 'SSH 未连接');
  const resolvedTitle = title ?? (isLocal ? '本机未连接 Docker 引擎' : '当前远程主机未连接');
  const resolvedDescription = description ?? friendlyConnError(connError, isLocal);

  return (
    <div className="dv-grid-bg font-ui-sans flex h-full items-center justify-center p-6">
      <div className="dv-card w-full max-w-md px-7 py-7 text-center">
        <div
          className={`mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-[10px] border ${
            isHostKeyAlert
              ? 'border-rose-200 bg-rose-50 text-rose-600'
              : 'border-[#D4E2F4] bg-[#F4F8FF] text-[#2563EB]'
          }`}
        >
          {resolvedIcon}
        </div>
        <span
          className={`inline-flex h-5 items-center gap-1.5 rounded-[4px] border px-2 text-[11px] font-semibold ${
            isHostKeyAlert
              ? 'border-rose-200 bg-rose-50 text-rose-700'
              : 'border-blue-200 bg-blue-50 text-[#2563EB]'
          }`}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              isHostKeyAlert ? 'bg-rose-500' : 'bg-[#2563EB]/75'
            }`}
          />
          <span>{resolvedTag}</span>
        </span>
        <p className="mt-3 text-[15px] font-bold tracking-tight text-slate-900">
          {resolvedTitle}
        </p>
        <p className="mt-1.5 break-words text-xs leading-relaxed text-slate-500">
          {resolvedDescription}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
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
