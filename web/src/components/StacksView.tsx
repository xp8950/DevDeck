import { useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  FileCode2,
  FolderSearch,
  Layers,
  Loader2,
  Play,
  Plus,
  RotateCw,
  ScrollText,
  Square,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, ContainerAction, NotifyFn, StackSummary, Tab } from '../types';
import { actionLabel, errorMessage, firstPortLabel, shortImage, stateBadge } from '../utils';
import Badge from './Badge';
import DeployStackModal from './DeployStackModal';
import DisconnectedState from './DisconnectedState';
import EmptyState from './EmptyState';
import { Counter } from './fx/AnimatedText';
import LatticeLoader from './fx/LatticeLoader';
import TopProgressBar from './fx/TopProgressBar';

type StackBusyOp = ContainerAction | 'down';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  refreshTick: number;
  focusStack?: string | null;
  onReloadHost?: () => Promise<void> | void;
  onOpenContainer: (containerId: string, tab?: Tab) => void;
  onOpenFilePath?: (path: string) => void;
  onOpenStackLogs?: (stackName: string) => void;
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
  onReloadHost,
  onOpenContainer,
  onOpenFilePath,
  onOpenStackLogs,
  onAddServer,
  onRetry,
  onResetHostKey,
  onNotify,
  onConfirm,
}: Props) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busyByStack, setBusyByStack] = useState<Record<string, StackBusyOp>>({});
  const [deployOpen, setDeployOpen] = useState(false);
  const [editingStack, setEditingStack] = useState<StackSummary | null>(null);
  const stackRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setExpanded({});
    setBusyByStack({});
    setDeployOpen(false);
    setEditingStack(null);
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

  const syncAfterMutation = async (targetServer: string) => {
    const hostReload = activeServerRef.current === targetServer ? onReloadHost?.() : undefined;
    await Promise.all([reload(targetServer), hostReload]);
  };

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
      await syncAfterMutation(targetServer);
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

  const runDownStack = async (name: string) => {
    if (busyByStack[name]) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm(
      '下线 Compose 项目',
      `将对「${name}」执行 docker compose down，停止并移除该项目下的容器与默认网络（已持久化的数据卷与 YAML 文件不会被删除）。`,
      {
        confirmLabel: '长按下线',
        danger: true,
        holdToConfirm: true,
      },
    );
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    setBusyByStack((cur) => ({ ...cur, [name]: 'down' }));
    try {
      await api.downStack(targetServer, name);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `编排项目「${name}」已下线`);
      await syncAfterMutation(targetServer);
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

  const totalContainers = stacks.reduce((sum, s) => sum + s.total, 0);
  const abnormalStackCount = stacks.filter((s) => s.abnormal > 0).length;

  return (
    <main className="flex h-full flex-col bg-bg">
      <div className="dv-module-header shrink-0 px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold leading-tight tracking-tight text-fg">Compose 编排</h2>
            <div className="mt-1 flex items-center gap-3 text-caption leading-none tabular-nums text-fg-3">
              <span>项目 <strong className="font-semibold text-fg"><Counter value={stacks.length} /></strong></span>
              <span aria-hidden="true">·</span>
              <span>容器 <strong className="font-semibold text-fg-2"><Counter value={totalContainers} /></strong></span>
              {abnormalStackCount > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-danger-fg"><Counter value={abnormalStackCount} /> 异常</span>
                </>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!connected}
              onClick={() => {
                setEditingStack(null);
                setDeployOpen(true);
              }}
              className="dv-btn-primary h-8 px-3 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>部署 Compose</span>
            </button>
          </div>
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
        <div className="relative flex min-h-0 flex-1 flex-col">
          <TopProgressBar visible={loading && stacks.length > 0} ariaLabel="正在刷新编排项目" />
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
          {loading && stacks.length === 0 ? (
            <div className="flex h-40 items-center justify-center text-xs text-fg-3">
              <LatticeLoader label="正在读取 Compose 项目…" />
            </div>
          ) : stacks.length === 0 ? (
            <div className="flex min-h-[300px] items-center justify-center py-6">
              <EmptyState
                icon={<Layers className="h-5 w-5" />}
                title="暂无 Compose 编排项目"
                description="通过 Compose YAML 一键定义并启动多容器服务栈，支持在线编辑配置与聚合排查日志。"
                tags={['YAML 编排', '多容器联动', '聚合日志']}
                action={
                  <button
                    type="button"
                    onClick={() => {
                      setEditingStack(null);
                      setDeployOpen(true);
                    }}
                    className="dv-btn-primary h-8 px-3.5 text-xs"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>部署 Compose</span>
                  </button>
                }
              />
            </div>
          ) : (
            stacks.map((st) => {
              const isOpen = expanded[st.name] ?? true;
              const busyAction = busyByStack[st.name] ?? null;
              const busy = busyAction !== null;
              const ctrs = Array.isArray(st.containers) ? st.containers : [];
              const focused = focusStack === st.name;
              const canBrowseDir = !isLocal && Boolean(onOpenFilePath) && st.workingDir.startsWith('/');
              const hasLogEligibleCtrs = ctrs.some(
                (c) => c.state === 'running' || c.state === 'restarting' || c.abnormal,
              );
              const ratioTone =
                st.abnormal > 0
                  ? 'danger'
                  : st.total > 0 && st.running === st.total
                    ? 'success'
                    : st.running > 0
                      ? 'warning'
                      : 'neutral';
              return (
                <div
                  key={st.name}
                  ref={(el) => {
                    if (el) stackRefs.current.set(st.name, el);
                    else stackRefs.current.delete(st.name);
                  }}
                  className={`dv-panel ${
                    focused ? 'ring-1 ring-inset ring-accent-border' : ''
                  }`}
                >
                  {/* 标题与路径独占左侧宽空间，按钮右侧整齐排列 */}
                  <div className="flex flex-col gap-2.5 border-b border-line bg-surface-2/40 px-4 py-3 xl:flex-row xl:items-center xl:justify-between">
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => setExpanded((cur) => ({ ...cur, [st.name]: !isOpen }))}
                        className="flex max-w-full items-center gap-2 text-left"
                      >
                        <ChevronRight
                          className={`h-4 w-4 shrink-0 text-fg-3 transition-transform duration-150 ${
                            isOpen ? 'rotate-90' : ''
                          }`}
                        />
                        <Layers className="h-4 w-4 shrink-0 text-fg-3" />
                        <span className="truncate text-sm font-semibold text-fg">{st.name}</span>
                        <Badge tone={ratioTone} mono>
                          {st.running}/{st.total} 运行
                        </Badge>
                        {st.abnormal > 0 && (
                          <Badge tone="danger" mono>
                            {st.abnormal} 异常
                          </Badge>
                        )}
                      </button>

                      {st.workingDir && (
                        <div className="mt-1 flex items-center gap-1.5 pl-6">
                          {canBrowseDir ? (
                            <button
                              type="button"
                              onClick={() => onOpenFilePath?.(st.workingDir)}
                              title={`在文件管理中打开 ${st.workingDir}`}
                              className="font-mono-code inline-flex max-w-full items-center gap-1 truncate text-xs text-fg-3 transition hover:text-accent-fg hover:underline"
                            >
                              <FolderSearch className="h-3 w-3 shrink-0 text-accent-fg" />
                              <span className="truncate">{st.workingDir}</span>
                            </button>
                          ) : (
                            <span className="font-mono-code truncate text-xs text-fg-3">
                              {st.workingDir}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-6 xl:pl-0">
                      {onOpenStackLogs && ctrs.length > 0 && (
                        <button
                          type="button"
                          disabled={busy || !hasLogEligibleCtrs}
                          onClick={() => onOpenStackLogs(st.name)}
                          title={
                            hasLogEligibleCtrs
                              ? `在日志页聚合查看「${st.name}」全部容器实时日志`
                              : '容器尚未启动，暂无日志'
                          }
                          className="dv-btn-secondary h-7 px-2.5 text-xs"
                        >
                          <ScrollText className="h-3 w-3 text-fg-3" />
                          <span>日志</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setEditingStack(st);
                          setDeployOpen(true);
                        }}
                        title="查看/编辑 Compose YAML 或拉取最新镜像更新"
                        className="dv-btn-secondary h-7 px-2.5 text-xs"
                      >
                        <FileCode2 className="h-3 w-3 text-fg-3" />
                        <span>配置</span>
                      </button>
                      {st.running < st.total && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runStackAction(st.name, 'start')}
                          className="dv-btn-secondary h-7 px-2.5 text-xs"
                        >
                          {busyAction === 'start' ? (
                            <Loader2 className="h-3 w-3 animate-spin text-success-fg" />
                          ) : (
                            <Play className="h-3 w-3 text-success-fg" />
                          )}
                          <span>启动</span>
                        </button>
                      )}
                      {st.running > 0 && (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void runStackAction(st.name, 'restart')}
                            className="dv-btn-secondary h-7 px-2.5 text-xs"
                          >
                            {busyAction === 'restart' ? (
                              <Loader2 className="h-3 w-3 animate-spin text-fg-2" />
                            ) : (
                              <RotateCw className="h-3 w-3 text-fg-3" />
                            )}
                            <span>重启</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void runStackAction(st.name, 'stop')}
                            className="dv-btn-secondary h-7 px-2.5 text-xs"
                          >
                            {busyAction === 'stop' ? (
                              <Loader2 className="h-3 w-3 animate-spin text-warning-fg" />
                            ) : (
                              <Square className="h-3 w-3 text-warning-fg" />
                            )}
                            <span>停止</span>
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runDownStack(st.name)}
                        title="执行 docker compose down 下线移除编排容器与网络"
                        className="dv-btn-danger h-7 px-2.5 text-xs"
                      >
                        {busyAction === 'down' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                        <span>下线</span>
                      </button>
                    </div>
                  </div>

                  {/* 主干连线服务树：固定网格列对齐名称、镜像、端口、运行时长与操作 */}
                  {isOpen && (
                    <div className="relative pl-6">
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute bottom-5 left-[22px] top-0 w-px bg-fg/20"
                      />
                      <div className="divide-y divide-line">
                      {ctrs.map((c) => {
                        const badge = stateBadge(c.state, c.status);
                        const portChip = firstPortLabel(c.ports);
                        return (
                          <div
                            key={c.id}
                            className="relative grid grid-cols-[minmax(130px,1.25fr)_minmax(120px,1.15fr)_auto] items-center gap-3 py-2.5 pl-4 pr-4 text-xs transition-colors hover:bg-surface-2/60 sm:grid-cols-[minmax(140px,1.2fr)_minmax(130px,1.2fr)_88px_auto] md:grid-cols-[minmax(150px,1.2fr)_minmax(140px,1.2fr)_88px_136px_auto]"
                          >
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute left-[-2px] top-1/2 h-px w-3.5 bg-fg/20"
                            />
                            <div className="flex min-w-0 items-center gap-2">
                              <span className={`h-2 w-2 shrink-0 rounded-full ${badge.dot}`} />
                              <button
                                type="button"
                                onClick={() => onOpenContainer(c.id, 'logs')}
                                title={`查看 ${c.name} 实时日志`}
                                className="truncate text-left font-semibold text-fg hover:text-accent-fg hover:underline"
                              >
                                {c.name}
                              </button>
                            </div>
                            <div className="min-w-0">
                              <span
                                title={c.image}
                                className="font-mono-code inline-block max-w-full truncate rounded-sm bg-sunken px-1.5 py-0.5 align-middle text-xs text-fg-2"
                              >
                                {shortImage(c.image)}
                              </span>
                            </div>
                            <div className="hidden min-w-0 sm:flex sm:items-center">
                              {portChip ? (
                                <Badge tone="accent" mono className="max-w-full truncate">
                                  {portChip}
                                </Badge>
                              ) : (
                                <span className="font-mono-code text-caption text-fg-3">—</span>
                              )}
                            </div>
                            <span
                              title={c.status}
                              className="hidden truncate text-right text-xs text-fg-3 md:block"
                            >
                              {c.status}
                            </span>
                            <div className="flex justify-end">
                              <button
                                type="button"
                                disabled={c.state !== 'running'}
                                title={c.state === 'running' ? '打开容器终端' : '仅运行中容器可打开终端'}
                                onClick={() => onOpenContainer(c.id, 'terminal')}
                                className="dv-btn-secondary h-7 px-2.5 text-xs"
                              >
                                <SquareTerminal className="h-3 w-3 text-fg-3" />
                                <span>终端</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        </div>
      )}

      {deployOpen && (
        <DeployStackModal
          open={deployOpen}
          serverId={serverId}
          isLocal={isLocal}
          editingStack={editingStack}
          onClose={() => {
            setDeployOpen(false);
            setEditingStack(null);
          }}
          onDeployed={() => void syncAfterMutation(serverId)}
          onNotify={onNotify}
        />
      )}
    </main>
  );
}
