import { lazy, Suspense, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Database,
  Disc3,
  Globe,
  HardDrive,
  Layers,
  Loader2,
  Plus,
  Recycle,
  RotateCw,
  ScrollText,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type {
  ConfirmFn,
  HostMetrics,
  ImageSummary,
  NavIntent,
  NavModule,
  NetworkSummary,
  NotifyFn,
  ServerInfo,
  StackSummary,
  Tab,
  TunnelCreateInput,
  TunnelView,
  VolumeSummary,
} from '../types';
import {
  errorMessage,
  formatBytes,
  formatUptime,
  friendlyConnError,
  transportLabel,
} from '../utils';
import Badge from './Badge';
import BackdropLayer from './BackdropLayer';
import EmptyHostHero from './EmptyHostHero';
import EmptyState from './EmptyState';
import HostInspectDrawer, {
  type HostInspectTab,
  type ProcessSortMode,
} from './HostInspectDrawer';
import InlineAlert from './InlineAlert';
import ActivityRibbon from './fx/ActivityRibbon';
import { Counter } from './fx/AnimatedText';
import BorderGlow from './fx/BorderGlow';
import DecryptedText from './fx/DecryptedText';
import GradualBlur from './fx/GradualBlur';
import LatticeLoader from './fx/LatticeLoader';
import RadialGauge from './fx/RadialGauge';
import SignalOrb from './fx/SignalOrb';
import SpecularButton from './fx/SpecularButton';
import TopProgressBar from './fx/TopProgressBar';
import { useFxLevel } from './fx/useFxLevel';

const LightRays = lazy(() => import('./fx/LightRays'));
const Radar = lazy(() => import('./fx/Radar'));

// 仅在会话首次进入总览页时播一次入场动画，切页返回不重播
let hasPlayedDashboardEntrance = false;

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  serverInfo: ServerInfo | null;
  connError: string;
  refreshTick: number;
  healthyCount: number;
  abnormalCount: number;
  onNavigate: (module: NavModule, intent?: NavIntent) => void;
  onOpenCreateContainer: () => void;
  onOpenServers: () => void;
  onRetry: () => void;
  retrying?: boolean;
  onResetHostKey?: () => void;
  tunnels?: TunnelView[];
  onCreateTunnel?: (serverId: string, input: TunnelCreateInput) => Promise<TunnelView>;
  onStopTunnel?: (tunnelId: string) => Promise<void>;
  onOpenContainer?: (cid: string, tab?: Tab) => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

interface Snapshot {
  stacks: StackSummary[];
  images: ImageSummary[];
  volumes: VolumeSummary[];
  networks: NetworkSummary[];
}

const EMPTY_SNAPSHOT: Snapshot = { stacks: [], images: [], volumes: [], networks: [] };

const fetchSnapshot = async (srvId: string): Promise<Snapshot> => {
  const [stacks, images, volumes, networks] = await Promise.all([
    api.listStacks(srvId),
    api.listImages(srvId),
    api.listVolumes(srvId),
    api.listNetworks(srvId),
  ]);
  return { stacks, images, volumes, networks };
};

function usageTone(pct: number, warnAt = 80, dangerAt = 92): 'neutral' | 'warning' | 'danger' {
  if (pct >= dangerAt) return 'danger';
  if (pct >= warnAt) return 'warning';
  return 'neutral';
}

function stackRatioTone(
  st: Pick<StackSummary, 'total' | 'running' | 'abnormal'>,
): 'neutral' | 'danger' | 'warning' | 'success' {
  if (st.total === 0) return 'neutral';
  if (st.running === 0) return 'danger';
  if (st.running < st.total || st.abnormal > 0) return 'warning';
  return 'success';
}

function formatMountPath(mount: string, maxLen = 22): string {
  if (!mount || mount.length <= maxLen) return mount;
  const parts = mount.split('/').filter(Boolean);
  if (parts.length <= 1) return `${mount.slice(0, maxLen - 1)}…`;
  const head = parts[0];
  const tail = parts[parts.length - 1];
  const candidate = `/${head}/…/${tail}`;
  if (candidate.length <= maxLen + 2) return candidate;
  return `/…/${tail.slice(-(maxLen - 4))}`;
}

function computeDelta(values: number[]): number | null {
  if (values.length < 2) return null;
  return values[values.length - 1] - values[values.length - 2];
}

function handlePanelMove(e: ReactPointerEvent<HTMLDivElement>) {
  if (e.pointerType !== 'mouse') return;
  const el = e.currentTarget;
  const rect = el.getBoundingClientRect();
  el.style.setProperty('--p-x', `${e.clientX - rect.left}px`);
  el.style.setProperty('--p-y', `${e.clientY - rect.top}px`);
}

export default function DashboardView({
  serverId,
  isLocal,
  connecting = false,
  serverInfo,
  connError,
  refreshTick,
  healthyCount,
  abnormalCount,
  onNavigate,
  onOpenCreateContainer,
  onOpenServers,
  onRetry,
  retrying = false,
  onResetHostKey,
  tunnels = [],
  onCreateTunnel,
  onStopTunnel,
  onOpenContainer,
  onNotify,
  onConfirm,
}: Props) {
  const { enabled: fxEnabled, isVivid } = useFxLevel();
  const [shouldAnimateEntrance] = useState(() => !hasPlayedDashboardEntrance);
  const [pruning, setPruning] = useState(false);
  const [hostMetrics, setHostMetrics] = useState<HostMetrics | null>(null);
  const [cpuHistory, setCpuHistory] = useState<number[]>([]);
  const [memHistory, setMemHistory] = useState<number[]>([]);
  const [metricsError, setMetricsError] = useState('');
  const [inspectOpen, setInspectOpen] = useState(false);
  const [inspectTab, setInspectTab] = useState<HostInspectTab>('processes');
  const [inspectSort, setInspectSort] = useState<ProcessSortMode>('cpu');
  const activeServerRef = useRef(serverId);
  const dashScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    hasPlayedDashboardEntrance = true;
  }, []);

  const openInspect = (tab: HostInspectTab, sort: ProcessSortMode = 'cpu') => {
    setInspectTab(tab);
    setInspectSort(sort);
    setInspectOpen(true);
  };

  useEffect(() => {
    activeServerRef.current = serverId;
    setPruning(false);
    setHostMetrics(null);
    setCpuHistory([]);
    setMemHistory([]);
    setMetricsError('');
    setInspectOpen(false);
  }, [serverId]);

  const hasServerInfo = Boolean(serverInfo);
  useEffect(() => {
    if (isLocal || !hasServerInfo || connError) {
      setHostMetrics(null);
      setMetricsError('');
      return;
    }
    let cancelled = false;
    let timerId = 0;
    let inFlight = false;

    const schedule = (ms: number) => {
      if (cancelled) return;
      if (timerId) window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        timerId = 0;
        void poll();
      }, ms);
    };

    const poll = async () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const res = await api.getHostMetrics(serverId);
        if (cancelled) return;
        setHostMetrics(res);
        if (res.cpuSampled) {
          setCpuHistory((prev) => [...prev.slice(-19), res.cpuPercent]);
        }
        setMemHistory((prev) => [...prev.slice(-19), res.memPercent]);
        setMetricsError('');
        schedule(res.cpuSampled ? 5000 : 1000);
      } catch (err) {
        if (cancelled) return;
        setMetricsError(errorMessage(err, '指标采集暂不可用'));
        schedule(10000);
      } finally {
        inFlight = false;
      }
    };

    const onVisibility = () => {
      if (!document.hidden && !cancelled) {
        if (timerId) {
          window.clearTimeout(timerId);
          timerId = 0;
        }
        void poll();
      }
    };

    void poll();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      if (timerId) window.clearTimeout(timerId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [serverId, isLocal, hasServerInfo, connError, refreshTick]);

  const { data, loading: loadingSnapshot, hasLoaded, error: loadError, reload } = useServerData(
    serverId,
    fetchSnapshot,
    {
      initial: EMPTY_SNAPSHOT,
      enabled: !!serverInfo,
      resetKey: serverInfo?.serverVersion ?? '',
      refreshKey: refreshTick,
      keepPreviousData: true,
    },
  );
  const { stacks, images, volumes, networks } = data;

  const topImages = useMemo(
    () =>
      [...images]
        .sort((a, b) => {
          const ad = a.dangling ? 1 : 0;
          const bd = b.dangling ? 1 : 0;
          if (ad !== bd) return ad - bd;
          return b.size - a.size;
        })
        .slice(0, 8),
    [images],
  );

  const handlePruneAll = async () => {
    const targetServer = serverId;
    const ok = await onConfirm(
      '一键清理无用资源',
      '将清理未使用的悬空镜像、未挂载的匿名数据卷和未连接网络，确定继续？',
      { confirmLabel: '开始清理', danger: true },
    );
    if (!ok || activeServerRef.current !== targetServer) return;
    setPruning(true);
    try {
      const results = await Promise.allSettled([
        api.pruneImages(targetServer),
        api.pruneVolumes(targetServer),
        api.pruneNetworks(targetServer),
      ]);
      if (activeServerRef.current !== targetServer) return;
      const imgRes = results[0].status === 'fulfilled' ? results[0].value : null;
      const volRes = results[1].status === 'fulfilled' ? results[1].value : null;
      const netRes = results[2].status === 'fulfilled' ? results[2].value : null;
      const reclaimed = (imgRes?.spaceReclaimed ?? 0) + (volRes?.spaceReclaimed ?? 0);
      const labels = ['镜像', '数据卷', '网络'];
      const failedNames = results
        .map((r, i) => (r.status === 'rejected' ? labels[i] : null))
        .filter((x): x is string => x !== null);
      if (failedNames.length > 0) {
        onNotify(false, `${failedNames.join('、')}清理失败，其余已释放 ${formatBytes(reclaimed)}`);
      } else {
        onNotify(
          true,
          `清理完成：释放 ${formatBytes(reclaimed)} · 卷 ${volRes?.count ?? 0} 个 · 网络 ${netRes?.count ?? 0} 个`,
        );
      }
      await reload(targetServer);
    } finally {
      if (activeServerRef.current === targetServer) setPruning(false);
    }
  };

  if (connError || !serverInfo) {
    if (connecting && !connError) {
      return (
        <main className="dv-hero-backdrop font-ui-sans relative flex h-full w-full items-center justify-center overflow-hidden p-6">
          <div className="relative flex flex-col items-center justify-center gap-3">
            <div className="relative flex h-[280px] w-[280px] items-center justify-center">
              <Suspense fallback={null}>
                <Radar state="scanning" size={280} className="absolute inset-0" />
              </Suspense>
              <div className="relative z-10 flex flex-col items-center gap-2 rounded-xl border border-line bg-surface/90 px-6 py-4 shadow-sm backdrop-blur-sm">
                <LatticeLoader
                  showTimer
                  label={`正在连接${isLocal ? '本机 Docker 引擎' : '远程 SSH 主机'}…`}
                />
              </div>
            </div>
          </div>
        </main>
      );
    }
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
            title="DevDeck 开发者远程工作台"
            rotatingSubtitles={[
              '一键接管远程 Docker',
              'SSH 终端与端口转发',
              'AI 日志诊断与 SQL 助手',
            ]}
            subtitle="跨容器实时聚合日志与全量服务编排，一屏直达。"
            statusCode={isLocal ? 'PIPE' : 'SSH'}
            description={friendlyConnError(connError, isLocal)}
            actionLabel="添加远程 SSH 主机"
            onAction={onOpenServers}
            secondaryAction={{
              label: '重试连接',
              icon: <RotateCw className={`h-3.5 w-3.5 ${retrying ? 'animate-spin' : ''}`} />,
              onClick: onRetry,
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
                title: '多容器实时日志聚合',
                desc: '同时汇总 12 个容器实时流，一键筛报错并保留堆栈，点击直达终端。',
                icon: <ScrollText className="h-4 w-4" />,
              },
              {
                title: 'SSH 零安装直连',
                desc: '远端无需装 Agent 或开新端口，终端内置常用排查命令。',
                icon: <Terminal className="h-4 w-4" />,
              },
              {
                title: '本机加密 + 全量管理',
                desc: 'AES-256-GCM 加密凭据，完整覆盖编排、镜像、数据卷与网络。',
                icon: <ShieldCheck className="h-4 w-4" />,
              },
            ]}
          />
        </div>
      </main>
    );
  }

  let totalImageSize = 0;
  let maxImageSize = 0;
  let danglingImages = 0;
  for (const img of images) {
    totalImageSize += img.size;
    if (img.size > maxImageSize) maxImageSize = img.size;
    if (img.dangling) danglingImages++;
  }
  const unusedVolumes = volumes.filter((v) => !v.inUse).length;
  const inUseVolumes = volumes.length - unusedVolumes;
  const taggedImages = Math.max(0, images.length - danglingImages);
  const abnormalStacks = stacks.filter((s) => s.abnormal > 0).length;
  const firstAbnormalStack = stacks.find((s) => s.abnormal > 0)?.name;
  const healthyStacks = stacks.filter(
    (s) => s.total > 0 && s.running === s.total && s.abnormal === 0,
  ).length;
  const customNetworks = networks.filter(
    (n) => n.name !== 'bridge' && n.name !== 'host' && n.name !== 'none',
  ).length;
  const [memValue, memUnit] = formatBytes(serverInfo.memTotal).split(' ');
  const totalContainers = Math.max(serverInfo.containers, healthyCount + abnormalCount);
  const stoppedContainers = Math.max(0, totalContainers - healthyCount - abnormalCount);
  const healthyPct = totalContainers > 0 ? (healthyCount / totalContainers) * 100 : 0;

  const cpuTone = hostMetrics ? usageTone(hostMetrics.cpuPercent, 75, 90) : 'neutral';
  const memTone = hostMetrics ? usageTone(hostMetrics.memPercent, 80, 92) : 'neutral';
  const cpuDelta = computeDelta(cpuHistory);
  const memDelta = computeDelta(memHistory);
  const entranceCls = shouldAnimateEntrance && fxEnabled ? 'dv-view-in' : '';

  return (
    <main className="relative h-full w-full overflow-hidden bg-bg">
      <TopProgressBar
        visible={loadingSnapshot || retrying}
        ariaLabel="正在刷新主机总览数据"
      />
      <div ref={dashScrollRef} className="relative z-10 h-full overflow-y-auto px-5 py-5 lg:px-6">
        <div className={`mx-auto max-w-[var(--dv-page-max)] space-y-4 ${entranceCls}`}>
          {loadError && <InlineAlert message={`资源统计加载失败：${loadError}`} mono={false} />}
          {metricsError && !hostMetrics && !isLocal && (
            <InlineAlert tone="warning" message={`宿主机监控采集异常：${metricsError}`} mono={false} />
          )}

          {/* 第一行：1024–1279px 上下排列；≥1280px 左右 7:5 并排 */}
          <div className="grid grid-cols-12 items-stretch gap-4">
            {/* 主机 Hero 卡（vivid 保留 LightRays；calm 仅网格与聚光，克制层次） */}
            <BorderGlow className="col-span-12 flex xl:col-span-7" radius="14px" introSweep>
            <section
              onPointerMove={fxEnabled ? handlePanelMove : undefined}
              className="dv-panel group flex flex-1 flex-col justify-between"
            >
              {fxEnabled && (
                <>
                  <div aria-hidden="true" className="dv-hero-grid-bg pointer-events-none absolute inset-0" />
                  {isVivid && (
                    <Suspense fallback={null}>
                      <LightRays opacityDark={0.28} opacityLight={0.12} />
                    </Suspense>
                  )}
                  <div aria-hidden="true" className="dv-hero-spotlight pointer-events-none absolute inset-0" />
                  <div aria-hidden="true" className="dv-hero-laser-bezel" />
                  <div
                    aria-hidden="true"
                    className="dv-panel-pointer-glow pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                  />
                </>
              )}

              <div className="relative z-10 flex flex-1 flex-col justify-between gap-5 p-5 lg:p-6">
                <div className="space-y-3">
                  {/* 状态元信息行 */}
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral" mono>
                      Docker {serverInfo.serverVersion}
                    </Badge>
                    <Badge tone="neutral">{transportLabel(serverInfo.transport)}</Badge>
                    {!isLocal && hostMetrics && !metricsError && (
                      <Badge tone="success">
                        <span className="inline-flex items-center gap-1.5">
                          <SignalOrb tone="success" size="xs" />
                          <span>5s 实时</span>
                        </span>
                      </Badge>
                    )}
                    {!isLocal && metricsError && hostMetrics && (
                      <Badge tone="warning">采集异常</Badge>
                    )}
                  </div>

                  {/* 主机名（高对比纯白 + 挂载/悬停解码动效，无渐变发虚） */}
                  <div className="min-w-0">
                    <h1
                      title={serverInfo.name}
                      className="truncate text-xl font-semibold leading-tight tracking-[-0.025em] text-fg lg:text-[22px]"
                    >
                      {fxEnabled ? (
                        <DecryptedText text={serverInfo.name} animateOnHover durationMs={320} />
                      ) : (
                        serverInfo.name
                      )}
                    </h1>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-2/85">
                      <span className="whitespace-nowrap">{serverInfo.operatingSystem}</span>
                      <span aria-hidden="true" className="text-fg-3">·</span>
                      <span className="font-mono-code whitespace-nowrap text-fg-2">{serverInfo.architecture}</span>
                      {hostMetrics && (
                        <>
                          <span aria-hidden="true" className="text-fg-3">·</span>
                          <span className="whitespace-nowrap tabular-nums">
                            已运行 {formatUptime(hostMetrics.uptimeSec)}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {/* 严格单行操作栏：全页唯一蓝色主按钮（镜面高光）+ 其余中性按钮 */}
                <div className="flex flex-nowrap items-center gap-2 overflow-x-auto dv-no-scrollbar">
                  <SpecularButton
                    type="button"
                    onClick={onOpenCreateContainer}
                    className="h-9 shrink-0 whitespace-nowrap px-3.5 text-sm"
                  >
                    <Plus className="h-4 w-4" />
                    <span>新建容器</span>
                  </SpecularButton>
                  {!isLocal && hostMetrics && (
                    <button
                      type="button"
                      onClick={() => openInspect('ports')}
                      className="dv-btn-secondary h-9 shrink-0 whitespace-nowrap px-3 text-sm"
                    >
                      <Globe className="h-3.5 w-3.5 text-fg-3" />
                      <span>监听端口</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onNavigate('logs')}
                    className="dv-btn-secondary h-9 shrink-0 whitespace-nowrap px-3 text-sm"
                  >
                    <ScrollText className="h-3.5 w-3.5 text-fg-3" />
                    <span>聚合日志</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePruneAll()}
                    disabled={pruning}
                    className="dv-btn-secondary h-9 shrink-0 whitespace-nowrap px-3 text-sm"
                  >
                    {pruning ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Recycle className="h-3.5 w-3.5 text-fg-3" />
                    )}
                    <span>一键清理</span>
                  </button>
                </div>
              </div>

              {/* 底部单行硬件规格条（不再拆成两行胶囊） */}
              <div className="relative z-10 flex flex-nowrap items-center gap-x-3 overflow-x-auto border-t border-line bg-surface-2/40 px-5 py-3 text-xs leading-none text-fg-2 dv-no-scrollbar lg:px-6">
                <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                  <span className="text-fg-3">CPU</span>
                  <span className="font-semibold tabular-nums text-fg">
                    <Counter value={serverInfo.ncpu} /> 核
                  </span>
                </span>
                <span aria-hidden="true" className="text-line-strong">·</span>
                <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                  <span className="text-fg-3">内存</span>
                  <span className="font-semibold tabular-nums text-fg">
                    {memValue} {memUnit}
                  </span>
                </span>
                {hostMetrics && (
                  <>
                    <span aria-hidden="true" className="text-line-strong">·</span>
                    <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                      <span className="text-fg-3">负载</span>
                      <span className="font-medium tabular-nums text-fg">
                        {hostMetrics.load1.toFixed(2)} / {hostMetrics.load5.toFixed(2)} / {hostMetrics.load15.toFixed(2)}
                      </span>
                    </span>
                  </>
                )}
              </div>
            </section>
            </BorderGlow>

            {/* CPU 使用率卡（单层通栏点阵示波器舞台 + 方向流光边） */}
            <BorderGlow
              className="col-span-12 flex xl:col-span-5"
              radius="14px"
              glowColor={
                cpuTone === 'danger'
                  ? 'var(--danger)'
                  : cpuTone === 'warning'
                    ? 'var(--warning)'
                    : 'var(--accent)'
              }
            >
            <section
              onPointerMove={fxEnabled ? handlePanelMove : undefined}
              className="dv-panel group flex flex-1 flex-col justify-between"
            >
              {fxEnabled && (
                <div
                  aria-hidden="true"
                  className="dv-panel-pointer-glow pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                />
              )}
              <div className="relative z-10 flex items-start justify-between gap-3 px-5 pb-3 pt-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-fg-2">CPU 使用率</span>
                    {!isLocal && cpuDelta !== null && Math.abs(cpuDelta) >= 0.05 && (
                      <Badge
                        tone={cpuTone === 'danger' ? 'danger' : cpuDelta > 0 ? 'warning' : 'neutral'}
                        mono
                      >
                        {cpuDelta > 0 ? '+' : ''}
                        {cpuDelta.toFixed(1)}%
                      </Badge>
                    )}
                  </div>
                  <div className="mt-1.5 font-ui-sans text-[28px] font-semibold leading-none tracking-[-0.03em] tabular-nums text-fg">
                    {!isLocal && hostMetrics ? (
                      hostMetrics.cpuSampled ? (
                        <Counter value={hostMetrics.cpuPercent} decimals={1} suffix="%" />
                      ) : (
                        <span className="text-base font-medium text-fg-3">采样中…</span>
                      )
                    ) : (
                      <Counter value={serverInfo.ncpu} suffix=" 核" />
                    )}
                  </div>
                </div>

                {!isLocal && hostMetrics && (
                  <button
                    type="button"
                    onClick={() => openInspect('processes', 'cpu')}
                    className="dv-btn-ghost h-7 shrink-0 whitespace-nowrap gap-1 px-2 text-xs text-fg-2 hover:text-fg"
                  >
                    <span>进程 Top</span>
                    <ArrowUpRight className="h-3.5 w-3.5 text-fg-3" />
                  </button>
                )}
              </div>

              <div className="dv-panel-stage relative z-10 flex-1 border-t border-line/60">
                {!isLocal ? (
                  <ActivityRibbon
                    values={cpuHistory}
                    tone={cpuTone === 'neutral' ? 'accent' : cpuTone}
                    height={108}
                    autoScale
                  />
                ) : (
                  <div className="flex h-[108px] items-center justify-center px-5 text-xs text-fg-3">
                    <span>本机引擎未开启 SSH 采样 · </span>
                    <span className="font-mono-code ml-1 text-fg-2">{serverInfo.architecture}</span>
                  </div>
                )}
              </div>

              <div className="relative z-10 flex items-center justify-between gap-2 px-5 py-3 text-caption leading-none text-fg-3">
                <span className="truncate tabular-nums">
                  {!isLocal && hostMetrics
                    ? `1 分钟负载均值 ${hostMetrics.load1.toFixed(2)}`
                    : '本机逻辑处理器总数'}
                </span>
                <span className="shrink-0 whitespace-nowrap">悬停查看明细</span>
              </div>
            </section>
            </BorderGlow>
          </div>

          {/* 第二行：内存 + 磁盘 + 容器健康（宽屏三列等高，窄屏两列平衡展开避免截字） */}
          <div className="grid grid-cols-1 items-stretch gap-4 md:grid-cols-2 lg:grid-cols-3">
            {/* 内存占用卡 */}
            <section
              onPointerMove={fxEnabled ? handlePanelMove : undefined}
              className="dv-panel group flex flex-col justify-between"
            >
              {fxEnabled && (
                <div
                  aria-hidden="true"
                  className="dv-panel-pointer-glow pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                />
              )}
              <div className="relative z-10 px-4 pb-3 pt-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-xs font-medium text-fg-2">内存占用</span>
                    {!isLocal && memTone !== 'neutral' && (
                      <Badge tone={memTone}>
                        {memTone === 'danger' ? '紧张' : '偏高'}
                      </Badge>
                    )}
                    {!isLocal && memTone === 'neutral' && memDelta !== null && Math.abs(memDelta) >= 0.05 && (
                      <Badge tone="neutral" mono>
                        {memDelta > 0 ? '+' : ''}
                        {memDelta.toFixed(1)}%
                      </Badge>
                    )}
                  </div>
                  {!isLocal && hostMetrics && (
                    <button
                      type="button"
                      onClick={() => openInspect('processes', 'mem')}
                      className="dv-btn-ghost h-7 shrink-0 whitespace-nowrap gap-1 px-2 text-xs text-fg-2 hover:text-fg"
                    >
                      <span>进程 Top</span>
                      <ArrowUpRight className="h-3.5 w-3.5 text-fg-3" />
                    </button>
                  )}
                </div>

                <div className="mt-1.5 flex items-baseline justify-between gap-2">
                  <div className="font-ui-sans text-[26px] font-semibold leading-none tracking-[-0.03em] tabular-nums text-fg">
                    {!isLocal && hostMetrics ? (
                      <Counter value={hostMetrics.memPercent} decimals={1} suffix="%" />
                    ) : (
                      <span>
                        {memValue}{' '}
                        <span className="text-sm font-medium text-fg-3">{memUnit}</span>
                      </span>
                    )}
                  </div>
                  {!isLocal && hostMetrics && (
                    <span className="shrink-0 whitespace-nowrap text-caption tabular-nums text-fg-3">
                      {formatBytes(hostMetrics.memUsedBytes)} / {formatBytes(hostMetrics.memTotalBytes)}
                    </span>
                  )}
                </div>
              </div>

              <div className="dv-panel-stage relative z-10 flex-1 border-t border-line/60">
                {!isLocal ? (
                  <ActivityRibbon values={memHistory} tone={memTone} height={78} autoScale />
                ) : (
                  <div className="flex h-[78px] items-center justify-center px-4 text-xs text-fg-3">
                    分配给本机 Docker 的物理内存
                  </div>
                )}
              </div>

              <div className="relative z-10 flex items-center justify-between gap-2 px-4 py-3 text-caption leading-none text-fg-3">
                <span className="truncate tabular-nums">
                  {!isLocal && hostMetrics
                    ? hostMetrics.swapTotalBytes > 0
                      ? `Swap ${formatBytes(hostMetrics.swapUsedBytes)} / ${formatBytes(hostMetrics.swapTotalBytes)}`
                      : `可用 ${formatBytes(hostMetrics.memAvailBytes)}`
                    : '宿主机物理内存总量'}
                </span>
                <span className="shrink-0 whitespace-nowrap">
                  {!isLocal && hostMetrics ? `共 ${formatBytes(hostMetrics.memTotalBytes)}` : 'LOCAL'}
                </span>
              </div>
            </section>

            {/* 磁盘空间卡（路径智能中间省略，细长精准进度条） */}
            <section
              onPointerMove={fxEnabled ? handlePanelMove : undefined}
              className="dv-panel group flex flex-col justify-between"
            >
              {fxEnabled && (
                <div
                  aria-hidden="true"
                  className="dv-panel-pointer-glow pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                />
              )}
              <div className="relative z-10 flex items-center justify-between gap-2 px-4 pb-2.5 pt-4">
                <span className="text-xs font-medium text-fg-2">磁盘空间</span>
                <span className="shrink-0 whitespace-nowrap text-caption tabular-nums text-fg-3">
                  {hostMetrics ? `${hostMetrics.disks.length} 个挂载点` : '水位监控'}
                </span>
              </div>

              <div className="dv-panel-stage relative z-10 flex flex-1 flex-col justify-center border-t border-line/60 px-4 py-3.5">
                {!isLocal && hostMetrics && hostMetrics.disks.length > 0 ? (
                  <div className="max-h-[126px] space-y-3 overflow-y-auto dv-no-scrollbar">
                    {hostMetrics.disks.map((d) => {
                      const dTone = usageTone(d.usedPercent, 85, 95);
                      const barCls =
                        dTone === 'danger'
                          ? 'bg-danger'
                          : dTone === 'warning'
                            ? 'bg-warning'
                            : 'bg-accent/75';
                      const pctCls =
                        dTone === 'danger'
                          ? 'text-danger-fg'
                          : dTone === 'warning'
                            ? 'text-warning-fg'
                            : 'text-fg-2';
                      return (
                        <div key={d.mount} className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-caption leading-none">
                            <span
                              title={`${d.mount} (${d.filesystem})`}
                              className="font-mono-code min-w-0 truncate font-medium text-fg"
                            >
                              {formatMountPath(d.mount, 20)}
                            </span>
                            <span className={`shrink-0 whitespace-nowrap font-semibold tabular-nums ${pctCls}`}>
                              {d.usedPercent.toFixed(0)}%
                            </span>
                          </div>
                          <div className="h-1 w-full overflow-hidden rounded-full bg-fg/10">
                            <div
                              className={`h-full rounded-full transition-all duration-500 ${barCls} ${
                                fxEnabled && dTone === 'warning'
                                  ? 'shadow-[0_0_8px_color-mix(in_srgb,var(--warning)_55%,transparent)]'
                                  : fxEnabled && dTone === 'danger'
                                    ? 'shadow-[0_0_8px_color-mix(in_srgb,var(--danger)_60%,transparent)]'
                                    : ''
                              }`}
                              style={{ width: `${Math.max(3, Math.min(100, d.usedPercent))}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-[11px] leading-none tabular-nums text-fg-3">
                            <span>
                              {formatBytes(d.usedBytes)} / {formatBytes(d.totalBytes)}
                            </span>
                            {dTone !== 'neutral' && (
                              <span className={pctCls}>
                                {dTone === 'danger' ? '严重' : '预警'}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center gap-1.5 py-4 text-center text-xs text-fg-3">
                    <HardDrive className="h-4 w-4 text-fg-3" />
                    <span>{isLocal ? '本地存储由宿主系统托管' : '等待挂载点采样…'}</span>
                  </div>
                )}
              </div>

              <div className="relative z-10 flex items-center justify-between gap-2 px-4 py-3 text-caption leading-none text-fg-3">
                <span className="truncate">≥85% 触发琥珀预警</span>
                <span className="shrink-0 whitespace-nowrap">≥95% 严重</span>
              </div>
            </section>

            {/* 容器健康卡（细圆环 + 右侧三行整齐计数，绝不断字） */}
            <button
              type="button"
              aria-label={abnormalCount > 0 ? '查看异常容器' : '查看容器列表'}
              onClick={() =>
                onNavigate(
                  'containers',
                  abnormalCount > 0 ? { containerFilter: 'abnormal' } : undefined,
                )
              }
              className={`dv-panel dv-panel-hover group flex w-full flex-col justify-between text-left md:col-span-2 lg:col-span-1 ${
                abnormalCount > 0 ? 'dv-panel-alert' : ''
              }`}
            >
              <div className="flex w-full items-center justify-between gap-2 px-4 pb-2.5 pt-4">
                <span className="text-xs font-medium text-fg-2">容器健康</span>
                <span
                  className={`inline-flex shrink-0 items-center whitespace-nowrap text-caption font-medium leading-none ${
                    abnormalCount > 0 ? 'text-danger-fg' : 'text-fg-3'
                  }`}
                >
                  {totalContainers > 0 ? `${healthyPct.toFixed(0)}% 可用` : '无容器'}
                </span>
              </div>

              <div className="dv-panel-stage flex w-full flex-1 items-center justify-center gap-4 border-t border-line/60 px-4 py-4">
                <RadialGauge
                  percent={healthyPct}
                  size={78}
                  strokeWidth={5}
                  tone={abnormalCount > 0 ? 'danger' : 'success'}
                >
                  <span className="font-ui-sans text-xl font-semibold leading-none tracking-[-0.03em] tabular-nums text-fg">
                    <Counter value={healthyCount} />
                  </span>
                  <span className="mt-0.5 text-[11px] leading-none tabular-nums text-fg-3">
                    / {totalContainers}
                  </span>
                </RadialGauge>

                <div className="min-w-0 flex-1 space-y-2 text-xs leading-none">
                  <div className="flex items-center justify-between gap-2 whitespace-nowrap">
                    <span className="text-fg-3">健康</span>
                    <span className="font-semibold tabular-nums text-fg">
                      <Counter value={healthyCount} />
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 whitespace-nowrap">
                    <span className="text-fg-3">异常</span>
                    <span
                      className={`font-semibold tabular-nums ${
                        abnormalCount > 0 ? 'text-danger-fg' : 'text-fg-2'
                      }`}
                    >
                      <Counter value={abnormalCount} />
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 whitespace-nowrap">
                    <span className="text-fg-3">已停</span>
                    <span className="font-semibold tabular-nums text-fg-2">
                      <Counter value={stoppedContainers} />
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex w-full items-center justify-between gap-2 px-4 py-3 text-caption leading-none text-fg-3">
                <span className="truncate">
                  {abnormalCount > 0 ? '点击直达异常容器筛选' : '点击浏览全部容器'}
                </span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-fg-3 transition group-hover:translate-x-0.5 group-hover:text-fg" />
              </div>
            </button>
          </div>

          {/* 第三行：4 个单色精密资源磁贴（带语义占比条与直观分率提示） */}
          <div className="grid grid-cols-2 items-stretch gap-4 lg:grid-cols-4">
            {[
              {
                key: 'stacks' as const,
                label: '编排',
                value: stacks.length,
                barTone: abnormalStacks > 0 ? 'bg-danger' : 'bg-accent/75',
                barPct: stacks.length > 0 ? (healthyStacks / stacks.length) * 100 : 0,
                barTitle:
                  stacks.length > 0
                    ? `健康编排占比：${healthyStacks}/${stacks.length}（${Math.round((healthyStacks / stacks.length) * 100)}%）`
                    : '暂无 Compose 编排项目',
                barRatio: stacks.length > 0 ? `${healthyStacks}/${stacks.length} 正常` : '0/0',
                sub:
                  abnormalStacks > 0 ? (
                    <span className="font-medium text-danger-fg">{abnormalStacks} 异常</span>
                  ) : stacks.length > 0 ? (
                    '全部健康'
                  ) : (
                    '暂无项目'
                  ),
                intent: firstAbnormalStack ? { focusStack: firstAbnormalStack } : undefined,
                icon: Layers,
              },
              {
                key: 'images' as const,
                label: '镜像',
                value: images.length,
                barTone: danglingImages > 0 ? 'bg-warning' : 'bg-accent/75',
                barPct: images.length > 0 ? (taggedImages / images.length) * 100 : 0,
                barTitle:
                  images.length > 0
                    ? `有效标签镜像占比：${taggedImages}/${images.length}（${danglingImages} 个悬空可清理）`
                    : '暂无本地镜像',
                barRatio: images.length > 0 ? `${taggedImages}/${images.length} 有效` : '0/0',
                sub:
                  danglingImages > 0 ? (
                    <>
                      <span>{formatBytes(totalImageSize)} · </span>
                      <span className="font-medium text-warning-fg">{danglingImages} 悬空</span>
                    </>
                  ) : (
                    formatBytes(totalImageSize)
                  ),
                intent: undefined,
                icon: Disc3,
              },
              {
                key: 'volumes' as const,
                label: '数据卷',
                value: volumes.length,
                barTone: unusedVolumes > 0 ? 'bg-warning' : 'bg-accent/75',
                barPct: volumes.length > 0 ? (inUseVolumes / volumes.length) * 100 : 0,
                barTitle:
                  volumes.length > 0
                    ? `已挂载数据卷占比：${inUseVolumes}/${volumes.length}（${unusedVolumes} 个未使用）`
                    : '暂无数据卷',
                barRatio: volumes.length > 0 ? `${inUseVolumes}/${volumes.length} 已用` : '0/0',
                sub:
                  unusedVolumes > 0 ? (
                    <span className="font-medium text-warning-fg">{unusedVolumes} 未用</span>
                  ) : volumes.length > 0 ? (
                    '全部挂载中'
                  ) : (
                    '暂无数据卷'
                  ),
                intent: unusedVolumes > 0 ? { volumeFilter: 'unused' as const } : undefined,
                icon: Database,
              },
              {
                key: 'networks' as const,
                label: '网络',
                value: networks.length,
                barTone: 'bg-accent/75',
                barPct: networks.length > 0 ? (customNetworks / networks.length) * 100 : 0,
                barTitle:
                  networks.length > 0
                    ? `自定义网络占比：${customNetworks}/${networks.length}（其余为内置网络）`
                    : '暂无网络',
                barRatio: networks.length > 0 ? `${customNetworks}/${networks.length} 自定义` : '0/0',
                sub:
                  customNetworks > 0
                    ? `${networks.length - customNetworks} 个内置`
                    : '仅内置网络',
                intent: undefined,
                icon: Globe,
              },
            ].map((tile) => {
              const Icon = tile.icon;
              return (
                <button
                  key={tile.key}
                  type="button"
                  title={tile.barTitle}
                  aria-label={`查看${tile.label}`}
                  onClick={() => onNavigate(tile.key, tile.intent)}
                  className="dv-panel dv-panel-hover group relative flex h-full min-h-[126px] flex-col justify-between p-4 text-left"
                >
                  {fxEnabled && (
                    <div
                      aria-hidden="true"
                      className="dv-panel-pointer-glow pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                    />
                  )}
                  <div className="relative z-10 flex w-full items-center justify-between gap-2">
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-sunken text-fg-2 transition-colors group-hover:border-accent-border group-hover:text-accent-fg">
                      <Icon className="h-4 w-4" />
                    </div>
                    <ArrowRight className="h-3.5 w-3.5 shrink-0 text-fg-3 transition group-hover:translate-x-0.5 group-hover:text-fg" />
                  </div>
                  <div className="relative z-10 mt-3 flex w-full items-baseline justify-between gap-2">
                    <span className="font-ui-sans text-[26px] font-semibold leading-none tracking-[-0.03em] tabular-nums text-fg">
                      {!hasLoaded ? '—' : <Counter value={tile.value} />}
                    </span>
                    <span className="whitespace-nowrap text-xs font-medium text-fg-2">
                      {tile.label}
                    </span>
                  </div>
                  <div className="relative z-10 mt-2.5 w-full space-y-1.5">
                    <div
                      title={tile.barTitle}
                      className="h-[3px] w-full overflow-hidden rounded-full bg-fg/10"
                    >
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${tile.barTone}`}
                        style={{
                          width: tile.value > 0 ? `${Math.max(4, Math.min(100, tile.barPct))}%` : '0%',
                        }}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 text-caption text-fg-3">
                      <span className="min-w-0 truncate">{tile.sub}</span>
                      <span
                        title={tile.barTitle}
                        className="font-mono-code shrink-0 whitespace-nowrap tabular-nums text-fg-3/90"
                      >
                        {hasLoaded ? tile.barRatio : '—'}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* 第四行：双栏详情（Compose + 镜像空间分布） */}
          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2">
            <section className="dv-panel flex flex-col">
              <div className="flex items-center justify-between border-b border-line bg-surface-2/50 px-5 py-3">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-fg">Compose 编排项目</h3>
                  <Badge tone="neutral" mono>
                    {stacks.length}
                  </Badge>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('stacks')}
                  className="dv-btn-ghost h-7 whitespace-nowrap px-2 text-xs text-fg-2 hover:text-fg"
                >
                  查看全部 →
                </button>
              </div>
              {stacks.length === 0 ? (
                <div className="flex flex-1 items-center justify-center p-4">
                  <EmptyState
                    variant="embedded"
                    icon={<Layers className="h-5 w-5" />}
                    title="暂无 Compose 编排项目"
                    description="可在编排页面一键部署新的 Docker Compose 服务栈。"
                    action={
                      <button
                        type="button"
                        onClick={() => onNavigate('stacks')}
                        className="dv-btn-secondary h-8 px-3 text-xs"
                      >
                        前往编排管理
                      </button>
                    }
                    className="w-full py-8"
                  />
                </div>
              ) : (
                <div className="flex-1 divide-y divide-line">
                  {stacks.slice(0, 8).map((st) => (
                    <button
                      key={st.name}
                      type="button"
                      onClick={() => onNavigate('stacks', { focusStack: st.name })}
                      className="group/row flex min-h-[52px] w-full items-center justify-between gap-4 px-5 py-2.5 text-left transition hover:bg-surface-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium leading-snug text-fg">
                          {st.name}
                        </div>
                        <div className="font-mono-code mt-0.5 truncate text-caption leading-tight text-fg-3">
                          {st.workingDir || '-'}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Badge tone={stackRatioTone(st)} mono>
                          {st.running}/{st.total}
                        </Badge>
                        {st.abnormal > 0 && (
                          <Badge tone="danger" mono>
                            {st.abnormal} 异常
                          </Badge>
                        )}
                        <ArrowRight className="h-3.5 w-3.5 text-fg-3 transition group-hover/row:translate-x-0.5 group-hover/row:text-fg" />
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>

            <section className="dv-panel flex flex-col">
              <div className="flex items-center justify-between border-b border-line bg-surface-2/50 px-5 py-3">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-fg">镜像空间分布</h3>
                  <Badge tone="neutral" mono>
                    共 {formatBytes(totalImageSize)}
                  </Badge>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('images')}
                  className="dv-btn-ghost h-7 whitespace-nowrap px-2 text-xs text-fg-2 hover:text-fg"
                >
                  查看全部 →
                </button>
              </div>
              {topImages.length === 0 ? (
                <div className="flex flex-1 items-center justify-center p-4">
                  <EmptyState
                    variant="embedded"
                    icon={<Disc3 className="h-5 w-5" />}
                    title="暂无本地镜像"
                    description="拉取镜像或创建容器后，此处将展示镜像空间占比排行。"
                    action={
                      <button
                        type="button"
                        onClick={() => onNavigate('images')}
                        className="dv-btn-secondary h-8 px-3 text-xs"
                      >
                        前往镜像管理
                      </button>
                    }
                    className="w-full py-8"
                  />
                </div>
              ) : (
                <div className="flex-1 divide-y divide-line">
                  {topImages.map((im) => {
                    const pct = maxImageSize > 0 ? (im.size / maxImageSize) * 100 : 0;
                    const label = im.repoTags?.[0] || im.shortId;
                    return (
                      <button
                        key={im.id}
                        type="button"
                        onClick={() => onNavigate('images', { imageQuery: label })}
                        className="group/row flex min-h-[52px] w-full flex-col justify-center px-5 py-2.5 text-left transition hover:bg-surface-2"
                      >
                        <div className="flex w-full items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`font-mono-code truncate text-xs leading-snug ${
                                im.dangling ? 'text-warning-fg' : 'text-fg'
                              }`}
                            >
                              {label}
                            </span>
                            {im.dangling && <Badge tone="warning">悬空</Badge>}
                          </div>
                          <span className="flex shrink-0 items-center gap-2 whitespace-nowrap font-mono-code text-caption font-medium tabular-nums text-fg-3">
                            {formatBytes(im.size)}
                            <ArrowRight className="h-3.5 w-3.5 text-fg-3 transition group-hover/row:translate-x-0.5 group-hover/row:text-fg" />
                          </span>
                        </div>
                        <div className="mt-2 h-[3px] w-full overflow-hidden rounded-full bg-fg/10">
                          <div
                            className={`h-full w-full origin-left rounded-full transition-transform duration-300 ${
                              im.dangling ? 'bg-warning' : 'bg-accent/75'
                            }`}
                            style={{ transform: `scaleX(${Math.max(4, pct) / 100})` }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
      <GradualBlur scrollRef={dashScrollRef} position="both" size={24} fadeColor="var(--bg)" />

      {inspectOpen && !isLocal && onCreateTunnel && onStopTunnel && (
        <HostInspectDrawer
          open={inspectOpen}
          serverId={serverId}
          serverName={serverInfo.name}
          initialTab={inspectTab}
          initialProcessSort={inspectSort}
          tunnels={tunnels}
          onClose={() => setInspectOpen(false)}
          onOpenContainer={(cid, targetTab) => {
            onOpenContainer?.(cid, targetTab);
          }}
          onCreateTunnel={onCreateTunnel}
          onStopTunnel={onStopTunnel}
          onNotify={onNotify}
        />
      )}
    </main>
  );
}
