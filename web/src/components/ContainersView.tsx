import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Copy,
  FileText,
  Loader2,
  Play,
  Plus,
  RotateCw,
  ScrollText,
  ShieldAlert,
  ShieldCheck,
  Square,
  SquareTerminal,
  Table2,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import { useSlidingTabIndicator } from '../hooks/useSlidingTabIndicator';
import { isDatabaseContainerImageOrPorts } from '../redisHelpers';
import type {
  ConfirmFn,
  ContainerAction,
  ContainerDetail,
  ContainerSummary,
  NotifyFn,
  Tab,
  TunnelCreateInput,
  TunnelView,
} from '../types';
import {
  actionLabel,
  copyWithNotify,
  errorMessage,
  firstPortLabel,
  friendlyConnError,
  isEditableTarget,
  shortImage,
  stateBadge,
} from '../utils';
import Badge from './Badge';
import BackdropLayer from './BackdropLayer';
import EmptyHostHero from './EmptyHostHero';
import ErrorBoundary from './ErrorBoundary';
import { AnimatedList, AnimatedListItem } from './fx/AnimatedList';
import GradualBlur from './fx/GradualBlur';
import LogsPanel from './LogsPanel';
import SearchInput from './SearchInput';
import FuseButton from './fx/FuseButton';
import LatticeLoader from './fx/LatticeLoader';
import SignalOrb from './fx/SignalOrb';
import SpringCheck from './fx/SpringCheck';
import { useFxLevel } from './fx/useFxLevel';

const TerminalPanel = lazy(() => import('./TerminalPanel'));
const OverviewPanel = lazy(() => import('./OverviewPanel'));

type FilterMode = 'all' | 'running' | 'abnormal';

