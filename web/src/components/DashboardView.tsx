import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowRight,
  Clock,
  Container,
  Cpu,
  HardDrive,
  Layers,
  Loader2,
  MemoryStick,
  Network,
  Package,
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
  VolumeSummary,
} from '../types';
import {
  errorMessage,
  formatBytes,
  formatUptime,
  friendlyConnError,
  stackRatioBadgeClass,
  transportLabel,
} from '../utils';
import BackdropLayer from './BackdropLayer';
import EmptyHostHero from './EmptyHostHero';
import InlineAlert from './InlineAlert';
import { Counter } from './fx/AnimatedText';
import BorderGlowCard from './fx/BorderGlowCard';
import DecryptedText from './fx/DecryptedText';
import LatticeLoader from './fx/LatticeLoader';
import Magnet from './fx/Magnet';
import StarBorderButton from './fx/StarBorderButton';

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

function usageBarTone(pct: number, warnAt = 75, dangerAt = 90): string {
  if (pct >= dangerAt) return 'bg-rose-500';
  if (pct >= warnAt) return 'bg-amber-500';
  return 'bg-gradient-to-r from-[#2563EB] to-[#38BDF8]';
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
  onNotify,
  onConfirm,
}: Props) {
  const [pruning, setPruning] = useState(false);
  const [hostMetrics, setHostMetrics] = useState<HostMetrics | null>(null);
  const [metricsError, setMetricsError] = useState('');
  const activeServerRef = useRef(serverId);

  useEffect(() => {
    activeServerRef.current = serverId;
    setPruning(false);
    setHostMetrics(null);
    setMetricsError('');
  }, [serverId]);

  // 远端 Linux SSH 主机实时指标轮询：依赖布尔连接态，避免顶部静默刷新替换 serverInfo 引用时重置轮询。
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

  const { data, hasLoaded, error: loadError, reload } = useServerData(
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
    () => [...images].sort((a, b) => b.size - a.size).slice(0, 8),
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
        <main className="dv-grid-bg font-ui-sans flex h-full w-full items-center justify-center p-6">
          <div className="flex items-center gap-2.5 text-xs text-slate-500">
            <LatticeLoader />
            <span>正在连接{isLocal ? '本机 Docker 引擎' : '远程 SSH 主机'}…</span>
          </div>
        </main>
      );
    }
    return (
      <main className="relative flex h-full w-full flex-col overflow-y-auto px-6 py-6">
        <BackdropLayer />
        <div className="my-auto flex w-full justify-center">
        <EmptyHostHero
          maxWidthClass="max-w-[780px]"
          badge={
            <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#2563EB]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#0EA5E9] dv-pulse" />
              <span className="dv-shiny-text">{isLocal ? '未连接本机引擎' : '未连接远程主机'}</span>
            </div>
          }
          title="DevDeck 开发者远程工作台"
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
  const abnormalStacks = stacks.filter((s) => s.abnormal > 0).length;
  const healthyStacks = stacks.filter((s) => s.total > 0 && s.running === s.total && s.abnormal === 0).length;
  const customNetworks = networks.filter((n) => n.name !== 'bridge' && n.name !== 'host' && n.name !== 'none').length;
  const [memValue, memUnit] = formatBytes(serverInfo.memTotal).split(' ');

  return (
    <main className="relative h-full w-full overflow-hidden">
      <BackdropLayer dotsOpacity={0.55} scanOpacity={0.55} gap={32} />

      <div className="relative z-10 h-full overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-[var(--dv-page-max)] space-y-4">
          {loadError && <InlineAlert message={`资源统计加载失败：${loadError}`} mono={false} />}

          {/* 蓝图顶部栏（8/4 比例布局） */}
          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12">
            <div className="dv-stagger h-full lg:col-span-8">
              <BorderGlowCard className="flex items-center px-6 py-4">
                <div className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2.5 2xl:flex-nowrap">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2.5">
                      <h1
                        title={serverInfo.name}
                        className="truncate text-[20px] font-extrabold leading-tight tracking-[-0.02em] text-slate-900"
                      >
                        {serverInfo.name}
                      </h1>
                      <span className="font-mono-code shrink-0 rounded-[4px] border border-[#2563EB]/25 bg-[#2563EB]/6 px-2 py-0.5 text-xs font-semibold text-[#2563EB]">
                        Docker <DecryptedText text={serverInfo.serverVersion} />
                      </span>
                      <span className="shrink-0 rounded-[4px] border border-[#D4E2F4] bg-[#F4F8FF] px-2 py-0.5 text-xs font-medium text-slate-600">
                        {transportLabel(serverInfo.transport)}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13px] text-slate-500">
                      <span className="truncate">{serverInfo.operatingSystem}</span>
                      <span className="font-mono-code shrink-0 text-xs text-slate-400">{serverInfo.architecture}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button type="button" onClick={() => onNavigate('logs')} className="dv-btn-secondary whitespace-nowrap">
                      <ScrollText className="h-3.5 w-3.5 text-[#2563EB]" />
                      聚合日志
                    </button>
                    <button type="button" onClick={() => void handlePruneAll()} disabled={pruning} className="dv-btn-secondary whitespace-nowrap">
                      {pruning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Recycle className="h-3.5 w-3.5 text-[#2563EB]" />}
                      一键清理
                    </button>
                    <Magnet>
                      <StarBorderButton type="button" onClick={onOpenCreateContainer} className="h-8 whitespace-nowrap">
                        <Plus className="h-3.5 w-3.5" />
                        <span>新建容器</span>
                      </StarBorderButton>
                    </Magnet>
                  </div>
                </div>
              </BorderGlowCard>
            </div>

            <div className="dv-stagger h-full lg:col-span-4" style={{ animationDelay: '60ms' }}>
              <BorderGlowCard className="grid grid-cols-2 divide-x divide-[#DCE5F2]">
                <div className="flex flex-col justify-center px-5 py-4">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500">
                    <Cpu className="h-4 w-4 shrink-0 text-[#2563EB]" />
                    <span className="truncate">CPU 核心</span>
                  </span>
                  <div className="mt-1.5 flex items-baseline gap-1.5 whitespace-nowrap">
                    <span className="font-mono-code text-[26px] font-extrabold leading-none tracking-[-0.02em] text-slate-900">
                      {serverInfo.ncpu}
                    </span>
                    <span className="text-[13px] font-medium text-slate-400">核</span>
                  </div>
                </div>
                <div className="flex flex-col justify-center px-5 py-4">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500">
                    <MemoryStick className="h-4 w-4 shrink-0 text-[#2563EB]" />
                    <span className="truncate">物理内存</span>
                  </span>
                  <div className="mt-1.5 flex items-baseline gap-1 whitespace-nowrap">
                    <span className="font-mono-code text-[26px] font-extrabold leading-none tracking-[-0.02em] text-slate-900">
                      {memValue}
                    </span>
                    {memUnit && (
                      <span className="font-mono-code text-[13px] font-medium text-slate-400">{memUnit}</span>
                    )}
                  </div>
                </div>
              </BorderGlowCard>
            </div>
          </div>

          {/* 远端 Linux 宿主机实时资源监控条（仅远程 SSH 主机显示） */}
          {!isLocal && (hostMetrics || metricsError) && (
            <div className="dv-stagger" style={{ animationDelay: '90ms' }}>
              <BorderGlowCard corners={false} className="overflow-hidden">
                <div className="flex items-center justify-between border-b border-[#DCE5F2] bg-[#F7FAFE] px-5 py-2">
                  <div className="flex items-center gap-2">
                    <Activity className="h-3.5 w-3.5 text-[#2563EB]" />
                    <span className="text-xs font-bold text-slate-800">宿主机实时监控</span>
                    {hostMetrics && metricsError ? (
                      <span
                        title={metricsError}
                        className="inline-flex items-center gap-1 rounded-[4px] border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700"
                      >
                        采集异常
                      </span>
                    ) : hostMetrics ? (
                      <span className="inline-flex items-center gap-1 rounded-[4px] border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 dv-pulse" />
                        5s 实时
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-3 text-[11px] text-slate-500">
                    {hostMetrics && (
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3 text-slate-400" />
                        已运行 {formatUptime(hostMetrics.uptimeSec)}
                      </span>
                    )}
                    {metricsError && !hostMetrics && (
                      <span className="text-amber-600">{metricsError}</span>
                    )}
                  </div>
                </div>

                {hostMetrics && (
                  <div className="grid grid-cols-1 divide-y divide-[#DCE5F2] lg:grid-cols-3 lg:divide-x lg:divide-y-0">
                    {/* CPU 与 Load */}
                    <div className="px-5 py-3.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-600">CPU 使用率</span>
                        <span className="font-mono-code text-lg font-extrabold tracking-tight text-slate-900">
                          {hostMetrics.cpuSampled ? `${hostMetrics.cpuPercent.toFixed(1)}%` : '采样中…'}
                        </span>
                      </div>
                      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-[2px] bg-[#E8EEF7]">
                        <div
                          className={`h-full transition-all duration-300 ${
                            hostMetrics.cpuSampled ? usageBarTone(hostMetrics.cpuPercent) : 'bg-blue-300'
                          }`}
                          style={{
                            width: `${hostMetrics.cpuSampled ? Math.max(2, Math.min(100, hostMetrics.cpuPercent)) : 18}%`,
                          }}
                        />
                      </div>
                      <div className="font-mono-code mt-2 flex items-center justify-between text-[11px] text-slate-500">
                        <span>系统负载 (1/5/15m)</span>
                        <span className="font-semibold text-slate-700">
                          {hostMetrics.load1.toFixed(2)} · {hostMetrics.load5.toFixed(2)} · {hostMetrics.load15.toFixed(2)}
                        </span>
                      </div>
                    </div>

                    {/* 内存与 Swap */}
                    <div className="px-5 py-3.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-600">内存占用</span>
                        <span className="font-mono-code text-lg font-extrabold tracking-tight text-slate-900">
                          {hostMetrics.memPercent.toFixed(1)}%
                        </span>
                      </div>
                      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-[2px] bg-[#E8EEF7]">
                        <div
                          className={`h-full transition-all duration-300 ${usageBarTone(hostMetrics.memPercent, 80, 92)}`}
                          style={{ width: `${Math.max(2, Math.min(100, hostMetrics.memPercent))}%` }}
                        />
                      </div>
                      <div className="font-mono-code mt-2 flex flex-wrap items-center justify-between gap-x-2 text-[11px] text-slate-500">
                        <span>
                          已用 {formatBytes(hostMetrics.memUsedBytes)} / {formatBytes(hostMetrics.memTotalBytes)}
                        </span>
                        {hostMetrics.swapTotalBytes > 0 ? (
                          <span>
                            Swap {formatBytes(hostMetrics.swapUsedBytes)} / {formatBytes(hostMetrics.swapTotalBytes)}
                          </span>
                        ) : (
                          <span>可用 {formatBytes(hostMetrics.memAvailBytes)}</span>
                        )}
                      </div>
                    </div>

                    {/* 磁盘挂载点 */}
                    <div className="px-5 py-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-600">磁盘空间</span>
                        <span className="font-mono-code text-[11px] text-slate-400">
                          {hostMetrics.disks.length} 个挂载点
                        </span>
                      </div>
                      {hostMetrics.disks.length === 0 ? (
                        <div className="mt-2 text-xs text-slate-400">未检测到物理磁盘分区</div>
                      ) : (
                        <div className="mt-2 max-h-[82px] space-y-1.5 overflow-y-auto pr-1">
                          {hostMetrics.disks.map((d) => (
                            <div key={d.mount} className="space-y-0.5">
                              <div className="font-mono-code flex items-center justify-between gap-2 text-[11px]">
                                <span title={`${d.mount} (${d.filesystem})`} className="truncate font-semibold text-slate-700">
                                  {d.mount}
                                </span>
                                <span className="shrink-0 text-slate-500">
                                  {formatBytes(d.usedBytes)} / {formatBytes(d.totalBytes)} ·{' '}
                                  <span
                                    className={
                                      d.usedPercent >= 90
                                        ? 'font-bold text-rose-600'
                                        : d.usedPercent >= 80
                                          ? 'font-semibold text-amber-600'
                                          : 'font-semibold text-slate-700'
                                    }
                                  >
                                    {d.usedPercent.toFixed(0)}%
                                  </span>
                                </span>
                              </div>
                              <div className="h-1 w-full overflow-hidden rounded-[2px] bg-[#E8EEF7]">
                                <div
                                  className={`h-full transition-all duration-300 ${usageBarTone(d.usedPercent, 80, 90)}`}
                                  style={{ width: `${Math.max(2, Math.min(100, d.usedPercent))}%` }}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </BorderGlowCard>
            </div>
          )}

          {/* 5 列核心指标卡片 */}
          <div className="grid grid-cols-1 items-stretch gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {[
              {
                key: 'containers' as const,
                label: '容器',
                value: serverInfo.containers,
                sub:
                  abnormalCount > 0 ? (
                    <>
                      <span>{healthyCount} 健康 · </span>
                      <button
                        type="button"
                        onClick={() => onNavigate('containers', { containerFilter: 'abnormal' })}
                        className="pointer-events-auto font-semibold text-rose-600 hover:underline"
                      >
                        {abnormalCount} 异常
                      </button>
                    </>
                  ) : (
                    `${healthyCount} 运行正常`
                  ),
                icon: Container,
                tone: 'muted' as const,
              },
              {
                key: 'stacks' as const,
                label: '编排',
                value: stacks.length,
                sub:
                  abnormalStacks > 0
                    ? `${abnormalStacks} 个异常`
                    : stacks.length > 0
                      ? `${healthyStacks} 个正常`
                      : '暂无项目',
                icon: Layers,
                tone: abnormalStacks > 0 ? ('danger' as const) : ('muted' as const),
              },
              {
                key: 'images' as const,
                label: '镜像',
                value: images.length,
                sub: `${formatBytes(totalImageSize)}${danglingImages > 0 ? ` · ${danglingImages} 悬空` : ''}`,
                icon: Package,
                tone: danglingImages > 0 ? ('warn' as const) : ('muted' as const),
              },
              {
                key: 'volumes' as const,
                label: '数据卷',
                value: volumes.length,
                sub:
                  unusedVolumes > 0 ? (
                    <button
                      type="button"
                      onClick={() => onNavigate('volumes', { volumeFilter: 'unused' })}
                      className="pointer-events-auto font-medium text-amber-600 hover:underline"
                    >
                      {unusedVolumes} 个未用
                    </button>
                  ) : (
                    '全部挂载中'
                  ),
                icon: HardDrive,
                tone: 'muted' as const,
              },
              {
                key: 'networks' as const,
                label: '网络',
                value: networks.length,
                sub: customNetworks > 0 ? `${customNetworks} 个自定义` : '仅内置网络',
                icon: Network,
                tone: 'muted' as const,
              },
            ].map((tile, idx) => {
              const Icon = tile.icon;
              const toneClass =
                tile.tone === 'danger'
                  ? 'font-semibold text-rose-600'
                  : tile.tone === 'warn'
                    ? 'font-medium text-amber-600'
                    : 'text-slate-500';
              return (
                <div key={tile.key} className="dv-stagger h-full" style={{ animationDelay: `${(idx + 2) * 45}ms` }}>
                  <BorderGlowCard
                    ariaLabel={`查看${tile.label}`}
                    onClick={() => onNavigate(tile.key)}
                    className="flex min-h-[116px] flex-col justify-between px-5 py-4 text-left"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-slate-600">{tile.label}</span>
                      <Icon className="h-4 w-4 text-slate-400 transition-colors group-hover:text-[#2563EB]" />
                    </div>
                    <div className="font-mono-code mt-2 text-[30px] font-extrabold leading-none tracking-[-0.03em] text-slate-900">
                      {!hasLoaded && tile.key !== 'containers' ? '—' : <Counter value={tile.value} />}
                    </div>
                    <div className="mt-3 flex items-center justify-between gap-2 text-xs">
                      <span className={`min-w-0 leading-5 ${toneClass}`}>{tile.sub}</span>
                      <ArrowRight className="h-4 w-4 shrink-0 text-slate-400 transition group-hover:translate-x-0.5 group-hover:text-[#2563EB]" />
                    </div>
                  </BorderGlowCard>
                </div>
              );
            })}
          </div>

          {/* 下半部分双栏区域 */}
          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2">
            <BorderGlowCard corners={false} className="flex flex-col">
              <div className="flex items-center justify-between border-b border-[#DCE5F2] bg-[#F7FAFE] px-5 py-3">
                <div className="flex items-center gap-2">
                  <h3 className="text-[13px] font-bold text-slate-900">Compose 编排项目</h3>
                  <span className="font-mono-code rounded-[4px] bg-[#E8F0FC] px-2 py-0.5 text-xs font-semibold leading-none text-[#2563EB]">
                    {stacks.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('stacks')}
                  className="text-[13px] font-semibold text-[#2563EB] hover:underline"
                >
                  管理 →
                </button>
              </div>
              {stacks.length === 0 ? (
                <div className="flex flex-1 items-center justify-center px-5 py-12 text-[13px] text-slate-500">
                  当前主机暂无 Compose 项目
                </div>
              ) : (
                <div className="flex-1 divide-y divide-[#EEF3F9]">
                  {stacks.slice(0, 8).map((st) => {
                    const ratioClass = stackRatioBadgeClass(st);
                    return (
                      <button
                        key={st.name}
                        type="button"
                        onClick={() => onNavigate('stacks', { focusStack: st.name })}
                        className="group/row flex min-h-[56px] w-full items-center justify-between gap-4 px-5 py-2.5 text-left transition hover:bg-[#F4F8FF]"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-semibold leading-snug text-slate-900 transition-colors group-hover/row:text-[#2563EB]">
                            {st.name}
                          </div>
                          <div className="font-mono-code mt-0.5 truncate text-xs leading-tight text-slate-500">
                            {st.workingDir || '-'}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2 font-mono-code">
                          <span className={`inline-flex h-5 items-center rounded-[4px] px-2 text-xs font-semibold ${ratioClass}`}>
                            {st.running}/{st.total}
                          </span>
                          {st.abnormal > 0 && (
                            <span className="inline-flex h-5 items-center rounded-[4px] bg-rose-50 px-2 text-xs font-semibold text-rose-600">
                              {st.abnormal} 异常
                            </span>
                          )}
                          <ArrowRight className="h-3.5 w-3.5 text-slate-300 transition group-hover/row:translate-x-0.5 group-hover/row:text-[#2563EB]" />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </BorderGlowCard>

            <BorderGlowCard corners={false} className="flex flex-col">
              <div className="flex items-center justify-between border-b border-[#DCE5F2] bg-[#F7FAFE] px-5 py-3">
                <div className="flex items-center gap-2">
                  <h3 className="text-[13px] font-bold text-slate-900">镜像空间分布</h3>
                  <span className="font-mono-code rounded-[4px] bg-[#E8F0FC] px-2 py-0.5 text-xs font-semibold leading-none text-[#2563EB]">
                    共 {formatBytes(totalImageSize)}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('images')}
                  className="text-[13px] font-semibold text-[#2563EB] hover:underline"
                >
                  管理 →
                </button>
              </div>
              {topImages.length === 0 ? (
                <div className="flex flex-1 items-center justify-center px-5 py-12 text-[13px] text-slate-400">
                  暂无镜像
                </div>
              ) : (
                <div className="flex-1 divide-y divide-[#EEF3F9]">
                  {topImages.map((im) => {
                    const pct = maxImageSize > 0 ? (im.size / maxImageSize) * 100 : 0;
                    const label = im.repoTags?.[0] || im.shortId;
                    return (
                      <button
                        key={im.id}
                        type="button"
                        onClick={() => onNavigate('images', { imageQuery: label })}
                        className="group/row flex min-h-[56px] w-full flex-col justify-center px-5 py-2.5 text-left transition hover:bg-[#F4F8FF]"
                      >
                        <div className="flex w-full items-center justify-between gap-3">
                          <span className="font-mono-code truncate text-[13px] leading-snug text-slate-900 transition-colors group-hover/row:text-[#2563EB]">
                            {label}
                          </span>
                          <span className="flex shrink-0 items-center gap-2 font-mono-code text-xs font-semibold text-slate-500">
                            {formatBytes(im.size)}
                            <ArrowRight className="h-3.5 w-3.5 text-slate-300 transition group-hover/row:translate-x-0.5 group-hover/row:text-[#2563EB]" />
                          </span>
                        </div>
                        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-[2px] bg-[#E8EEF7]">
                          <div
                            className={`h-full transition-all ${
                              im.dangling
                                ? 'bg-amber-400'
                                : 'bg-gradient-to-r from-[#2563EB] via-[#3B82F6] to-[#38BDF8]'
                            }`}
                            style={{ width: `${Math.max(4, pct)}%` }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </BorderGlowCard>
          </div>
        </div>
      </div>
    </main>
  );
}
