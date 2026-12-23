import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import type {
  ConfirmFn,
  ContainerAction,
  ContainerDetail,
  ContainerSummary,
  NotifyFn,
  Tab,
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
import BackdropLayer from './BackdropLayer';
import EmptyHostHero from './EmptyHostHero';
import ErrorBoundary from './ErrorBoundary';
import LogsPanel from './LogsPanel';
import OverviewPanel from './OverviewPanel';
import SearchInput from './SearchInput';
import LatticeLoader from './fx/LatticeLoader';
import SpringCheck from './fx/SpringCheck';

const TerminalPanel = lazy(() => import('./TerminalPanel'));

type FilterMode = 'all' | 'running' | 'abnormal';

interface Props {
  serverId: string;
  isLocal: boolean;
  connected: boolean;
  containers: ContainerSummary[];
  loadingContainers: boolean;
  connError: string;
  refreshTick: number;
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
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

function TerminalFallback() {
  return (
    <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-400">
      <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
      <span>正在加载终端…</span>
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
  onNotify,
  onConfirm,
}: Props) {
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<ContainerDetail | null>(null);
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

  const searchInputRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [tabBar, setTabBar] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    const btn = tabRefs.current[tab];
    if (!btn) {
      setTabBar((b) => (b.ready ? { ...b, ready: false } : b));
      return;
    }
    setTabBar({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true });
  }, [tab, selectedId]);
  const activeServerRef = useRef(serverId);
  const selectedIdRef = useRef(selectedId);
  const inspectReqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
  }, [serverId]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    setCheckedIds(new Set());
    setDetail(null);
    setInspectError('');
    setTerminalMountedFor(null);
    setActionLoading(null);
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
    setDetail(null);
    setInspectError('');
    if (!selectedId) {
      return;
    }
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
        }
      })
      .catch((e) => {
        if (
          reqId === inspectReqRef.current &&
          targetServer === activeServerRef.current &&
          targetId === selectedIdRef.current
        ) {
          setDetail(null);
          setInspectError(errorMessage(e, '加载容器详情失败'));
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

  const selectedSummary = useMemo(
    () => containers.find((c) => c.id === selectedId) ?? null,
    [containers, selectedId],
  );
  const activeBadge = selectedSummary
    ? stateBadge(selectedSummary.state, selectedSummary.status)
    : null;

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

  if (connError && !selectedSummary && containers.length === 0) {
    return (
      <main className="relative flex h-full w-full flex-col overflow-y-auto px-6 py-6">
        <BackdropLayer dotsOpacity={0.95} scanOpacity={0.9} />
        <div className="my-auto flex w-full justify-center">
        <EmptyHostHero
          maxWidthClass="max-w-[760px]"
          badge={
            <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#2563EB]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#0EA5E9] dv-pulse" />
              <span className="dv-shiny-text">{isLocal ? '未连接本机引擎' : '未连接远程主机'}</span>
            </div>
          }
          title="尚未连接到 Docker 主机"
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
      <aside className="flex w-[228px] shrink-0 flex-col border-r border-[#DCE5F2] bg-[#F7FAFE] xl:w-[268px]">
        <div className="border-b border-[#DCE5F2] bg-white px-3 pt-2.5">
          <div className="mb-2 flex items-center gap-1.5">
            <SearchInput
              ref={searchInputRef}
              value={query}
              onChange={setQuery}
              placeholder="过滤容器 / 镜像…"
              ariaLabel="过滤容器或镜像"
              className="min-w-0 flex-1"
              inputClassName="bg-[#F8FAFD] pr-6 focus:bg-white"
              rightSlot={
                <kbd className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 rounded border border-slate-200 bg-white px-1 font-mono-code text-[11px] leading-4 text-slate-400">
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
                className="dv-btn-primary w-8 shrink-0 px-0"
              >
                <Plus className="h-4 w-4" />
              </button>
            )}
          </div>

          <div role="tablist" aria-label="容器状态筛选" className="flex items-center gap-4 text-xs font-semibold">
            {([
              ['all', '全部', counts.all],
              ['running', '健康', counts.running],
              ['abnormal', '异常', counts.abnormal],
            ] as const).map(([key, label, n]) => {
              const active = filter === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(key)}
                  className={`relative shrink-0 whitespace-nowrap pb-2 transition ${
                    active
                      ? key === 'abnormal' && n > 0
                        ? 'text-rose-600'
                        : 'text-[#2563EB]'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <span>{label}</span>
                  <span
                    className={`tabular-nums ml-1 inline-flex h-[18px] items-center rounded px-1.5 text-[11px] ${
                      active
                        ? key === 'abnormal' && n > 0
                          ? 'bg-rose-50 text-rose-600'
                          : 'bg-blue-50 text-[#2563EB]'
                        : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    {n}
                  </span>
                  {active && (
                    <span
                      className={`absolute bottom-0 left-0 right-0 h-[2px] ${
                        key === 'abnormal' && n > 0 ? 'bg-rose-500' : 'bg-[#2563EB]'
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {checkedIds.size > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-[#BFDBFE] bg-[#EFF6FF] px-3 py-1.5 text-xs text-slate-800 shadow-[inset_3px_0_0_#2563EB]">
            <span className="tabular-nums font-semibold text-[#1D4ED8]">已选 {checkedIds.size}</span>
            <div className="flex items-center gap-1">
              <button type="button" disabled={actionLoading !== null} onClick={() => void runBatchAction('start')} className="whitespace-nowrap rounded-[4px] border border-[#D4E2F4] bg-white px-2 py-0.5 font-medium text-slate-700 transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700 disabled:cursor-not-allowed disabled:opacity-50">启动</button>
              <button type="button" disabled={actionLoading !== null} onClick={() => void runBatchAction('restart')} className="whitespace-nowrap rounded-[4px] border border-[#D4E2F4] bg-white px-2 py-0.5 font-medium text-slate-700 transition hover:border-blue-300 hover:bg-blue-50 hover:text-[#2563EB] disabled:cursor-not-allowed disabled:opacity-50">重启</button>
              <button type="button" disabled={actionLoading !== null} onClick={() => void runBatchAction('stop')} className="whitespace-nowrap rounded-[4px] border border-[#D4E2F4] bg-white px-2 py-0.5 font-medium text-slate-700 transition hover:border-amber-300 hover:bg-amber-50 hover:text-amber-700 disabled:cursor-not-allowed disabled:opacity-50">停止</button>
              <button type="button" disabled={actionLoading !== null} onClick={() => void runBatchAction('remove')} className="whitespace-nowrap rounded-[4px] border border-rose-200 bg-rose-50 px-2 py-0.5 font-medium text-rose-600 transition hover:border-rose-300 hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-50">删除</button>
            </div>
          </div>
        )}

        <div className="min-h-0 flex-1 divide-y divide-[#E7EEF7] overflow-y-auto">
          {loadingContainers && containers.length === 0 ? (
            <div className="flex h-40 flex-col items-center justify-center gap-2.5 text-xs text-slate-400">
              <LatticeLoader />
              <span>正在连接 {isLocal ? '本机 Docker' : 'SSH 主机'}…</span>
            </div>
          ) : connError ? (
            <div className="flex h-36 items-center justify-center px-5 text-center text-xs text-slate-400">
              <span>{isLocal ? '本机未连接' : '主机连接失败'}</span>
            </div>
          ) : visibleContainers.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-xs text-slate-400">
              {containers.length === 0 ? '当前主机暂无容器' : '无匹配容器'}
            </div>
          ) : (
            visibleContainers.map((c) => {
              const st = stateBadge(c.state, c.status);
              const selected = c.id === selectedId;
              const checked = checkedIds.has(c.id);
              const portChip = firstPortLabel(c.ports);
              return (
                <div
                  key={c.id}
                  className={`group relative flex items-start transition ${
                    selected ? 'bg-white' : 'hover:bg-white/75'
                  }`}
                >
                  <span
                    className={`absolute bottom-0 left-0 top-0 w-[3px] transition-opacity ${
                      selected
                        ? 'bg-[#2563EB] opacity-100'
                        : c.abnormal
                          ? `${st.rail} opacity-90`
                          : 'bg-transparent opacity-0'
                    }`}
                  />
                  <div className="flex items-center pl-2.5 pr-1 pt-3">
                    <SpringCheck
                      ariaLabel={`选择容器 ${c.name}`}
                      checked={checked}
                      onChange={() => toggleCheck(c.id)}
                      className={`transition-opacity ${
                        checked || checkedIds.size > 0
                          ? 'opacity-100'
                          : 'opacity-35 group-hover:opacity-100'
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
                      <span
                        className={`truncate text-[13px] font-semibold ${
                          selected ? 'text-slate-900' : 'text-slate-800'
                        }`}
                      >
                        {c.name}
                      </span>
                      {c.abnormal && (
                        <span className="ml-auto shrink-0 rounded bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-rose-600 ring-1 ring-inset ring-rose-200">
                          {st.label}
                        </span>
                      )}
                    </div>

                    <div className="mt-1 flex items-center gap-1.5 pl-4">
                      <span className="font-mono-code truncate rounded bg-slate-100/90 px-1.5 py-0.5 text-[11px] text-slate-600">
                        {shortImage(c.image)}
                      </span>
                      {portChip && (
                        <span className="font-mono-code shrink-0 rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-[#2563EB]">
                          {portChip}
                        </span>
                      )}
                    </div>

                    <div className="mt-1 truncate pl-4 text-[11px] text-slate-500">
                      {c.status}
                    </div>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col bg-white">
        {!selectedSummary ? (
          loadingContainers && containers.length === 0 ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-400">
              <LatticeLoader />
              <span>正在加载容器列表…</span>
            </div>
          ) : (
            <div className="relative flex h-full flex-col items-center justify-center overflow-hidden p-8">
              <BackdropLayer dotsOpacity={0.95} scanOpacity={0.9} />
              <EmptyHostHero
                statusCode={connError ? (isLocal ? 'PIPE' : 'SSH') : undefined}
                title={
                  connError
                    ? '尚未连接到 Docker 主机'
                    : containers.length === 0
                      ? '当前主机暂无容器'
                      : '选择一个容器开始排查'
                }
                description={
                  connError
                    ? friendlyConnError(connError, isLocal)
                    : containers.length === 0
                      ? '点击下方「新建容器」一键拉起镜像，或切到左侧「编排」通过 Compose YAML 部署服务栈。'
                      : '点击左侧容器即可查看实时日志、终端与配置，或切到左侧「日志」同屏聚合最多 12 个容器日志。'
                }
                actionLabel={connError ? '添加远程 SSH 主机' : '新建容器'}
                onAction={connError ? onAddServer : onOpenCreateContainer}
                dangerAction={
                  connError && onResetHostKey
                    ? {
                        label: '重置主机指纹',
                        icon: <ShieldAlert className="h-3.5 w-3.5" />,
                        onClick: onResetHostKey,
                      }
                    : undefined
                }
              />
            </div>
          )
        ) : (
          <>
            <div className="shrink-0 border-b border-[#DCE5F2] bg-white px-4 pt-2">
              <div className="flex items-center justify-between gap-3 pb-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h1 className="truncate text-[15px] font-bold tracking-tight text-slate-900">
                      {selectedSummary.name}
                    </h1>
                    {activeBadge && (
                      <span
                        className={`inline-flex h-5 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[4px] border px-2 text-[11px] font-semibold ${activeBadge.badge}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${activeBadge.dot}`} />
                        {activeBadge.label}
                      </span>
                    )}
                    {detail?.oomKilled && (
                      <span className="inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-[4px] border border-rose-300 bg-rose-100 px-2 text-[11px] font-semibold text-rose-800">
                        OOM 强杀
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-slate-500">
                    <span title={selectedSummary.image} className="font-mono-code min-w-0 truncate rounded-[4px] bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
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
                      className="dv-btn-primary h-7 px-3"
                    >
                      {actionLoading === 'start' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      启动
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => void runAction('restart')}
                        disabled={actionLoading !== null}
                        className="dv-btn-secondary h-7 px-2.5"
                      >
                        {actionLoading === 'restart' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCw className="h-3.5 w-3.5 text-[#2563EB]" />}
                        重启
                      </button>
                      <button
                        type="button"
                        onClick={() => void runAction('stop')}
                        disabled={actionLoading !== null}
                        className="dv-btn-secondary h-7 px-2.5"
                      >
                        {actionLoading === 'stop' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5 text-amber-600" />}
                        停止
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => void runAction('remove')}
                    disabled={actionLoading !== null}
                    className="dv-btn-danger h-7 px-2.5"
                  >
                    {actionLoading === 'remove' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                    删除
                  </button>
                </div>
              </div>

              <div role="tablist" aria-label="容器详情标签页" className="relative flex items-center gap-5">
                {tabBar.ready && (
                  <span
                    aria-hidden="true"
                    style={{
                      width: `${tabBar.width}px`,
                      transform: `translate3d(${tabBar.left}px, 0, 0)`,
                    }}
                    className="pointer-events-none absolute bottom-0 left-0 h-[2px] bg-[#2563EB] transition-[transform,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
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
                      ref={(el) => {
                        tabRefs.current[key] = el;
                      }}
                      id={`ctr-tab-${key}`}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-controls={`ctr-panel-${key}`}
                      onClick={() => onTabChange(key)}
                      className={`relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap pb-1.5 text-xs font-semibold transition-colors ${
                        active ? 'text-[#2563EB]' : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {label}
                      <kbd
                        className={`ml-0.5 inline-flex h-[18px] items-center rounded px-1.5 font-mono-code text-[11px] ${
                          active ? 'bg-blue-50 text-blue-600' : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {hotkey}
                      </kbd>
                    </button>
                  );
                })}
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
                      hotkeysDisabled={hotkeysDisabled}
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
                    <OverviewPanel
                      serverId={serverId}
                      isLocal={isLocal}
                      detail={detail}
                      error={inspectError}
                      onRetry={() => setInspectTick((t) => t + 1)}
                      onOpenPath={onOpenFilePath}
                      onNotify={onNotify}
                    />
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
