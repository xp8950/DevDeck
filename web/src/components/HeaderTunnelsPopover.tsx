import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeftRight,
  Copy,
  ExternalLink,
  Loader2,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { isLikelyHttpPort } from '../portForward';
import type { NotifyFn, TunnelCreateInput, TunnelView } from '../types';
import { copyWithNotify, errorMessage, formatBytes } from '../utils';
import Badge from './Badge';

interface Props {
  tunnels: TunnelView[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeServerId: string;
  activeServerName: string;
  canCreateOnActiveServer: boolean;
  onCreateTunnel: (serverId: string, input: TunnelCreateInput) => Promise<TunnelView>;
  onStopTunnel: (tunnelId: string) => Promise<void>;
  onNotify: NotifyFn;
}

export default function HeaderTunnelsPopover({
  tunnels,
  open,
  onOpenChange,
  activeServerId,
  activeServerName,
  canCreateOnActiveServer,
  onCreateTunnel,
  onStopTunnel,
  onNotify,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [adding, setAdding] = useState(false);
  const [remoteHost, setRemoteHost] = useState('127.0.0.1');
  const [remotePort, setRemotePort] = useState('');
  const [localPort, setLocalPort] = useState('');
  const [label, setLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [stoppingAll, setStoppingAll] = useState(false);

  useClickOutside(wrapRef, open, () => onOpenChange(false));
  useEscapeKey(open, () => onOpenChange(false));

  useEffect(() => {
    setAdding(false);
    setRemoteHost('127.0.0.1');
    setRemotePort('');
    setLocalPort('');
    setLabel('');
  }, [activeServerId]);

  if (!canCreateOnActiveServer && tunnels.length === 0 && !open) {
    return null;
  }

  const showForm = adding || (tunnels.length === 0 && canCreateOnActiveServer);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canCreateOnActiveServer || submitting) return;
    const rPort = Number(remotePort.trim());
    if (!Number.isInteger(rPort) || rPort < 1 || rPort > 65535) {
      onNotify(false, '请输入有效的远端端口（1-65535）');
      return;
    }
    let lPort = 0;
    if (localPort.trim()) {
      lPort = Number(localPort.trim());
      if (!Number.isInteger(lPort) || lPort < 1 || lPort > 65535) {
        onNotify(false, '本机端口须为 1-65535（留空则自动匹配）');
        return;
      }
    }
    setSubmitting(true);
    try {
      const created = await onCreateTunnel(activeServerId, {
        remoteHost: remoteHost.trim() || '127.0.0.1',
        remotePort: rPort,
        localPort: lPort > 0 ? lPort : undefined,
        label: label.trim() || undefined,
      });
      setRemotePort('');
      setLocalPort('');
      setLabel('');
      setAdding(false);
      onNotify(true, `已映射至本机 ${created.localAddr}`);
    } catch (err) {
      onNotify(false, errorMessage(err, '创建端口转发失败'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleStopOne = async (id: string) => {
    if (stoppingId || stoppingAll) return;
    setStoppingId(id);
    try {
      await onStopTunnel(id);
    } catch (err) {
      onNotify(false, errorMessage(err, '断开隧道失败'));
    } finally {
      setStoppingId(null);
    }
  };

  const handleStopAll = async () => {
    if (stoppingAll || tunnels.length === 0) return;
    setStoppingAll(true);
    try {
      const results = await Promise.allSettled(tunnels.map((t) => onStopTunnel(t.id)));
      const failed = results.find((r) => r.status === 'rejected');
      if (failed && failed.status === 'rejected') {
        onNotify(false, errorMessage(failed.reason, '部分隧道断开失败'));
      } else {
        onNotify(true, '已断开全部本地端口转发');
        onOpenChange(false);
      }
    } finally {
      setStoppingAll(false);
    }
  };

  const single = tunnels.length === 1 ? tunnels[0] : null;

  return (
    <div ref={wrapRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        aria-label={tunnels.length > 0 ? '查看活跃 SSH 本地端口转发' : 'SSH 本地端口转发'}
        title={
          single
            ? `本地转发活跃：${single.localAddr} ⇄ ${single.remoteHost}:${single.remotePort}`
            : tunnels.length > 0
              ? `共 ${tunnels.length} 条 SSH 本地端口转发活跃`
              : `将「${activeServerName}」内网端口一键转发至本机 127.0.0.1`
        }
        className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition ${
          tunnels.length > 0
            ? 'border-success-border bg-success-soft text-success-fg hover:border-success/50'
            : open
              ? 'border-line-strong bg-surface-2 text-fg'
              : 'border-transparent bg-transparent text-fg-2 hover:bg-surface-2 hover:text-fg'
        }`}
      >
        {tunnels.length > 0 && (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success dv-pulse" />
        )}
        <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
        <span className={tunnels.length > 0 ? 'font-mono-code whitespace-nowrap' : 'whitespace-nowrap'}>
          {single ? single.localAddr : tunnels.length > 0 ? `隧道 ${tunnels.length}` : '端口转发'}
        </span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="SSH 本地端口转发"
          className="dv-rise-in absolute right-0 top-[calc(100%+6px)] z-50 w-[392px] max-w-[calc(100vw-24px)] overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
        >
          <div className="flex items-center justify-between border-b border-line bg-surface-2 px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <ArrowLeftRight className="h-3.5 w-3.5 text-fg-2" />
              <span className="text-sm font-semibold text-fg">SSH 本地端口转发</span>
              {tunnels.length > 0 && (
                <Badge tone="success" mono>
                  {tunnels.length} 活跃
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {tunnels.length > 1 && (
                <button
                  type="button"
                  disabled={stoppingAll}
                  onClick={() => void handleStopAll()}
                  className="rounded-sm px-2 py-0.5 text-xs font-medium text-danger-fg transition hover:bg-danger-soft disabled:opacity-50"
                >
                  {stoppingAll ? '断开中…' : '全部断开'}
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                aria-label="关闭端口转发面板"
                className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 transition hover:bg-sunken hover:text-fg"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {tunnels.length > 0 ? (
            <div className="max-h-[280px] divide-y divide-line overflow-y-auto">
              {tunnels.map((t) => {
                const isHttp = isLikelyHttpPort(t.remotePort);
                return (
                  <div key={t.id} className="px-3.5 py-2.5 text-xs transition hover:bg-surface-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
                        <span className="truncate font-semibold text-fg">
                          {t.label || `${t.remoteHost}:${t.remotePort}`}
                        </span>
                        <Badge tone="neutral">{t.serverName}</Badge>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            void copyWithNotify(t.localAddr, `已复制本机地址：${t.localAddr}`, onNotify)
                          }
                          title={`复制 ${t.localAddr}`}
                          aria-label={`复制 ${t.localAddr}`}
                          className="inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface px-1.5 text-caption font-medium text-fg-2 transition hover:border-line-strong hover:text-fg"
                        >
                          <Copy className="h-3 w-3" />
                          复制
                        </button>
                        {isHttp && (
                          <a
                            href={`http://${t.localAddr}`}
                            target="_blank"
                            rel="noreferrer"
                            title={`浏览器打开 http://${t.localAddr}`}
                            aria-label={`在浏览器打开 http://${t.localAddr}`}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-sm border border-line bg-surface text-fg-2 transition hover:border-line-strong hover:text-fg"
                          >
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                        <button
                          type="button"
                          disabled={stoppingId === t.id || stoppingAll}
                          onClick={() => void handleStopOne(t.id)}
                          title="断开此隧道"
                          aria-label={`断开 ${t.localAddr}`}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg disabled:opacity-50"
                        >
                          {stoppingId === t.id ? (
                            <Loader2 className="h-3 w-3 animate-spin text-danger-fg" />
                          ) : (
                            <Trash2 className="h-3 w-3" />
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="font-mono-code mt-1 flex items-center justify-between gap-2 pl-3 text-caption">
                      <span className="truncate text-success-fg">
                        {t.localAddr}{' '}
                        <span className="text-fg-3">⇄</span>{' '}
                        <span className="text-fg-2">
                          {t.remoteHost}:{t.remotePort}
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums text-caption text-fg-3">
                        {t.activeConns} 连接 · {formatBytes(t.totalBytes)}
                      </span>
                    </div>
                    {t.lastError && (
                      <div className="mt-1 truncate pl-3 text-caption text-warning-fg" title={t.lastError}>
                        最近连接提示：{t.lastError}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="px-4 py-4 text-xs text-fg-2">
              当前暂无活跃隧道。可在「容器 → 概览 → 端口映射」或「总览 → 监听端口」一键转发，也可直接在下方指定远端内网端口。
            </div>
          )}

          {canCreateOnActiveServer && (
            <div className="border-t border-line bg-surface-2 px-3.5 py-2.5">
              {!showForm ? (
                <button
                  type="button"
                  onClick={() => setAdding(true)}
                  className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-line-strong bg-surface text-xs font-medium text-accent-fg transition hover:border-accent hover:bg-accent-soft"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新增「{activeServerName}」端口转发
                </button>
              ) : (
                <form onSubmit={(e) => void handleSubmit(e)} className="space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-fg-2">
                      转发「{activeServerName}」端口到本机 127.0.0.1
                    </span>
                    {tunnels.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setAdding(false)}
                        className="text-caption text-fg-3 transition hover:text-fg"
                      >
                        收起
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-12 gap-1.5">
                    <input
                      type="text"
                      value={remoteHost}
                      onChange={(e) => setRemoteHost(e.target.value)}
                      placeholder="远端地址 127.0.0.1"
                      aria-label="远端目标地址"
                      className="dv-input font-mono-code col-span-5 h-7 px-2 text-xs"
                    />
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      required
                      autoFocus
                      value={remotePort}
                      onChange={(e) => setRemotePort(e.target.value)}
                      placeholder="远端端口"
                      aria-label="远端端口"
                      className="dv-input font-mono-code col-span-3 h-7 px-2 text-xs"
                    />
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={localPort}
                      onChange={(e) => setLocalPort(e.target.value)}
                      placeholder="本机(同上)"
                      aria-label="本机端口（可选）"
                      className="dv-input font-mono-code col-span-4 h-7 px-2 text-xs"
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                      placeholder="备注（可选，如 MySQL / Redis / Nacos）"
                      aria-label="转发备注"
                      className="dv-input h-7 min-w-0 flex-1 px-2 text-xs"
                    />
                    <button
                      type="submit"
                      disabled={submitting || !remotePort.trim()}
                      className="dv-btn-primary h-7 shrink-0 px-3 text-xs"
                    >
                      {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : '映射'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
