import { Plus, RefreshCw } from 'lucide-react';
import { friendlyConnError } from '../utils';

interface Props {
  isLocal: boolean;
  connError: string;
  onAddServer: () => void;
  onRetry: () => void;
}

/** 编排/镜像/数据卷/网络/文件在主机未连接时的统一空态引导卡片，避免触发无意义的 502 弹窗报错。 */
export default function DisconnectedState({ isLocal, connError, onAddServer, onRetry }: Props) {
  return (
    <div className="dv-grid-bg flex h-full items-center justify-center p-6">
      <div className="dv-card max-w-md px-7 py-7 text-center">
        <span className="font-mono-code inline-flex h-5 items-center rounded-[4px] border border-blue-200 bg-blue-50 px-2 text-[11px] font-bold text-[#2563EB]">
          {isLocal ? 'PIPE 未连接' : 'SSH 未连接'}
        </span>
        <p className="mt-3 text-[14px] font-bold text-slate-900">
          {isLocal ? '本机未连接 Docker 引擎' : '当前远程主机未连接'}
        </p>
        <p className="mt-1.5 text-xs leading-5 text-slate-500">
          {friendlyConnError(connError, isLocal)}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <button type="button" onClick={onRetry} className="dv-btn-secondary">
            <RefreshCw className="h-3.5 w-3.5" />
            重试连接
          </button>
          <button type="button" onClick={onAddServer} className="dv-btn-primary">
            <Plus className="h-3.5 w-3.5" />
            添加远程 SSH 主机
          </button>
        </div>
      </div>
    </div>
  );
}
