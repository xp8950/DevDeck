import { useRef, useState } from 'react';
import { CornerDownLeft, PlugZap, SquareTerminal } from 'lucide-react';
import { api } from '../api';
import Select from './Select';
import XTermSession, { type TermConnState, type XTermSessionHandle } from './XTermSession';

interface Props {
  serverId: string;
  containerId: string;
  running: boolean;
  visible?: boolean;
}

const QUICK_COMMANDS = [
  { label: 'ps aux', cmd: 'ps aux' },
  { label: '监听端口', cmd: 'ss -tulpn || netstat -tulpn' },
  { label: '磁盘 df', cmd: 'df -h' },
  { label: '内存 free', cmd: 'free -m || cat /proc/meminfo | head -n 5' },
  { label: '环境变量名', cmd: 'env | cut -d= -f1 | sort' },
  { label: '目录 ls', cmd: 'ls -la' },
] as const;

export default function TerminalPanel({ serverId, containerId, running, visible = true }: Props) {
  const termRef = useRef<XTermSessionHandle>(null);
  const [shell, setShell] = useState<'auto' | '/bin/bash' | '/bin/sh' | '/bin/ash'>('auto');
  const [connState, setConnState] = useState<TermConnState>('connecting');
  const [tick, setTick] = useState(0);

  const sendSnippet = (cmd: string) => {
    if (connState !== 'connected') return;
    termRef.current?.send(cmd + '\r');
    termRef.current?.focus();
  };

  if (!running) {
    return (
      <div className="dv-grid-bg flex h-full flex-col items-center justify-center p-8 text-center">
        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg bg-[#2563EB] text-white">
          <SquareTerminal className="h-5 w-5" />
        </div>
        <p className="text-sm font-semibold text-slate-900">容器当前未运行，无法进入终端</p>
        <p className="mt-1 text-xs text-slate-500">请先点击右上角「启动」按钮后再建立终端会话</p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DCE5F2] bg-[#F7FAFE] px-4 py-2 text-xs text-slate-700">
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700">
            <span
              className={`h-2 w-2 rounded-full ${
                connState === 'connected'
                  ? 'bg-emerald-500'
                  : connState === 'connecting'
                    ? 'bg-[#2563EB] dv-pulse'
                    : 'bg-rose-500'
              }`}
            />
            {connState === 'connected'
              ? '已连接'
              : connState === 'connecting'
                ? '连接中…'
                : '已断开'}
          </span>

          <Select
            ariaLabel="选择终端 Shell"
            value={shell}
            onChange={(v) => setShell(v as typeof shell)}
            options={[
              { value: 'auto', label: '自动（bash / sh）' },
              { value: '/bin/bash', label: '/bin/bash' },
              { value: '/bin/sh', label: '/bin/sh' },
              { value: '/bin/ash', label: '/bin/ash' },
            ]}
          />
        </div>

        <button
          type="button"
          onClick={() => setTick((t) => t + 1)}
          className="dv-btn-secondary"
        >
          <PlugZap className="h-3.5 w-3.5" />
          重连
        </button>
      </div>

      <XTermSession
        ref={termRef}
        connectKey={`${serverId}:${containerId}:${shell}:${tick}`}
        visible={visible}
        buildWsUrl={(cols, rows) => api.execWsUrl(serverId, containerId, shell, cols, rows)}
        onStateChange={setConnState}
      />

      <div className="dv-no-scrollbar flex shrink-0 items-center gap-2 overflow-x-auto border-t border-[#DCE5F2] bg-[#F7FAFE] px-4 py-2">
        <span className="shrink-0 text-xs font-medium text-slate-500">快捷命令</span>
        {QUICK_COMMANDS.map((q) => (
          <button
            key={q.label}
            type="button"
            disabled={connState !== 'connected'}
            onClick={() => sendSnippet(q.cmd)}
            title={q.cmd}
            className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-[#D4E2F4] bg-white px-2.5 text-xs font-medium text-slate-700 transition hover:border-[#2563EB] hover:bg-[#EFF6FF] hover:text-[#2563EB] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CornerDownLeft className="h-3 w-3 text-[#2563EB]" />
            {q.label}
          </button>
        ))}
      </div>
    </div>
  );
}
