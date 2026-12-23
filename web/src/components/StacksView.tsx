import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Layers,
  Loader2,
  Play,
  Plus,
  RotateCw,
  Square,
  SquareTerminal,
} from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, ContainerAction, NotifyFn, StackSummary, Tab } from '../types';
import { actionLabel, errorMessage, firstPortLabel, shortImage, stackRatioBadgeClass, stateBadge } from '../utils';
import DeployStackModal from './DeployStackModal';
import DisconnectedState from './DisconnectedState';
import RefreshIconButton from './RefreshIconButton';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  refreshTick: number;
  focusStack?: string | null;
  onOpenContainer: (containerId: string, tab?: Tab) => void;
  onAddServer: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

export default function StacksView({
  serverId,
  isLocal,
  connecting = false,
  retrying = false,
  connected,
  connError,
  refreshTick,
  focusStack,
  onOpenContainer,
  onAddServer,
  onRetry,
  onResetHostKey,
  onNotify,
  onConfirm,
}: Props) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busyByStack, setBusyByStack] = useState<Record<string, ContainerAction>>({});
  const [deployOpen, setDeployOpen] = useState(false);
  const stackRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setExpanded({});
    setBusyByStack({});
  }, [serverId]);

  const { data: stacks, loading, reload } = useServerData<StackSummary[]>(
    serverId,
    api.listStacks,
    { initial: [], enabled: connected, refreshKey: refreshTick, keepPreviousData: true, onError: (msg) => onNotify(false, msg) },
  );

  useEffect(() => {
    if (!focusStack) return;
    setExpanded((cur) => ({ ...cur, [focusStack]: true }));
    stackRefs.current.get(focusStack)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focusStack, stacks.length]);

  const runStackAction = async (name: string, action: ContainerAction) => {
    if (busyByStack[name]) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    if (action === 'stop') {
      const ok = await onConfirm('停止编排项目', `确定停止编排项目「${name}」中的所有容器吗？`, {
        confirmLabel: '停止',
        danger: true,
      });
      if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    }
    setBusyByStack((cur) => ({ ...cur, [name]: action }));
    try {
      await api.stackAction(targetServer, name, action);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `编排项目「${name}」已${actionLabel(action)}`);
      await reload(targetServer);
    } catch (e) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) {
        onNotify(false, errorMessage(e));
      }
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) {
        setBusyByStack((cur) => {
          const next = { ...cur };
          delete next[name];
          return next;
        });
      }
    }
  };

  return (
    <div className="flex h-full flex-col bg-[#F7FAFE]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE5F2] bg-white px-5 py-3">
        <div>
          <h2 className="text-[15px] font-bold text-slate-900">Compose 编排</h2>
          <p className="mt-0.5 text-xs text-slate-500">管理 Compose 项目或粘贴 YAML 部署</p>
        </div>
        <div className="flex items-center gap-2">
          <RefreshIconButton
            loading={loading}
            disabled={!connected || loading}
            label="刷新编排列表"
            onClick={() => void reload(serverId)}
          />
          <button type="button" disabled={!connected} onClick={() => setDeployOpen(true)} className="dv-btn-primary">
            <Plus className="h-3.5 w-3.5" />
            部署 Compose
          </button>
        </div>
      </div>

      {!connected ? (
        <div className="min-h-0 flex-1">
          <DisconnectedState
            isLocal={isLocal}
            connecting={connecting}
            retrying={retrying}
            connError={connError}
            onAddServer={onAddServer}
            onRetry={onRetry}
            onResetHostKey={onResetHostKey}
          />
        </div>
      ) : (
      <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
        {loading && stacks.length === 0 ? (
          <div className="flex h-40 items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
            正在读取 Compose 项目…
          </div>
        ) : stacks.length === 0 ? (
          <div className="flex min-h-[280px] items-center justify-center py-6">
            <div className="dv-card w-full max-w-md px-7 py-7 text-center">
              <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-[10px] border border-[#D4E2F4] bg-[#F4F8FF] text-[#2563EB]">
                <Layers className="h-5 w-5" />
              </div>
              <p className="text-[15px] font-bold tracking-tight text-slate-900">暂无 Compose 编排项目</p>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
                点击右上角「部署 Compose」可直接通过 YAML 创建并启动服务栈。
              </p>
            </div>
          </div>
        ) : (
          stacks.map((st) => {
            const isOpen = expanded[st.name] ?? true;
            const busyAction = busyByStack[st.name] ?? null;
            const busy = busyAction !== null;
            const ctrs = Array.isArray(st.containers) ? st.containers : [];
            const focused = focusStack === st.name;
            return (
              <div
                key={st.name}
                ref={(el) => {
                  if (el) stackRefs.current.set(st.name, el);
                  else stackRefs.current.delete(st.name);
                }}
                className={`dv-card overflow-hidden ${
                  focused ? 'border-[#2563EB]/60 ring-2 ring-blue-100' : ''
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E7EEF7] px-4 py-3">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setExpanded((cur) => ({ ...cur, [st.name]: !isOpen }))}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    {isOpen ? (
                      <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                    ) : (
                      <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                    )}
                    <Layers className="h-4 w-4 shrink-0 text-[#2563EB]" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-bold text-slate-900">{st.name}</span>
                        <span
                          className={`tabular-nums shrink-0 rounded-[4px] px-1.5 py-0.5 text-[11px] font-semibold leading-none ${stackRatioBadgeClass(st)}`}
                        >
                          {st.running}/{st.total} 运行
                        </span>
                        {st.abnormal > 0 && (
                          <span className="tabular-nums shrink-0 rounded-[4px] bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-rose-600">
                            {st.abnormal} 异常
                          </span>
                        )}
                      </div>
                      {st.workingDir && (
                        <div className="font-mono-code mt-0.5 truncate text-[11px] text-slate-400">
                          {st.workingDir}
                        </div>
                      )}
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runStackAction(st.name, 'start')}
                      className="dv-btn-secondary dv-btn-sm text-emerald-700"
                    >
                      {busyAction === 'start' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
                      启动
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runStackAction(st.name, 'restart')}
                      className="dv-btn-secondary dv-btn-sm text-[#2563EB]"
                    >
                      {busyAction === 'restart' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCw className="h-3 w-3" />}
                      重启
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void runStackAction(st.name, 'stop')}
                      className="dv-btn-danger dv-btn-sm"
                    >
                      {busyAction === 'stop' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
                      停止
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <div className="divide-y divide-[#E7EEF7]">
                    {ctrs.map((c) => {
                      const badge = stateBadge(c.state, c.status);
                      const portChip = firstPortLabel(c.ports);
                      return (
                        <div
                          key={c.id}
                          className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs hover:bg-blue-50/40"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span className={`h-2 w-2 shrink-0 rounded-full ${badge.dot}`} />
                            <button
                              type="button"
                              onClick={() => onOpenContainer(c.id, 'logs')}
                              title="查看实时日志"
                              className="truncate font-semibold text-slate-900 hover:text-[#2563EB] hover:underline"
                            >
                              {c.name}
                            </button>
                            <span className="font-mono-code truncate rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
                              {shortImage(c.image)}
                            </span>
                            {portChip && (
                              <span className="font-mono-code hidden shrink-0 rounded bg-blue-50 px-1.5 py-0.5 text-[11px] text-[#2563EB] sm:inline">
                                {portChip}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-3">
                            <span className="hidden text-[11px] text-slate-500 md:inline">
                              {c.status}
                            </span>
                            <button
                              type="button"
                              disabled={c.state !== 'running'}
                              title={c.state === 'running' ? '打开容器终端' : '仅运行中容器可打开终端'}
                              onClick={() => onOpenContainer(c.id, 'terminal')}
                              className="dv-btn-tint dv-btn-sm px-2.5"
                            >
                              <SquareTerminal className="h-3 w-3" />
                              终端
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      )}

      <DeployStackModal
        open={deployOpen}
        serverId={serverId}
        isLocal={isLocal}
        onClose={() => setDeployOpen(false)}
        onDeployed={() => void reload(serverId)}
        onNotify={onNotify}
      />
    </div>
  );
}
