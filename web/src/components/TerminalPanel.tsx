import { useCallback, useEffect, useRef, useState } from 'react';
import { BookmarkPlus, CornerDownLeft, Pencil, PlugZap, Search, SquareTerminal } from 'lucide-react';
import { api } from '../api';
import type { ConfirmFn, NotifyFn, TerminalSnippet } from '../types';
import EmptyState from './EmptyState';
import Select from './Select';
import SnippetManagerModal, { SNIPPETS_CHANGED_EVENT } from './SnippetManagerModal';
import XTermSession, { type TermConnState, type XTermSessionHandle } from './XTermSession';

interface Props {
  serverId: string;
  containerId: string;
  running: boolean;
  visible?: boolean;
  onNotify?: NotifyFn;
  onConfirm?: ConfirmFn;
}

const QUICK_COMMANDS = [
  { label: 'ps aux', cmd: 'ps aux' },
  { label: '监听端口', cmd: 'ss -tulpn || netstat -tulpn' },
  { label: '磁盘 df', cmd: 'df -h' },
  { label: '内存 free', cmd: 'free -m || cat /proc/meminfo | head -n 5' },
  { label: '环境变量名', cmd: 'env | cut -d= -f1 | sort' },
  { label: '目录 ls', cmd: 'ls -la' },
] as const;

export default function TerminalPanel({
  serverId,
  containerId,
  running,
  visible = true,
  onNotify,
  onConfirm,
}: Props) {
  const termRef = useRef<XTermSessionHandle>(null);
  const [shell, setShell] = useState<'auto' | '/bin/bash' | '/bin/sh' | '/bin/ash'>('auto');
  const [connState, setConnState] = useState<TermConnState>('connecting');
  const [tick, setTick] = useState(0);
  const [snippets, setSnippets] = useState<TerminalSnippet[]>([]);
  const [snippetModalOpen, setSnippetModalOpen] = useState(false);

  const loadSnippets = useCallback(async () => {
    try {
      const list = await api.listTerminalSnippets('container');
      setSnippets(list);
    } catch {
      // 拉取失败不影响终端正常使用
    }
  }, []);

  useEffect(() => {
    void loadSnippets();
    const onChanged = () => void loadSnippets();
    window.addEventListener(SNIPPETS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(SNIPPETS_CHANGED_EVENT, onChanged);
  }, [loadSnippets]);

  useEffect(() => {
    if (!visible || !running) setSnippetModalOpen(false);
  }, [visible, running]);

  const sendSnippet = (cmd: string, autoRun = true) => {
    if (connState !== 'connected') return;
    termRef.current?.send(autoRun ? cmd + '\r' : cmd);
    termRef.current?.focus();
  };

  if (!running) {
    return (
      <div className="flex h-full items-center justify-center bg-bg p-6">
        <EmptyState
          icon={<SquareTerminal className="h-5 w-5" />}
          title="容器当前未运行，无法进入终端"
          description="请先点击右上角「启动」按钮后再建立终端会话。"
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-3 text-xs text-fg-2">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium leading-none text-fg">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                connState === 'connected'
                  ? 'bg-success'
                  : connState === 'connecting'
                    ? 'bg-accent dv-pulse'
                    : 'bg-danger'
              }`}
            />
            <span className="leading-none">
              {connState === 'connected'
                ? '已连接'
                : connState === 'connecting'
                  ? '连接中…'
                  : '已断开'}
            </span>
          </span>

          <Select
            size="xs"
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

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => termRef.current?.openSearch()}
            title="搜索终端输出 (Ctrl+F)"
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            <Search className="h-3.5 w-3.5" />
            搜索
          </button>
          <button
            type="button"
            onClick={() => setTick((t) => t + 1)}
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            <PlugZap className="h-3.5 w-3.5" />
            重连
          </button>
        </div>
      </div>

      <XTermSession
        ref={termRef}
        connectKey={`${serverId}:${containerId}:${shell}:${tick}`}
        visible={visible}
        buildWsUrl={(cols, rows) => api.execWsUrl(serverId, containerId, shell, cols, rows)}
        onStateChange={setConnState}
      />

      <div className="dv-no-scrollbar flex h-[var(--dv-footer-h)] shrink-0 items-center gap-1.5 overflow-x-auto border-t border-line bg-surface-2 px-3">
        {onNotify && onConfirm ? (
          <button
            type="button"
            onClick={() => setSnippetModalOpen(true)}
            title="管理自定义快捷命令片段"
            className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border border-line bg-surface px-2.5 text-xs font-medium text-fg-2 transition hover:border-line-strong hover:text-fg"
          >
            <BookmarkPlus className="h-3.5 w-3.5 text-fg-3" />
            快捷命令
          </button>
        ) : (
          <span className="shrink-0 text-xs font-medium text-fg-3">快捷命令</span>
        )}
        {snippets.map((s) => (
          <button
            key={s.id}
            type="button"
            disabled={connState !== 'connected'}
            onClick={() => sendSnippet(s.command, s.autoRun)}
            title={`${s.autoRun ? '点击立即执行' : '点击填充命令（不自动回车）'}：${s.command}`}
            className="dv-soft-accent-hover inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border border-accent-border bg-accent-soft px-2.5 text-xs font-medium text-accent-fg transition disabled:cursor-not-allowed disabled:opacity-40"
          >
            {s.autoRun ? (
              <CornerDownLeft className="h-3 w-3 shrink-0" />
            ) : (
              <Pencil className="h-3 w-3 shrink-0 text-warning-fg" />
            )}
            <span>{s.name}</span>
          </button>
        ))}
        {QUICK_COMMANDS.map((q) => (
          <button
            key={q.label}
            type="button"
            disabled={connState !== 'connected'}
            onClick={() => sendSnippet(q.cmd, true)}
            title={q.cmd}
            className="font-mono-code inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border border-line bg-surface px-2.5 text-xs text-fg-2 transition hover:border-line-strong hover:bg-surface-2 hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CornerDownLeft className="h-3 w-3 text-fg-3" />
            {q.label}
          </button>
        ))}
      </div>

      {snippetModalOpen && onNotify && onConfirm && (
        <SnippetManagerModal
          open={snippetModalOpen}
          defaultScope="container"
          onClose={() => setSnippetModalOpen(false)}
          onNotify={onNotify}
          onConfirm={onConfirm}
        />
      )}
    </div>
  );
}
