import {
   useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ArrowLeftRight,
  Container,
  Copy,
  Cpu,
  ExternalLink,
  Globe,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useEscapeKey } from '../hooks/useEscapeKey';
import {
  findActiveTunnel,
  isLikelyHttpPort,
  normalizeForwardRemoteHost,
} from '../portForward';
import type {
  HostInspectResult,
  NotifyFn,
  Tab,
  TunnelCreateInput,
  TunnelView,
} from '../types';
import { copyWithNotify, errorMessage, formatBytes } from '../utils';
import Badge from './Badge';
import EmptyState from './EmptyState';
import InlineAlert from './InlineAlert';
import SearchInput from './SearchInput';
import SegmentedControl from './SegmentedControl';
import LatticeLoader from './fx/LatticeLoader';
import TopProgressBar from './fx/TopProgressBar';

export type HostInspectTab = 'processes' | 'ports';
export type ProcessSortMode = 'cpu' | 'mem';

interface Props {
  open: boolean;
  serverId: string;
  serverName: string;
  initialTab?: HostInspectTab;
  initialProcessSort?: ProcessSortMode;
  tunnels: TunnelView[];
  onClose: () => void;
  onOpenContainer: (containerId: string, tab?: Tab) => void;
  onCreateTunnel: (serverId: string, input: TunnelCreateInput) => Promise<TunnelView>;
  onStopTunnel: (tunnelId: string) => Promise<void>;
  onNotify: NotifyFn;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function formatTimeOnly(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

export default function HostInspectDrawer({
  open,
  serverId,
  serverName,
  initialTab = 'processes',
  initialProcessSort = 'cpu',
  tunnels,
  onClose,
  onOpenContainer,
  onCreateTunnel,
  onStopTunnel,
  onNotify,
}: Props) {
  const [activeTab, setActiveTab] = useState<HostInspectTab>(initialTab);
  const [procSort, setProcSort] = useState<ProcessSortMode>(initialProcessSort);
  const [query, setQuery] = useState('');
  const [data, setData] = useState<HostInspectResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tunnelBusyKey, setTunnelBusyKey] = useState<string | null>(null);

  const reqRef = useRef(0);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  useEscapeKey(open, onClose);

  useEffect(() => {
    if (!open) {
      reqRef.current++;
      setLoading(false);
      setData(null);
      setError('');
      setQuery('');
      setTunnelBusyKey(null);
      return;
    }
    setActiveTab(initialTab);
    setProcSort(initialProcessSort);
  }, [open, initialTab, initialProcessSort]);

  useEffect(() => {
    setData(null);
    setError('');
    setQuery('');
    setTunnelBusyKey(null);
  }, [serverId]);

  const load = useCallback(async () => {
    if (!serverId || serverId === 'local') return;
    const reqId = ++reqRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await api.getHostInspect(serverId);
      if (reqId !== reqRef.current) return;
      setData(res);
    } catch (err) {
      if (reqId !== reqRef.current) return;
      setError(errorMessage(err, '采集宿主机进程与监听端口失败'));
    } finally {
      if (reqId === reqRef.current) {
        setLoading(false);
      }
    }
  }, [serverId]);

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void load();
    const raf = requestAnimationFrame(() => {
      drawerRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(raf);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) prev.focus();
    };
  }, [open, load]);

  const filteredProcesses = useMemo(() => {
    const list = procSort === 'cpu' ? (data?.topCpu ?? []) : (data?.topMem ?? []);
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) =>
        String(p.pid).includes(q) ||
        p.command.toLowerCase().includes(q) ||
        p.argsRedacted.toLowerCase().includes(q) ||
        p.user.toLowerCase().includes(q) ||
        (p.containerName ?? '').toLowerCase().includes(q),
    );
  }, [data, procSort, query]);

  const filteredPorts = useMemo(() => {
    const list = data?.ports ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (pt) =>
        String(pt.port).includes(q) ||
        pt.proto.toLowerCase().includes(q) ||
        pt.bindAddr.toLowerCase().includes(q) ||
        (pt.process ?? '').toLowerCase().includes(q) ||
        String(pt.pid ?? '').includes(q) ||
        (pt.containerName ?? '').toLowerCase().includes(q),
    );
  }, [data, query]);

  if (!open) return null;

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const el = drawerRef.current;
    if (!el) return;
    const allModals = document.querySelectorAll(
      '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
    );
    if (allModals.length > 0 && allModals[allModals.length - 1] !== el) return;
    e.stopPropagation();

    const nodes = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (n) => n.offsetParent !== null || n.getClientRects().length > 0,
    );
    if (nodes.length === 0) {
      e.preventDefault();
      el.focus();
      return;
    }
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (!active || active === el || active === first || !el.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !el.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[var(--overlay)] backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={drawerRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="宿主机进程与监听端口速查"
        onKeyDown={handleKeyDown}
        className="dv-drawer-in-right flex h-full w-full max-w-[780px] flex-col border-l border-line bg-surface shadow-lg focus:outline-none"
      >
        {/* 抽屉顶栏 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line bg-surface-2 text-fg-2">
              <Activity className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-base font-semibold text-fg">
                  进程与监听端口速查
                </h2>
                <Badge tone="neutral">{serverName}</Badge>
              </div>
              <p className="mt-0.5 truncate text-xs text-fg-3">
                自动关联所属容器、脱敏敏感启动参数，支持未公开内网端口一键转发到本机
                {data?.collectedAt ? ` · 采样于 ${formatTimeOnly(data.collectedAt)}` : ''}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={loading}
              onClick={() => void load()}
              className="dv-btn-secondary h-8 px-2.5"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭进程与端口抽屉"
              className="dv-btn-ghost h-8 w-8 px-0 text-fg-3 hover:text-fg"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 标签切换与搜索栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2 px-5 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              size="xs"
              ariaLabel="视图切换"
              value={activeTab}
              onChange={setActiveTab}
              options={[
                {
                  value: 'processes',
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      <Cpu className="h-3.5 w-3.5" />
                      <span>高占进程</span>
                    </span>
                  ),
                },
                {
                  value: 'ports',
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      <Globe className="h-3.5 w-3.5" />
                      <span>监听端口</span>
                      {data && (
                        <span
                          className={`font-mono-code rounded px-1.5 py-0.5 text-caption leading-none ${
                            activeTab === 'ports'
                              ? 'bg-accent-soft text-accent-fg'
                              : 'bg-sunken text-fg-3'
                          }`}
                        >
                          {data.ports.length}
                        </span>
                      )}
                    </span>
                  ),
                },
              ]}
            />

            {activeTab === 'processes' && (
              <SegmentedControl
                size="xs"
                ariaLabel="进程排序方式"
                value={procSort}
                onChange={setProcSort}
                options={[
                  { value: 'cpu', label: '按 CPU Top' },
                  { value: 'mem', label: '按内存 Top' },
                ]}
              />
            )}
          </div>

          <SearchInput
            compact
            value={query}
            onChange={setQuery}
            placeholder={
              activeTab === 'processes'
                ? '过滤 PID、命令或容器…'
                : '过滤端口、进程或容器…'
            }
            ariaLabel="过滤进程或监听端口"
            className="w-48 sm:w-56"
          />
        </div>

        {/* 主体列表 */}
        <div className="relative min-h-0 flex-1 bg-surface">
          <TopProgressBar
            visible={loading && Boolean(data)}
            ariaLabel="正在刷新宿主机进程与监听端口"
          />
          <div className="h-full overflow-auto">
          {error && (
            <div className="p-4">
              <InlineAlert message={error} />
            </div>
          )}

          {loading && !data ? (
            <div className="flex h-56 items-center justify-center gap-2.5 text-xs text-fg-3">
              <LatticeLoader />
              <span>正在采集远端进程与端口占用…</span>
            </div>
          ) : activeTab === 'processes' ? (
            filteredProcesses.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  variant="embedded"
                  icon={<Cpu className="h-5 w-5" />}
                  title={query.trim() ? '无匹配的进程记录' : '未采集到进程信息'}
                  description={
                    query.trim()
                      ? '可尝试更换或清空筛选关键词后重新查看。'
                      : '点击右上角刷新可重新采集宿主机进程列表。'
                  }
                  className="py-10"
                />
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="dv-thead-sticky sticky top-0 z-10 bg-surface-2 text-xs font-semibold text-fg-3">
                  <tr>
                    <th className="w-16 px-4 py-2">PID</th>
                    <th className="px-3 py-2">进程 / 启动参数（已脱敏）</th>
                    <th className="w-36 px-3 py-2">归属</th>
                    <th className="w-20 px-3 py-2 text-right">CPU</th>
                    <th className="w-28 px-4 py-2 text-right">内存 (RSS)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {filteredProcesses.map((p) => (
                    <tr key={`${procSort}-${p.pid}`} className="hover:bg-surface-2">
                      <td className="font-mono-code whitespace-nowrap px-4 py-2.5 font-semibold text-fg-2">
                        {p.pid}
                      </td>
                      <td className="max-w-[300px] px-3 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono-code font-semibold text-fg">
                            {p.command}
                          </span>
                          <Badge tone="neutral">{p.user}</Badge>
                        </div>
                        <div
                          title={p.argsRedacted}
                          className="font-mono-code mt-0.5 truncate text-xs text-fg-3"
                        >
                          {p.argsRedacted}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        {p.containerId && p.containerName ? (
                          <button
                            type="button"
                            onClick={() => {
                              onOpenContainer(p.containerId!, 'overview');
                              onClose();
                            }}
                            title={`跳转到容器 ${p.containerName}`}
                            className="dv-soft-accent-hover inline-flex max-w-full items-center gap-1 rounded-sm border border-accent-border bg-accent-soft px-2 py-0.5 text-xs font-semibold text-accent-fg transition"
                          >
                            <Container className="h-3 w-3 shrink-0" />
                            <span className="truncate">{p.containerName}</span>
                          </button>
                        ) : (
                          <span className="text-xs text-fg-3">宿主机进程</span>
                        )}
                      </td>
                      <td className="font-mono-code tabular-nums whitespace-nowrap px-3 py-2.5 text-right">
                        <span
                          className={
                            p.cpuPercent >= 80
                              ? 'font-semibold text-danger-fg'
                              : p.cpuPercent >= 35
                                ? 'font-semibold text-warning-fg'
                                : 'font-semibold text-fg'
                          }
                        >
                          {p.cpuPercent.toFixed(1)}%
                        </span>
                      </td>
                      <td className="font-mono-code tabular-nums whitespace-nowrap px-4 py-2.5 text-right">
                        <div
                          className={
                            p.memPercent >= 50
                              ? 'font-semibold text-danger-fg'
                              : p.memPercent >= 25
                                ? 'font-semibold text-warning-fg'
                                : 'font-semibold text-fg'
                          }
                        >
                          {p.rssBytes > 0 ? formatBytes(p.rssBytes) : `${p.memPercent.toFixed(1)}%`}
                        </div>
                        {p.rssBytes > 0 && (
                          <div className="text-caption text-fg-3">
                            {p.memPercent.toFixed(1)}%
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          ) : filteredPorts.length === 0 ? (
            <div className="p-6">
              <EmptyState
                variant="embedded"
                icon={<Globe className="h-5 w-5" />}
                title={query.trim() ? '无匹配的监听端口' : '未检测到监听端口'}
                description={
                  query.trim()
                    ? '可尝试按端口号、进程名或容器名重新筛选。'
                    : '当前主机暂无开放端口，或当前 SSH 账号无 ss/netstat 权限。'
                }
                className="py-10"
              />
            </div>
          ) : (
            <table className="w-full text-left text-xs">
              <thead className="dv-thead-sticky sticky top-0 z-10 bg-surface-2 text-xs font-semibold text-fg-3">
                <tr>
                  <th className="w-16 px-4 py-2">协议</th>
                  <th className="px-3 py-2">监听地址 : 端口</th>
                  <th className="px-3 py-2">占用进程 / 容器</th>
                  <th className="w-52 px-4 py-2 text-right">本地转发</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredPorts.map((pt) => {
                  const isTcp = pt.proto.toLowerCase().startsWith('tcp');
                  const targetHost = normalizeForwardRemoteHost(pt.bindAddr);
                  const key = `${pt.proto}:${pt.bindAddr}:${pt.port}`;
                  const active = isTcp
                    ? findActiveTunnel(tunnels, serverId, targetHost, pt.port)
                    : undefined;
                  const busy = tunnelBusyKey === key;
                  const isHttp = isLikelyHttpPort(pt.port);

                  return (
                    <tr key={key} className="hover:bg-surface-2">
                      <td className="whitespace-nowrap px-4 py-2.5">
                        <Badge tone={isTcp ? 'accent' : 'neutral'} mono className="uppercase">
                          {pt.proto}
                        </Badge>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-code font-semibold text-fg">
                            {pt.bindAddr}:{pt.port}
                          </span>
                          {pt.public ? (
                            <Badge tone="warning">
                              {pt.bindAddr === '0.0.0.0' || pt.bindAddr === '::'
                                ? '全网卡监听'
                                : '公网网卡监听'}
                            </Badge>
                          ) : (
                            <Badge tone="neutral">
                              <span className="inline-flex items-center gap-1">
                                <ShieldCheck className="h-3 w-3 text-success-fg" />
                                <span>仅内网/本机</span>
                              </span>
                            </Badge>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {pt.containerId && pt.containerName && (
                            <button
                              type="button"
                              onClick={() => {
                                onOpenContainer(pt.containerId!, 'overview');
                                onClose();
                              }}
                              title={`跳转到容器 ${pt.containerName}`}
                              className="dv-soft-accent-hover inline-flex max-w-[180px] items-center gap-1 rounded-sm border border-accent-border bg-accent-soft px-2 py-0.5 text-xs font-semibold text-accent-fg transition"
                            >
                              <Container className="h-3 w-3 shrink-0" />
                              <span className="truncate">{pt.containerName}</span>
                            </button>
                          )}
                          {pt.process ? (
                            <span className="font-mono-code text-xs text-fg-2">
                              {pt.process}
                              {pt.pid ? ` (PID ${pt.pid})` : ''}
                            </span>
                          ) : !pt.containerName ? (
                            <span className="text-xs text-fg-3">—</span>
                          ) : null}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        {!isTcp ? (
                          <span className="text-xs text-fg-3">仅支持 TCP</span>
                        ) : active ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() =>
                                void copyWithNotify(
                                  active.localAddr,
                                  `已复制本机地址：${active.localAddr}`,
                                  onNotify,
                                )
                              }
                              title="点击复制本机连接地址"
                              className="dv-soft-success-hover font-mono-code inline-flex h-6 items-center gap-1 rounded-sm border border-success-border bg-success-soft px-2 text-xs font-semibold text-success-fg transition"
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
                                className="inline-flex h-6 w-6 items-center justify-center rounded-sm border border-success-border bg-surface text-success-fg transition hover:bg-success-soft"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={async () => {
                                setTunnelBusyKey(key);
                                try {
                                  await onStopTunnel(active.id);
                                  onNotify(true, `已断开 ${active.localAddr}`);
                                } catch (err) {
                                  onNotify(false, errorMessage(err, '断开转发失败'));
                                } finally {
                                  setTunnelBusyKey(null);
                                }
                              }}
                              className="inline-flex h-6 items-center rounded-sm px-1.5 text-xs font-medium text-danger-fg transition hover:bg-danger-soft disabled:opacity-50"
                            >
                              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : '断开'}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={tunnelBusyKey !== null}
                            onClick={async () => {
                              setTunnelBusyKey(key);
                              try {
                                const labelBase = pt.containerName || pt.process || serverName;
                                const created = await onCreateTunnel(serverId, {
                                  remoteHost: targetHost,
                                  remotePort: pt.port,
                                  label: `${labelBase}:${pt.port}`,
                                });
                                onNotify(true, `已映射至本机 ${created.localAddr}`);
                              } catch (err) {
                                onNotify(false, errorMessage(err, '创建端口转发失败'));
                              } finally {
                                setTunnelBusyKey(null);
                              }
                            }}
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
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
