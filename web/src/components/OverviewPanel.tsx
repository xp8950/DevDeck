import { useEffect, useState } from 'react';
import { AlertCircle, ArrowRight, Copy, FolderSearch, HardDrive, Network } from 'lucide-react';
import { api } from '../api';
import type { ContainerDetail, ContainerStats, NotifyFn } from '../types';
import { copyWithNotify, formatBytes, formatDateTime } from '../utils';
import EnvSection from './EnvSection';
import InlineAlert from './InlineAlert';
import { Counter } from './fx/AnimatedText';
import LatticeLoader from './fx/LatticeLoader';

interface Props {
  serverId: string;
  isLocal?: boolean;
  detail: ContainerDetail | null;
  error?: string;
  onRetry?: () => void;
  onOpenPath?: (path: string) => void;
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

export default function OverviewPanel({ serverId, isLocal, detail, error, onRetry, onOpenPath, onNotify }: Props) {
  const [stats, setStats] = useState<ContainerStats | null>(null);
  const [cpuHistory, setCpuHistory] = useState<number[]>([]);
  const [memHistory, setMemHistory] = useState<number[]>([]);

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
      <div className="dv-grid-bg flex h-full items-center justify-center gap-2.5 text-xs text-slate-400">
        <LatticeLoader />
        <span>正在加载容器详情…</span>
      </div>
    );
  }

  const copyId = async () => {
    await copyWithNotify(detail.id, '已复制完整容器 ID', onNotify);
  };

  return (
    <div className="h-full overflow-y-auto bg-white">
      {detail.oomKilled && (
        <div className="flex items-center gap-2.5 border-b border-rose-200 bg-rose-50 px-5 py-2.5 text-xs text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
          <span>
            该容器曾触发 <strong>内存溢出强杀（OOM）</strong>，建议优先排查内存上限与泄漏。
          </span>
        </div>
      )}

      {/* 响应式指标条（1280px 视口下 976px 面板内保持 2x2 规整排布） */}
      <div className="grid grid-cols-1 divide-y divide-[#DCE5F2] border-b border-[#DCE5F2] md:grid-cols-2 md:divide-y-0 2xl:grid-cols-4 2xl:divide-x">
        <div className="min-w-0 px-5 py-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-500">
              CPU 使用率
            </span>
            <Sparkline data={cpuHistory} stroke="#1D4ED8" />
          </div>
          <div className="tabular-nums mt-1.5 text-2xl font-bold text-slate-900">
            {stats ? <Counter value={stats.cpuPercent} decimals={1} suffix="%" /> : detail.running ? '—' : '已停止'}
          </div>
        </div>

        <div className="min-w-0 px-5 py-4 md:border-l md:border-[#DCE5F2] 2xl:border-l-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-500">
              内存占用
            </span>
            <Sparkline data={memHistory} stroke={(stats?.memoryPercent ?? 0) > 85 ? '#E11D48' : '#2563EB'} />
          </div>
          <div
            className={`tabular-nums mt-1.5 text-2xl font-bold ${
              (stats?.memoryPercent ?? 0) > 85 ? 'text-rose-600' : 'text-slate-900'
            }`}
          >
            {stats ? <Counter value={stats.memoryPercent} decimals={1} suffix="%" /> : detail.running ? '—' : '已停止'}
          </div>
          <div className="font-mono-code mt-0.5 truncate text-[11px] text-slate-500">
            {stats ? `${formatBytes(stats.memoryUsage)} / ${formatBytes(stats.memoryLimit)}` : '-'}
          </div>
        </div>

        <div className="min-w-0 px-5 py-4 md:border-t md:border-[#DCE5F2] 2xl:border-t-0">
          <div className="text-xs font-semibold text-slate-500">
            网络累计流量
          </div>
          <div className="font-mono-code mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-slate-700">
            <span>
              <span className="text-blue-600">↓</span>{' '}
              <strong>{stats ? formatBytes(stats.netRxBytes) : '-'}</strong>
            </span>
            <span>
              <span className="text-slate-400">↑</span>{' '}
              <strong>{stats ? formatBytes(stats.netTxBytes) : '-'}</strong>
            </span>
          </div>
        </div>

        <div className="min-w-0 px-5 py-4 md:border-l md:border-t md:border-[#DCE5F2] 2xl:border-l-0 2xl:border-t-0">
          <div className="text-xs font-semibold text-slate-500">
            进程 / 退出 / 重启
          </div>
          <div className="tabular-nums mt-1.5 flex items-baseline gap-2 text-sm">
            <span className="text-2xl font-bold text-slate-900">
              {stats ? <Counter value={stats.pids} /> : '-'}
            </span>
            <span className="text-xs text-slate-500">进程</span>
          </div>
          <div className="mt-0.5 text-xs text-slate-500">
            退出码 <strong className={detail.exitCode !== 0 ? 'text-rose-600' : 'text-slate-700'}>{detail.exitCode}</strong>
            {' · '}
            重启 <strong className={detail.restartCount > 0 ? 'text-amber-600' : 'text-slate-700'}>{detail.restartCount}</strong> 次
          </div>
        </div>
      </div>

      <div className="divide-y divide-[#DCE5F2]">
        <section className="px-5 py-4">
          <h3 className="mb-3 text-xs font-bold text-slate-900">
            运行参数与元数据
          </h3>
          <div className="grid grid-cols-1 gap-x-8 gap-y-2.5 text-xs md:grid-cols-2">
            {[
              { label: '容器 ID', value: detail.id, mono: true, copyable: true },
              { label: '镜像', value: detail.image, mono: true },
              { label: '重启策略', value: detail.restartPolicy || 'no', mono: true },
              { label: '工作目录', value: detail.workingDir || '/', mono: true },
              { label: '启动时间', value: formatDateTime(detail.startedAt) },
              { label: '结束时间', value: formatDateTime(detail.finishedAt) },
            ].map((row) => (
              <div key={row.label} className="grid grid-cols-[88px_1fr] items-start gap-2">
                <span className="text-slate-400">{row.label}</span>
                <div className={`flex min-w-0 items-center gap-1.5 text-slate-800 ${row.mono ? 'font-mono-code' : ''}`}>
                  <span className="break-all">{row.value}</span>
                  {row.copyable && (
                    <button
                      type="button"
                      title="复制完整容器 ID"
                      aria-label="复制容器 ID"
                      onClick={() => void copyId()}
                      className="-m-1 shrink-0 rounded-[4px] p-1 text-blue-600 hover:bg-blue-50 hover:text-blue-800"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
            <div className="grid grid-cols-[88px_1fr] items-start gap-2 md:col-span-2">
              <span className="text-slate-400">启动命令</span>
              <code className="font-mono-code break-all rounded-[6px] border border-[#E7EEF7] bg-[#F7FAFE] px-2.5 py-1.5 text-xs text-slate-800">
                {detail.cmd?.join(' ') || '-'}
              </code>
            </div>
          </div>
        </section>

        <section className="grid grid-cols-1 divide-y divide-[#DCE5F2] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <div className="px-5 py-4">
            <h3 className="mb-2.5 text-xs font-bold text-slate-900">
              端口映射 ({detail.ports.length})
            </h3>
            {detail.ports.length === 0 ? (
              <p className="text-xs text-slate-400">无端口映射</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {detail.ports.map((p) => {
                  const [hostSide, containerSide] = p.split('->');
                  return (
                    <div
                      key={p}
                      className="font-mono-code inline-flex items-center gap-1.5 rounded-[6px] border border-blue-200 bg-blue-50/70 px-2 py-1 text-[11px]"
                    >
                      <span className="font-semibold text-blue-800">{hostSide}</span>
                      {containerSide && (
                        <>
                          <ArrowRight className="h-3 w-3 text-blue-400" />
                          <span className="text-slate-600">{containerSide}</span>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="px-5 py-4">
            <h3 className="mb-2.5 flex items-center gap-1.5 text-xs font-bold text-slate-900">
              <Network className="h-3.5 w-3.5 text-blue-700" />
              网络 ({detail.networks.length})
            </h3>
            {detail.networks.length === 0 ? (
              <p className="text-xs text-slate-400">无网络连接</p>
            ) : (
              <div className="divide-y divide-[#E7EEF7] rounded-[6px] border border-[#E7EEF7]">
                {detail.networks.map((n) => (
                  <div key={n.name} className="flex items-center justify-between px-3 py-1.5 text-xs">
                    <span className="font-medium text-slate-800">{n.name}</span>
                    <span className="font-mono-code text-blue-700">{n.ip || '-'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className="px-5 py-4">
          <h3 className="mb-2.5 flex items-center gap-1.5 text-xs font-bold text-slate-900">
            <HardDrive className="h-3.5 w-3.5 text-blue-700" />
            挂载卷 ({detail.mounts.length})
          </h3>
          {detail.mounts.length === 0 ? (
            <p className="text-xs text-slate-400">无挂载卷</p>
          ) : (
            <div className="overflow-x-auto rounded-[6px] border border-[#E7EEF7]">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#F7FAFE] text-xs text-slate-500">
                  <tr>
                    <th className="px-3 py-2 font-semibold">类型</th>
                    <th className="px-3 py-2 font-semibold">宿主机路径 / 卷名</th>
                    <th className="px-3 py-2 font-semibold">容器路径</th>
                    <th className="px-3 py-2 font-semibold">模式</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E7EEF7]">
                  {detail.mounts.map((m) => (
                    <tr key={`${m.type}:${m.source}:${m.destination}`} className="hover:bg-blue-50/35">
                      <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{m.type}</td>
                      <td className="font-mono-code break-all px-3 py-2 text-slate-800">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="break-all">{m.source}</span>
                          {!isLocal && onOpenPath && m.source.startsWith('/') && (
                            <button
                              type="button"
                              onClick={() => onOpenPath(m.source)}
                              title={`在文件管理中打开 ${m.source}`}
                              className="inline-flex h-5 shrink-0 items-center gap-1 rounded-[4px] border border-blue-200 bg-blue-50 px-1.5 font-ui-sans text-[11px] font-medium text-[#2563EB] transition hover:bg-blue-100"
                            >
                              <FolderSearch className="h-3 w-3" />
                              浏览
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="font-mono-code break-all px-3 py-2 text-blue-700">{m.destination}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span
                          title={m.rw ? '读写挂载' : '只读挂载'}
                          className={`rounded-[4px] px-1.5 py-0.5 text-[11px] font-semibold ${
                            m.rw ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-600'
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