interface Props {
  serverId: string;
  isLocal: boolean;
  connected: boolean;
  containers: ContainerSummary[];
  loadingContainers: boolean;
  connError: string;
  refreshTick: number;
  aiTick?: number;
  selectedId: string | null;
  tab: Tab;
  initialFilter?: FilterMode;
  intentTick?: number;
  hotkeysDisabled: boolean;
  onSelectContainer: (id: string | null) => void;
  onTabChange: (tab: Tab) => void;
  onReloadHost: (serverId: string) => Promise<void>;
  onAddServer: () => void;
  onResetHostKey?: () => void;
  onOpenCreateContainer: () => void;
  onOpenFilePath?: (path: string) => void;
  onOpenDatabase?: (containerId: string) => void;
  onOpenAISettings?: () => void;
  tunnels?: TunnelView[];
  onCreateTunnel?: (serverId: string, input: TunnelCreateInput) => Promise<TunnelView>;
  onStopTunnel?: (tunnelId: string) => Promise<void>;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

function TerminalFallback() {
  return (
    <div className="flex h-full items-center justify-center text-xs text-fg-3">
      <LatticeLoader label="正在加载终端…" />
    </div>
  );
}

export default function ContainersView({
  serverId,
  isLocal,
  connected,
  containers,
  loadingContainers,
  connError,
  refreshTick,
  aiTick = 0,
  selectedId,
  tab,
  initialFilter,
  intentTick,
  hotkeysDisabled,
  onSelectContainer,
  onTabChange,
  onReloadHost,
  onAddServer,
  onResetHostKey,
  onOpenCreateContainer,
  onOpenFilePath,
  onOpenDatabase,
  onOpenAISettings,
  tunnels,
  onCreateTunnel,
  onStopTunnel,
  onNotify,
  onConfirm,
}: Props) {
  const { enabled: fxEnabled } = useFxLevel();
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<ContainerDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [inspectError, setInspectError] = useState('');
  const [inspectTick, setInspectTick] = useState(0);
  const [terminalMountedFor, setTerminalMountedFor] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterMode>(initialFilter ?? 'all');
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (initialFilter) {
      setFilter(initialFilter);
    }
  }, [initialFilter, intentTick]);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const detailTab = useSlidingTabIndicator<Tab>(tab, [selectedId]);
  const activeServerRef = useRef(serverId);
  const selectedIdRef = useRef(selectedId);
  const inspectReqRef = useRef(0);
  const prevInspectKeyRef = useRef('');

  useEffect(() => {
    activeServerRef.current = serverId;
  }, [serverId]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    setCheckedIds(new Set());
    setDetail(null);
    setDetailLoading(false);
    setInspectError('');
    setTerminalMountedFor(null);
    setActionLoading(null);
    prevInspectKeyRef.current = '';
  }, [serverId]);

  useEffect(() => {
    setCheckedIds((cur) => {
      if (cur.size === 0) return cur;
      const valid = new Set(containers.map((c) => c.id));
      const next = new Set<string>();
      cur.forEach((id) => {
        if (valid.has(id)) next.add(id);
      });
      return next.size === cur.size ? cur : next;
    });
  }, [containers]);

  useEffect(() => {
    const inspectKey = selectedId ? `${serverId}:${selectedId}` : '';
    const targetChanged = prevInspectKeyRef.current !== inspectKey;
    prevInspectKeyRef.current = inspectKey;

    if (!selectedId) {
      setDetail(null);
      setDetailLoading(false);
      setInspectError('');
      return;
    }
    // 仅在切换主机或容器时清空旧详情，全局刷新保留旧详情与曲线并通过顶部进度条提示
    if (targetChanged) {
      setDetail(null);
      setInspectError('');
    }
    setDetailLoading(true);
    const targetServer = serverId;
    const targetId = selectedId;
    const reqId = ++inspectReqRef.current;
    api
      .inspectContainer(targetServer, targetId)
      .then((d) => {
        if (
          reqId === inspectReqRef.current &&
          targetServer === activeServerRef.current &&
          targetId === selectedIdRef.current
        ) {
          setDetail(d);
          setInspectError('');
          setDetailLoading(false);
        }
      })
      .catch((e) => {
        if (
          reqId === inspectReqRef.current &&
          targetServer === activeServerRef.current &&
          targetId === selectedIdRef.current
        ) {
          if (targetChanged) {
            setDetail(null);
          }
          setInspectError(errorMessage(e, '加载容器详情失败'));
          setDetailLoading(false);
        }
      });
  }, [serverId, selectedId, refreshTick, inspectTick]);

  // 首次打开当前容器终端时懒挂载，切换标签页时保持存活。
  const activeTerminalKey = selectedId ? `${serverId}:${selectedId}` : null;
  useEffect(() => {
    if (tab === 'terminal' && activeTerminalKey) {
      setTerminalMountedFor(activeTerminalKey);
    }
  }, [tab, activeTerminalKey]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || hotkeysDisabled) return;
      if (isEditableTarget(e.target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) return;
      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === '1' && selectedId) {
        onTabChange('logs');
      } else if (e.key === '2' && selectedId) {
        onTabChange('terminal');
      } else if (e.key === '3' && selectedId) {
        onTabChange('overview');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hotkeysDisabled, selectedId, onTabChange]);

  const counts = useMemo(() => {
    let running = 0;
    let abnormal = 0;
    for (const c of containers) {
      if (c.state === 'running' && !c.abnormal) running++;
      if (c.abnormal) abnormal++;
    }
    return { all: containers.length, running, abnormal };
  }, [containers]);

  const filterTab = useSlidingTabIndicator<FilterMode>(filter, [
    counts.all,
    counts.running,
    counts.abnormal,
  ]);

  const visibleContainers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return containers.filter((c) => {
      if (filter === 'running' && (c.state !== 'running' || c.abnormal)) return false;
      if (filter === 'abnormal' && !c.abnormal) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        c.shortId.toLowerCase().includes(q)
      );
    });
  }, [containers, filter, query]);

  const selectedIdx = useMemo(
    () => visibleContainers.findIndex((c) => c.id === selectedId),
    [visibleContainers, selectedId],
  );

  const selectedSummary = useMemo(
    () => containers.find((c) => c.id === selectedId) ?? null,
    [containers, selectedId],
  );
  const activeBadge = selectedSummary
    ? stateBadge(selectedSummary.state, selectedSummary.status)
    : null;
  const activeBadgeTone = !activeBadge
    ? 'neutral'
    : activeBadge.dot.includes('danger')
      ? 'danger'
      : activeBadge.dot.includes('warning')
        ? 'warning'
        : activeBadge.dot.includes('success')
          ? 'success'
          : 'neutral';

  const toggleCheck = (id: string) => {
    setCheckedIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const runAction = async (action: ContainerAction | 'remove') => {
    if (!selectedSummary) return;
    const srvId = serverId;
    const cid = selectedSummary.id;
    const cname = selectedSummary.name;
    if (action === 'stop' || action === 'remove') {
      const isRemove = action === 'remove';
      const ok = await onConfirm(
        isRemove ? '删除容器' : '停止容器',
        isRemove ? `确定强制删除容器「${cname}」吗？` : `确定停止容器「${cname}」吗？`,
        { confirmLabel: isRemove ? '强制删除' : '停止', danger: true, holdToConfirm: isRemove },
      );
      if (!ok || srvId !== activeServerRef.current) return;
    }
    setActionLoading(action);
    try {
      if (action === 'remove') {
        await api.removeContainer(srvId, cid, true);
        if (srvId !== activeServerRef.current) return;
        onNotify(true, `容器「${cname}」已删除`);
        onSelectContainer(null);
        setTerminalMountedFor(null);
      } else {
        await api.containerAction(srvId, cid, action);
        if (srvId !== activeServerRef.current) return;
        onNotify(true, `容器「${cname}」已${actionLabel(action)}`);
      }
      await onReloadHost(srvId);
    } catch (e) {
      if (srvId === activeServerRef.current) onNotify(false, errorMessage(e));
      return;
    } finally {
      if (srvId === activeServerRef.current) setActionLoading(null);
    }
    if (action !== 'remove' && srvId === activeServerRef.current && selectedIdRef.current === cid) {
      const reqId = ++inspectReqRef.current;
      try {
        const d = await api.inspectContainer(srvId, cid);
        if (reqId === inspectReqRef.current && srvId === activeServerRef.current && selectedIdRef.current === cid) {
          setDetail(d);
        }
      } catch {
        // 操作后若 inspect 临时失败，保留当前详情。
      }
    }
  };

  const runBatchAction = async (action: ContainerAction | 'remove') => {
    const ids = Array.from(checkedIds);
    if (ids.length === 0) return;
    const srvId = serverId;
    const label = actionLabel(action);
    const ok = await onConfirm(`批量${label}容器`, `确定批量${label}选中的 ${ids.length} 个容器吗？`, {
      confirmLabel: `批量${label}`,
      danger: action === 'stop' || action === 'remove',
      holdToConfirm: action === 'remove',
    });
    if (!ok || srvId !== activeServerRef.current) return;
    setActionLoading('batch');
    let okCount = 0;
    let failMsg = '';
    for (const cid of ids) {
      if (srvId !== activeServerRef.current) break;
      try {
        if (action === 'remove') {
          await api.removeContainer(srvId, cid, true);
        } else {
          await api.containerAction(srvId, cid, action);
        }
        okCount++;
      } catch (e) {
        failMsg = errorMessage(e);
      }
    }
    if (srvId !== activeServerRef.current) return;
    setActionLoading(null);
    setCheckedIds(new Set());
    await onReloadHost(srvId);
    if (failMsg) {
      onNotify(false, `成功 ${okCount}/${ids.length}，最后错误：${failMsg}`);
    } else {
      onNotify(true, `已批量${label} ${okCount} 个容器`);
    }
  };

  if (connError) {
    return (
      <main className="relative flex h-full w-full flex-col overflow-y-auto px-6 py-6">
        <BackdropLayer showRays />
        <div className="my-auto flex w-full justify-center">
        <EmptyHostHero
          maxWidthClass="max-w-[780px]"
          badge={
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent-fg">
              <SignalOrb tone="accent" size="xs" />
              <span>{isLocal ? '未连接本机引擎' : '未连接远程主机'}</span>
            </div>
          }
          title="尚未连接到 Docker 主机"
          rotatingSubtitles={[
            '容器全生命周期管理',
            '实时日志与终端直连',
            '安全加密免装 Agent',
          ]}
          subtitle="连接本机 Docker 或远程 SSH 主机后，即可管理容器、实时日志与宿主机文件。"
          statusCode={isLocal ? 'PIPE' : 'SSH'}
          description={friendlyConnError(connError, isLocal)}
          actionLabel="添加远程 SSH 主机"
          onAction={onAddServer}
          secondaryAction={{
            label: '重试连接',
            icon: <RotateCw className={`h-3.5 w-3.5 ${loadingContainers ? 'animate-spin' : ''}`} />,
            onClick: () => void onReloadHost(serverId),
          }}
          dangerAction={
            onResetHostKey
              ? {
                  label: '重置主机指纹',
                  icon: <ShieldAlert className="h-3.5 w-3.5" />,
                  onClick: onResetHostKey,
                }
              : undefined
          }
          features={[
            {
              title: '容器全生命周期管理',
              desc: '启停、重启、批量操作、一键新建与资源实时监控。',
              icon: <Activity className="h-4 w-4" />,
            },
            {
              title: '实时日志与终端直连',
              desc: '流式过滤关键词/级别、保留堆栈上下文，一键进容器终端。',
              icon: <ScrollText className="h-4 w-4" />,
            },
            {
              title: '安全加密免装 Agent',
              desc: '通过标准 SSH 直连远端 Docker，凭据本机 AES-256-GCM 加密。',
              icon: <ShieldCheck className="h-4 w-4" />,
            },
          ]}
        />
        </div>
      </main>
    );
  }

  return (
    <div className="flex h-full overflow-hidden">
      <aside className="flex w-[236px] shrink-0 flex-col border-r border-line bg-surface-2 xl:w-[280px]">
        <div className="flex h-[88px] shrink-0 flex-col justify-between border-b border-line bg-surface px-3 pt-3">
          <div className="flex items-center gap-1.5">
            <SearchInput
              ref={searchInputRef}
              value={query}
              onChange={setQuery}
              placeholder="过滤容器 / 镜像…"
              ariaLabel="过滤容器或镜像"
              className="min-w-0 flex-1"
              inputClassName="bg-surface-2 focus:bg-surface"
              rightSlot={
                <kbd className="pointer-events-none rounded border border-line bg-surface px-1 font-mono-code text-xs leading-4 text-fg-3">
                  /
                </kbd>
              }
            />
            {connected && (
              <button
                type="button"
                onClick={onOpenCreateContainer}
                title="新建容器"
                aria-label="新建容器"
                className="dv-btn-primary h-8 w-8 shrink-0 px-0"
              >
                <Plus className="h-4 w-4" />
              </button>
            )}
          </div>

          <div
            ref={filterTab.containerRef}
            role="tablist"
            aria-label="容器状态筛选"
            className="relative flex items-center gap-4 text-xs font-semibold"
          >
            {filterTab.indicator.ready && (
              <span
                aria-hidden="true"
                style={{
                  width: `${filterTab.indicator.width}px`,
                  transform: `translate3d(${filterTab.indicator.left}px, 0, 0)`,
                }}
                className={`pointer-events-none absolute bottom-0 left-0 h-[2px] ${
                  filter === 'abnormal' && counts.abnormal > 0 ? 'bg-danger' : 'bg-accent'
                } ${
                  filterTab.animate
                    ? 'transition-[transform,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
                    : ''
                }`}
              />
            )}
            {([
              ['all', '全部', counts.all],
              ['running', '健康', counts.running],
              ['abnormal', '异常', counts.abnormal],
            ] as const).map(([key, label, n]) => {
              const active = filter === key;
              return (
                <button
                  key={key}
                  ref={filterTab.setTabRef(key)}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(key)}
                  className={`relative inline-flex shrink-0 items-center whitespace-nowrap pb-2 transition ${
                    active
                      ? key === 'abnormal' && n > 0
                        ? 'text-danger-fg'
                        : 'text-accent-fg'
                      : 'text-fg-3 hover:text-fg'
                  }`}
                >
                  <span>{label}</span>
                  <span
                    className={`tabular-nums ml-1 inline-flex h-[18px] items-center rounded px-1.5 text-xs leading-none ${
                      active
                        ? key === 'abnormal' && n > 0
                          ? 'bg-danger-soft text-danger-fg'
                          : 'bg-accent-soft text-accent-fg'
                        : 'bg-sunken text-fg-3'
                    }`}
                  >
                    {n}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {checkedIds.size > 0 && (
          <div className="dv-row-selected flex items-center justify-between gap-1 border-b border-line px-2.5 py-1.5 text-xs text-fg">
            <span className="tabular-nums shrink-0 text-xs font-semibold text-accent-fg">
              已选 {checkedIds.size}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={actionLoading !== null}
                onClick={() => void runBatchAction('start')}
                className="dv-btn-secondary h-6 px-1.5 text-xs text-fg-2 hover:border-success-border hover:bg-success-soft hover:text-success-fg"
              >
                启动
              </button>
              <button
                type="button"
                disabled={actionLoading !== null}
                onClick={() => void runBatchAction('restart')}
                className="dv-btn-secondary h-6 px-1.5 text-xs text-fg-2 hover:border-accent-border hover:bg-accent-soft hover:text-accent-fg"
              >
                重启
              </button>
              <button
                type="button"
                disabled={actionLoading !== null}
                onClick={() => void runBatchAction('stop')}
                className="dv-btn-secondary h-6 px-1.5 text-xs text-fg-2 hover:border-warning-border hover:bg-warning-soft hover:text-warning-fg"
              >
                停止
              </button>
              <button
                type="button"
                disabled={actionLoading !== null}
                onClick={() => void runBatchAction('remove')}
                className="dv-btn-danger dv-soft-danger-hover h-6 border-danger-border bg-danger-soft px-1.5 text-xs"
              >
                删除
              </button>
            </div>
          </div>
        )}

        <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {loadingContainers && containers.length === 0 ? (
            <div className="flex h-40 flex-col items-center justify-center gap-2.5 text-xs text-fg-3">
              <LatticeLoader />
              <span>正在连接 {isLocal ? '本机 Docker' : 'SSH 主机'}…</span>
            </div>
          ) : visibleContainers.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-xs text-fg-3">
              {containers.length === 0 ? '当前主机暂无容器' : '无匹配容器'}
            </div>
          ) : (
            <AnimatedList
              activeIndex={selectedIdx}
              indicatorClassName="bg-accent-soft shadow-[inset_2px_0_0_var(--accent)]"
            >
            {visibleContainers.map((c, idx) => {
              const st = stateBadge(c.state, c.status);
              const selected = c.id === selectedId;
              const checked = checkedIds.has(c.id);
              const portChip = firstPortLabel(c.ports);
              return (
                <AnimatedListItem key={c.id} index={idx} className="border-b border-line">
                <div
                  className={`group relative flex items-start transition-colors ${
                    selected ? (fxEnabled ? '' : 'dv-row-selected') : 'hover:bg-surface-2/80'
                  }`}
                >
                  {!selected && c.abnormal && (
                    <span className={`absolute bottom-0 left-0 top-0 w-0.5 ${st.rail}`} />
                  )}
                  <div className="flex items-center pl-2.5 pr-1 pt-3">
                    <SpringCheck
                      ariaLabel={`选择容器 ${c.name}`}
                      checked={checked}
                      onChange={() => toggleCheck(c.id)}
                      className={`transition-opacity ${
                        checked || checkedIds.size > 0
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                      }`}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectContainer(c.id)}
                    className="min-w-0 flex-1 py-2.5 pr-3 text-left"
                  >
                    <div className="flex items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${st.dot}`} />
                      <span className="truncate text-sm font-medium text-fg">
                        {c.name}
                      </span>
                      {c.abnormal && (
                        <Badge tone="danger" className="ml-auto">
                          {st.label}
                        </Badge>
                      )}
                    </div>

                    <div className="mt-1 flex items-center gap-1.5 pl-4">
                      <span className="font-mono-code truncate rounded-sm bg-sunken px-1.5 py-0.5 text-caption text-fg-2">
                        {shortImage(c.image)}
                      </span>
                      {portChip && (
                        <span className="font-mono-code shrink-0 rounded-sm bg-sunken px-1.5 py-0.5 text-caption font-medium text-fg-2">
                          {portChip}
                        </span>
                      )}
                    </div>

                    <div className="mt-1 truncate pl-4 text-caption text-fg-3">
                      {c.status}
                    </div>
                  </button>
                </div>
                </AnimatedListItem>
              );
            })}
            </AnimatedList>
          )}
        </div>
        <GradualBlur scrollRef={listScrollRef} position="both" size={24} fadeColor="var(--surface-2)" />
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col bg-surface">
        {!selectedSummary ? (
          loadingContainers && containers.length === 0 ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-fg-3">
              <LatticeLoader />
              <span>正在加载容器列表…</span>
            </div>
          ) : (
            <div className="relative flex h-full flex-col items-center justify-center overflow-hidden p-8">
              <BackdropLayer showRays />
              <EmptyHostHero
                badge={
                  <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent-fg">
                    <SignalOrb tone="accent" size="xs" />
                    <span>{containers.length === 0 ? '容器列表为空' : '容器工作区就绪'}</span>
                  </div>
                }
                title={containers.length === 0 ? '当前主机暂无容器' : '选择一个容器开始排查'}
                rotatingSubtitles={[
                  '流式日志与堆栈过滤',
                  '一键进入容器终端',
                  '指标、端口与挂载总览',
                ]}
                description={
                  containers.length === 0
                    ? '点击下方「新建容器」一键拉起镜像，或切到左侧「编排」通过 Compose YAML 部署服务栈。'
                    : '点击左侧容器即可查看实时日志、终端与配置，或切到左侧「日志」同屏聚合最多 12 个容器日志。'
                }
                actionLabel="新建容器"
                onAction={onOpenCreateContainer}
              />
            </div>
          )
        ) : (
          <>
            <div className="dv-module-header flex min-h-[88px] shrink-0 flex-col justify-between gap-2 px-4 pt-2.5">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <div className="min-w-[200px] flex-1 overflow-hidden">
                  <div className="flex items-center gap-2">
                    <h1 title={selectedSummary.name} className="truncate text-base font-semibold tracking-tight text-fg">
                      {selectedSummary.name}
                    </h1>
                    {activeBadge && (
                      <Badge tone={activeBadgeTone} dot>
                        {activeBadge.label}
                      </Badge>
                    )}
                    {detail?.oomKilled && (
                      <Badge tone="danger">OOM 强杀</Badge>
                    )}
                  </div>
                  <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-fg-3">
                    <span title={selectedSummary.image} className="font-mono-code min-w-0 truncate rounded-sm bg-sunken px-1.5 py-0.5 text-xs text-fg-2">
                      {selectedSummary.image}
                    </span>
                    <button
                      type="button"
                      title={`复制 docker logs -f --tail 200 ${selectedSummary.name}`}
                      aria-label="复制 docker logs 命令"
                      onClick={async () => {
                        const cmd = `docker logs -f --tail 200 ${selectedSummary.name}`;
                        await copyWithNotify(cmd, `已复制：${cmd}`, onNotify);
                      }}
                      className="dv-btn-tint-xs shrink-0"
                    >
                      <Copy className="h-3 w-3" />
                      日志命令
                    </button>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {selectedSummary.state !== 'running' ? (
                    <button
                      type="button"
                      onClick={() => void runAction('start')}
                      disabled={actionLoading !== null}
                      className="dv-btn-primary h-7 px-2.5 text-xs"
                    >
                      {actionLoading === 'start' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      <span>启动</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => void runAction('restart')}
                        disabled={actionLoading !== null}
                        className="dv-btn-secondary h-7 px-2.5 text-xs"
                      >
                        {actionLoading === 'restart' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCw className="h-3.5 w-3.5 text-fg-3" />}
                        <span>重启</span>
                      </button>
                      <FuseButton
                        durationMs={1200}
                        onComplete={() => void runAction('stop')}
                        disabled={actionLoading !== null}
                        title="点击启动 1.2s 停机倒计时（期间可再次点击取消）"
                        className="dv-btn-secondary h-7 px-2.5 text-xs"
                      >
                        {actionLoading === 'stop' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5 text-warning-fg" />}
                        <span>停止</span>
                      </FuseButton>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => void runAction('remove')}
                    disabled={actionLoading !== null}
                    className="dv-btn-danger h-7 px-2.5 text-xs"
                  >
                    {actionLoading === 'remove' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                    <span>删除</span>
                  </button>
                </div>
              </div>

              <div className="flex items-end justify-between gap-3">
                <div
                  ref={detailTab.containerRef}
                  role="tablist"
                  aria-label="容器详情标签页"
                  className="relative flex min-w-0 items-center gap-4"
                >
                  {detailTab.indicator.ready && (
                    <span
                      aria-hidden="true"
                      style={{
                        width: `${detailTab.indicator.width}px`,
                        transform: `translate3d(${detailTab.indicator.left}px, 0, 0)`,
                      }}
                      className={`pointer-events-none absolute bottom-0 left-0 h-[2px] bg-accent ${
                        detailTab.animate
                          ? 'transition-[transform,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
                          : ''
                      }`}
                    />
                  )}
                  {([
                    ['logs', '实时日志', FileText, '1'],
                    ['terminal', '容器终端', SquareTerminal, '2'],
                    ['overview', '概览与配置', Activity, '3'],
                  ] as const).map(([key, label, Icon, hotkey]) => {
                    const active = tab === key;
                    return (
                      <button
                        key={key}
                        ref={detailTab.setTabRef(key)}
                        id={`ctr-tab-${key}`}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        aria-controls={`ctr-panel-${key}`}
                        onClick={() => onTabChange(key)}
                        className={`relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap pb-1.5 text-xs font-semibold transition-colors ${
                          active ? 'text-accent-fg' : 'text-fg-3 hover:text-fg'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        {label}
                        <kbd
                          className={`ml-0.5 hidden h-[18px] items-center rounded border px-1.5 font-mono-code text-xs lg:inline-flex ${
                            active ? 'border-accent-border bg-accent-soft text-accent-fg' : 'border-transparent bg-sunken text-fg-3'
                          }`}
                        >
                          {hotkey}
                        </kbd>
                      </button>
                    );
                  })}
                </div>
                {onOpenDatabase &&
                  isDatabaseContainerImageOrPorts(selectedSummary.image, selectedSummary.ports) && (
                    <button
                      type="button"
                      title="在数据库工作台中直连此 MySQL / Redis 容器"
                      onClick={() => onOpenDatabase(selectedSummary.id)}
                      className="dv-btn-tint-xs mb-1 shrink-0"
                    >
                      <Table2 className="h-3 w-3" />
                      打开数据库
                    </button>
                  )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              <ErrorBoundary resetKey={`${serverId}-${selectedSummary.id}-${tab}`}>
                {tab === 'logs' && (
                  <div id="ctr-panel-logs" role="tabpanel" aria-labelledby="ctr-tab-logs" className="h-full">
                    <LogsPanel
                      serverId={serverId}
                      containerId={selectedSummary.id}
                      containerName={selectedSummary.name}
                      containerImage={selectedSummary.image}
                      containerStatus={selectedSummary.status}
                      aiTick={aiTick}
                      hotkeysDisabled={hotkeysDisabled}
                      onOpenAISettings={onOpenAISettings}
                      onNotify={onNotify}
                    />
                  </div>
                )}
                {/* 同一容器切换标签页时保持终端实例存活 */}
                {terminalMountedFor === activeTerminalKey && (
                  <div
                    id="ctr-panel-terminal"
                    role="tabpanel"
                    aria-labelledby="ctr-tab-terminal"
                    className={tab === 'terminal' ? 'h-full' : 'hidden'}
                  >
                    <Suspense fallback={<TerminalFallback />}>
                      <TerminalPanel
                        serverId={serverId}
                        containerId={selectedSummary.id}
                        running={selectedSummary.state === 'running'}
                        visible={tab === 'terminal'}
                        onNotify={onNotify}
                        onConfirm={onConfirm}
                      />
                    </Suspense>
                  </div>
                )}
                {tab === 'overview' && (
                  <div id="ctr-panel-overview" role="tabpanel" aria-labelledby="ctr-tab-overview" className="h-full">
                    <Suspense
                      fallback={
                        <div className="flex h-full items-center justify-center bg-bg">
                          <LatticeLoader label="正在加载概览面板…" />
                        </div>
                      }
                    >
                      <OverviewPanel
                        serverId={serverId}
                        isLocal={isLocal}
                        detail={detail}
                        refreshing={detailLoading && detail !== null}
                        error={inspectError}
                        tunnels={tunnels}
                        onCreateTunnel={onCreateTunnel}
                        onStopTunnel={onStopTunnel}
                        onRetry={() => setInspectTick((t) => t + 1)}
                        onOpenPath={onOpenFilePath}
                        onNotify={onNotify}
                      />
                    </Suspense>
                  </div>
                )}
              </ErrorBoundary>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
