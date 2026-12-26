import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  ArrowRight,
  Copy,
  ExternalLink,
  FolderSearch,
  HardDrive,
  Loader2,
  Network,
  Plus,
  X,
} from 'lucide-react';
import { api } from '../api';
import {
  extractContainerForwardTargets,
  findActiveTunnel,
  isLikelyHttpPort,
} from '../portForward';
import type {
  ContainerDetail,
  ContainerStats,
  NotifyFn,
  TunnelCreateInput,
  TunnelView,
} from '../types';
import { copyWithNotify, errorMessage, formatBytes, formatDateTime } from '../utils';
import EnvSection from './EnvSection';
import InlineAlert from './InlineAlert';
import { Counter } from './fx/AnimatedText';
import LatticeLoader from './fx/LatticeLoader';

interface Props {
  serverId: string;
  isLocal?: boolean;
  detail: ContainerDetail | null;
  error?: string;
  tunnels?: TunnelView[];
  onCreateTunnel?: (serverId: string, input: TunnelCreateInput) => Promise<TunnelView>;
  onStopTunnel?: (tunnelId: string) => Promise<void>;
  onRetry?: () => void;
  onOpenPath?: (path: string) => void;
  onOpenDatabase?: (containerId: string) => void;
  onNotify: NotifyFn;
}

const MAX_HISTORY = 24;

function Sparkline({ data, stroke }: { data: number[]; stroke: string }) {
  const width = 120;
  const height = 26;
  if (data.length < 2) {
    return (
      <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} className="h-6 w-full max-w-[100px] opacity-35">
        <line x1="0" y1={height - 2} x2={width} y2={height - 2} stroke={stroke} strokeWidth="1.5" strokeDasharray="3 3" />
      </svg>
    );
  }
  const max = Math.max(10, ...data);
  const pts = data
    .map((v, i) => {
      const x = (i / (MAX_HISTORY - 1)) * width;
      const y = height - 2 - (Math.min(v, max) / max) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const lastX = ((data.length - 1) / (MAX_HISTORY - 1)) * width;
  const area = `0,${height} ${pts} ${lastX.toFixed(1)},${height}`;

  return (
    <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} className="h-6 w-full max-w-[100px]" preserveAspectRatio="none">
      <polygon points={area} fill={stroke} fillOpacity="0.12" />
      <polyline points={pts} fill="none" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function OverviewPanel({
  serverId,
  isLocal,
  detail,
  error,
  tunnels = [],
  onCreateTunnel,
  onStopTunnel,
  onRetry,
  onOpenPath,
  onNotify,
}: Props) {
  const [stats, setStats] = useState<ContainerStats | null>(null);
  const [cpuHistory, setCpuHistory] = useState<number[]>([]);
  const [memHistory, setMemHistory] = useState<number[]>([]);
  const [tunnelBusyKey, setTunnelBusyKey] = useState<string | null>(null);
  const [customForwardOpen, setCustomForwardOpen] = useState(false);
  const [customHost, setCustomHost] = useState('');
  const [customRemotePort, setCustomRemotePort] = useState('');
  const [customLocalPort, setCustomLocalPort] = useState('');

  const firstNetworkIp = detail?.networks.find((n) => Boolean(n.ip))?.ip ?? '';
  const forwardTargets = useMemo(
    () => (detail ? extractContainerForwardTargets(detail.ports, firstNetworkIp) : []),
    [detail, firstNetworkIp],
  );
  const nonForwardPorts = useMemo(() => {
    if (!detail) return [];
    return detail.ports.filter((raw) => {
      const t = raw.trim();
      if (/^(?:.+:)?\d+->\d+\/tcp$/i.test(t)) return false;
      if (firstNetworkIp && /^\d+\/tcp$/i.test(t)) return false;
      return true;
    });
  }, [detail, firstNetworkIp]);

  useEffect(() => {
    setCustomForwardOpen(false);
    setCustomHost('');
    setCustomRemotePort('');
    setCustomLocalPort('');
    setTunnelBusyKey(null);
  }, [serverId, detail?.id]);

  useEffect(() => {
    setStats(null);
    setCpuHistory([]);
    setMemHistory([]);
    if (!detail || !detail.running) {
      return;
    }
    let cancelled = false;
    let inFlight = false;
    const load = async () => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      try {
        const s = await api.getStats(serverId, detail.id);
        if (cancelled) return;
        setStats(s);
        setCpuHistory((h) => [...h.slice(-(MAX_HISTORY - 1)), s.cpuPercent]);
        setMemHistory((h) => [...h.slice(-(MAX_HISTORY - 1)), s.memoryPercent]);
      } catch {
        // 忽略临时统计接口错误。
      } finally {
        inFlight = false;
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [serverId, detail?.id, detail?.running]);

  if (!detail) {
    if (error) {
      return (
        <div className="dv-grid-bg flex h-full items-center justify-center p-6">
          <div className="w-full max-w-md space-y-3 text-center">
            <InlineAlert message={error} />
            {onRetry && (
              <button type="button" onClick={onRetry} className="dv-btn-secondary">
                重试加载详情
              </button>
            )}
          </div>
        </div>
      );
    }
    return (
      <div className="dv-grid-bg flex h-full items-center justify-center gap-2.5 text-xs text-fg-3">
        <LatticeLoader />
        <span>正在加载容器详情…</span>
      </div>
    );
  }

  const copyId = async () => {
    await copyWithNotify(detail.id, '已复制完整容器 ID', onNotify);
  };

  return (
    <div className="h-full overflow-y-auto bg-surface">
      {detail.oomKilled && (
        <div className="flex items-center gap-2.5 border-b border-danger-border bg-danger-soft px-5 py-2.5 text-xs text-danger-fg">
          <AlertCircle className="h-4 w-4 shrink-0 text-danger-fg" />
          <span>
            该容器曾触发 <strong>内存溢出强杀（OOM）</strong>，建议优先排查内存上限与泄漏。
          </span>
        </div>
      )}

      {/* 响应式指标条（1280px 视口下 976px 面板内保持 2x2 规整排布） */}
      <div className="grid grid-cols-1 divide-y divide-line border-b border-line md:grid-cols-2 md:divide-y-0 2xl:grid-cols-4 2xl:divide-x">
        <div className="min-w-0 px-5 py-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg-3">
              CPU 使用率
            </span>
            <Sparkline data={cpuHistory} stroke="var(--accent)" />
          </div>
          <div className="tabular-nums mt-1.5 text-2xl font-semibold text-fg">
            {stats ? <Counter value={stats.cpuPercent} decimals={1} suffix="%" /> : detail.running ? '—' : '已停止'}
          </div>
        </div>

        <div className="min-w-0 px-5 py-4 md:border-l md:border-line 2xl:border-l-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg-3">
              内存占用
            </span>
            <Sparkline data={memHistory} stroke={(stats?.memoryPercent ?? 0) > 85 ? 'var(--danger)' : 'var(--accent)'} />
          </div>
          <div
            className={`tabular-nums mt-1.5 text-2xl font-semibold ${
              (stats?.memoryPercent ?? 0) > 85 ? 'text-danger-fg' : 'text-fg'
            }`}
          >
            {stats ? <Counter value={stats.memoryPercent} decimals={1} suffix="%" /> : detail.running ? '—' : '已停止'}
          </div>
          <div className="font-mono-code mt-0.5 truncate text-xs text-fg-3">
            {stats ? `${formatBytes(stats.memoryUsage)} / ${formatBytes(stats.memoryLimit)}` : '-'}
          </div>
        </div>

        <div className="min-w-0 px-5 py-4 md:border-t md:border-line 2xl:border-t-0">
          <div className="text-xs font-semibold text-fg-3">
            网络累计流量
          </div>
          <div className="font-mono-code mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-fg-2">
            <span>
              <span className="text-accent-fg">↓</span>{' '}
              <strong>{stats ? formatBytes(stats.netRxBytes) : '-'}</strong>
            </span>
            <span>
              <span className="text-fg-3">↑</span>{' '}
              <strong>{stats ? formatBytes(stats.netTxBytes) : '-'}</strong>
            </span>
          </div>
        </div>

        <div className="min-w-0 px-5 py-4 md:border-l md:border-t md:border-line 2xl:border-l-0 2xl:border-t-0">
          <div className="text-xs font-semibold text-fg-3">
            进程 / 退出 / 重启
          </div>
          <div className="tabular-nums mt-1.5 flex items-baseline gap-2 text-sm">
            <span className="text-2xl font-semibold text-fg">
              {stats ? <Counter value={stats.pids} /> : '-'}
            </span>
            <span className="text-xs text-fg-3">进程</span>
          </div>
          <div className="mt-0.5 text-xs text-fg-3">
            退出码 <strong className={detail.exitCode !== 0 ? 'text-danger-fg' : 'text-fg-2'}>{detail.exitCode}</strong>
            {' · '}
            重启 <strong className={detail.restartCount > 0 ? 'text-warning-fg' : 'text-fg-2'}>{detail.restartCount}</strong> 次
          </div>
        </div>
      </div>

      <div className="divide-y divide-line">
        <section className="px-5 py-4">
          <h3 className="mb-3 text-xs font-semibold text-fg">
            运行参数与元数据
          </h3>
          <div className="grid grid-cols-1 gap-x-8 gap-y-2.5 text-xs md:grid-cols-2">
            {[
              { label: '容器 ID', value: detail.id, mono: true, copyable: true },
              { label: '镜像', value: detail.image, mono: true },
              { label: '重启策略', value: detail.restartPolicy || 'no', mono: true },
              { label: '工作目录', value: detail.workingDir || '/', mono: true },
              { label: '启动时间', value: formatDateTime(detail.startedAt), tabular: true },
              { label: '结束时间', value: formatDateTime(detail.finishedAt), tabular: true },
            ].map((row) => (
              <div key={row.label} className="grid grid-cols-[88px_1fr] items-start gap-2">
                <span className="text-fg-3">{row.label}</span>
                <div className={`flex min-w-0 items-center gap-1.5 text-fg ${row.mono ? 'font-mono-code' : row.tabular ? 'tabular-nums' : ''}`}>
                  <span className="break-all">{row.value}</span>
                  {row.copyable && (
                    <button
                      type="button"
                      title="复制完整容器 ID"
                      aria-label="复制容器 ID"
                      onClick={() => void copyId()}
                      className="-m-1 shrink-0 rounded-sm p-1 text-accent-fg hover:bg-accent-soft hover:text-accent-fg"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
            <div className="grid grid-cols-[88px_1fr] items-start gap-2 md:col-span-2">
              <span className="text-fg-3">启动命令</span>
              <code className="font-mono-code break-all rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-xs text-fg">
                {detail.cmd?.join(' ') || '-'}
              </code>
            </div>
          </div>
        </section>

        <section className="grid grid-cols-1 divide-y divide-line lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <div className="px-5 py-4">
            <div className="mb-2.5 flex min-h-6 items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-fg">
                端口映射 ({detail.ports.length})
              </h3>
              <div className="flex items-center gap-1.5">
                {!isLocal && onCreateTunnel && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!customForwardOpen && !customHost) {
                        setCustomHost(firstNetworkIp || '127.0.0.1');
                      }
                      setCustomForwardOpen((v) => !v);
                    }}
                    className="dv-btn-tint-xs"
                  >
                    {customForwardOpen ? <X className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                    {customForwardOpen ? '收起' : '自定义转发'}
                  </button>
                )}
              </div>
            </div>

            {!isLocal && onCreateTunnel && customForwardOpen && (
              <form
                onSubmit={async (e: FormEvent) => {
                  e.preventDefault();
                  if (tunnelBusyKey) return;
                  const rPort = Number(customRemotePort.trim());
                  if (!Number.isInteger(rPort) || rPort < 1 || rPort > 65535) {
                    onNotify(false, '请输入有效的远端端口（1-65535）');
                    return;
                  }
                  let lPort = 0;
                  if (customLocalPort.trim()) {
                    lPort = Number(customLocalPort.trim());
                    if (!Number.isInteger(lPort) || lPort < 1 || lPort > 65535) {
                      onNotify(false, '本机端口须为 1-65535');
                      return;
                    }
                  }
                  const targetHost = customHost.trim() || firstNetworkIp || '127.0.0.1';
                  setTunnelBusyKey('custom');
                  try {
                    const created = await onCreateTunnel(serverId, {
                      remoteHost: targetHost,
                      remotePort: rPort,
                      localPort: lPort > 0 ? lPort : undefined,
                      label: `${detail.name}:${rPort}`,
                    });
                    setCustomRemotePort('');
                    setCustomLocalPort('');
                    setCustomForwardOpen(false);
                    onNotify(true, `已映射至本机 ${created.localAddr}`);
                  } catch (err) {
                    onNotify(false, errorMessage(err, '创建端口转发失败'));
                  } finally {
                    setTunnelBusyKey(null);
                  }
                }}
                className="mb-2.5 flex flex-wrap items-center gap-1.5 rounded-md border border-line bg-surface-2 p-2 text-xs"
              >
                <input
                  type="text"
                  value={customHost}
                  onChange={(e) => setCustomHost(e.target.value)}
                  placeholder={firstNetworkIp || '127.0.0.1'}
                  aria-label="转发目标地址"
                  className="dv-input font-mono-code h-7 w-32 bg-surface px-2 text-xs"
                />
                <input
                  type="number"
                  min={1}
                  max={65535}
                  required
                  autoFocus
                  value={customRemotePort}
                  onChange={(e) => setCustomRemotePort(e.target.value)}
                  placeholder="远端端口"
                  aria-label="远端端口"
                  className="dv-input font-mono-code h-7 w-24 bg-surface px-2 text-xs"
                />
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={customLocalPort}
                  onChange={(e) => setCustomLocalPort(e.target.value)}
                  placeholder="本机(同上)"
                  aria-label="本机端口（可选）"
                  className="dv-input font-mono-code h-7 w-24 bg-surface px-2 text-xs"
                />
                <button
                  type="submit"
                  disabled={tunnelBusyKey !== null || !customRemotePort.trim()}
                  className="dv-btn-primary h-7 px-2.5"
                >
                  {tunnelBusyKey === 'custom' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : '映射'}
                </button>
              </form>
            )}

            {detail.ports.length === 0 ? (
              <p className="text-xs text-fg-3">
                无公开端口映射
                {!isLocal && firstNetworkIp
                  ? `（可点右上角「自定义转发」经 ${firstNetworkIp} 直连容器内网端口）`
                  : ''}
              </p>
            ) : isLocal || !onCreateTunnel ? (
              <div className="flex flex-wrap gap-2">
                {detail.ports.map((p) => {
                  const [hostSide, containerSide] = p.split('->');
                  return (
                    <div
                      key={p}
                      className="font-mono-code inline-flex items-center gap-1.5 rounded-md border border-accent-border bg-accent-soft px-2 py-1 text-xs"
                    >
                      <span className="font-semibold text-accent-fg">{hostSide}</span>
                      {containerSide && (
                        <>
                          <ArrowRight className="h-3 w-3 text-fg-3" />
                          <span className="text-fg-2">{containerSide}</span>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-1.5">
                {forwardTargets.map((target) => {
                  const active = findActiveTunnel(
                    tunnels,
                    serverId,
                    target.remoteHost,
                    target.remotePort,
                  );
                  const busy = tunnelBusyKey === target.key;
                  const isHttp = isLikelyHttpPort(target.remotePort);
                  return (
                    <div
                      key={target.key}
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                        active
                          ? 'border-success-border bg-success-soft'
                          : 'border-line bg-surface-2'
                      }`}
                    >
                      <div className="font-mono-code flex min-w-0 items-center gap-1.5 text-xs">
                        <span className="font-semibold text-fg">{target.displayHost}</span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-fg-3" />
                        <span className="text-accent-fg">{target.displayContainer}</span>
                      </div>

                      {active ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              void copyWithNotify(
                                active.localAddr,
                                `已复制本机映射地址：${active.localAddr}`,
                                onNotify,
                              )
                            }
                            title="点击复制本机连接地址"
                            className="font-mono-code inline-flex h-6 items-center gap-1 rounded-sm border border-success-border bg-surface px-2 text-xs font-semibold text-success-fg hover:bg-success-soft"
                          >
                            <span className="h-1.5 w-1.5 rounded-full bg-success" />
                            {active.localAddr}
                            <Copy className="h-3 w-3 text-success-fg" />
                          </button>
                          {isHttp && (
                            <a
                              href={`http://${active.localAddr}`}
                              target="_blank"
                              rel="noreferrer"
                              title={`浏览器打开 http://${active.localAddr}`}
                              aria-label={`在浏览器打开 http://${active.localAddr}`}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-sm border border-success-border bg-surface text-success-fg hover:bg-success-soft"
                            >
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                          {onStopTunnel && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={async () => {
                                setTunnelBusyKey(target.key);
                                try {
                                  await onStopTunnel(active.id);
                                  onNotify(true, `已断开 ${active.localAddr}`);
                                } catch (err) {
                                  onNotify(false, errorMessage(err, '断开转发失败'));
                                } finally {
                                  setTunnelBusyKey(null);
                                }
                              }}
                              title="断开本地转发"
                              className="inline-flex h-6 items-center rounded-sm px-1.5 text-xs font-medium text-danger-fg hover:bg-danger-soft disabled:opacity-50"
                            >
                              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : '断开'}
                            </button>
                          )}
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={tunnelBusyKey !== null}
                          onClick={async () => {
                            setTunnelBusyKey(target.key);
                            try {
                              const created = await onCreateTunnel(serverId, {
                                remoteHost: target.remoteHost,
                                remotePort: target.remotePort,
                                label: `${detail.name}:${target.remotePort}`,
                              });
                              onNotify(true, `已映射至本机 ${created.localAddr}`);
                            } catch (err) {
                              onNotify(false, errorMessage(err, '创建端口转发失败'));
                            } finally {
                              setTunnelBusyKey(null);
                            }
                          }}
                          title={`通过 SSH 将 ${target.remoteHost}:${target.remotePort} 转发到本机 127.0.0.1`}
                          className="inline-flex h-6 items-center gap-1 rounded-sm border border-accent-border bg-surface px-2 text-xs font-semibold text-accent-fg transition hover:border-accent hover:bg-accent-soft disabled:opacity-50"
                        >
                          {busy ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <ArrowLeftRight className="h-3 w-3" />
                          )}
                          转发到本机
                        </button>
                      )}
                    </div>
                  );
                })}

                {nonForwardPorts.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {nonForwardPorts.map((p) => (
                      <span
                        key={p}
                        className="font-mono-code inline-flex items-center rounded-sm border border-line bg-surface-2 px-2 py-0.5 text-xs text-fg-3"
                      >
                        {p}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="px-5 py-4">
            <div className="mb-2.5 flex min-h-6 items-center justify-between gap-2">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                <Network className="h-3.5 w-3.5 text-fg-3" />
                网络 ({detail.networks.length})
              </h3>
            </div>
            {detail.networks.length === 0 ? (
              <p className="text-xs text-fg-3">无网络连接</p>
            ) : (
              <div className="divide-y divide-line rounded-md border border-line">
                {detail.networks.map((n) => (
                  <div key={n.name} className="flex items-center justify-between px-3 py-1.5 text-xs">
                    <span className="font-medium text-fg">{n.name}</span>
                    <span className="font-mono-code text-accent-fg">{n.ip || '-'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className="px-5 py-4">
          <h3 className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-fg">
            <HardDrive className="h-3.5 w-3.5 text-fg-3" />
            挂载卷 ({detail.mounts.length})
          </h3>
          {detail.mounts.length === 0 ? (
            <p className="text-xs text-fg-3">无挂载卷</p>
          ) : (
            <div className="overflow-x-auto rounded-md border border-line">
              <table className="w-full text-left text-xs">
                <thead className="bg-surface-2 text-xs text-fg-3">
                  <tr>
                    <th className="px-3 py-2 font-semibold">类型</th>
                    <th className="px-3 py-2 font-semibold">宿主机路径 / 卷名</th>
                    <th className="px-3 py-2 font-semibold">容器路径</th>
                    <th className="px-3 py-2 font-semibold">模式</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {detail.mounts.map((m) => (
                    <tr key={`${m.type}:${m.source}:${m.destination}`} className="hover:bg-surface-2">
                      <td className="px-3 py-2 text-fg-3 whitespace-nowrap">{m.type}</td>
                      <td className="font-mono-code break-all px-3 py-2 text-fg">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all">{m.source}</span>
                          {!isLocal && onOpenPath && m.source.startsWith('/') && (
                            <button
                              type="button"
                              onClick={() => onOpenPath(m.source)}
                              title={`在文件管理中打开 ${m.source}`}
                              className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-accent-border bg-accent-soft px-1.5 font-ui-sans text-xs font-medium text-accent-fg transition hover:bg-accent-soft"
                            >
                              <FolderSearch className="h-3 w-3" />
                              浏览
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="font-mono-code break-all px-3 py-2 text-accent-fg">{m.destination}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span
                          title={m.rw ? '读写挂载' : '只读挂载'}
                          className={`rounded-sm px-1.5 py-0.5 text-xs font-semibold ${
                            m.rw ? 'bg-accent-soft text-accent-fg' : 'bg-sunken text-fg-2'
                          }`}
                        >
                          {m.rw ? '读写' : '只读'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <EnvSection containerId={detail.id} env={detail.env} onNotify={onNotify} />
      </div>
    </div>
  );
}
