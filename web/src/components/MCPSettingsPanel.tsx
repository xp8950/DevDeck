import { useEffect, useRef, useState } from 'react';
import { Copy, Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import { api } from '../api';
import type { ConfirmFn, MCPInfo, NotifyFn } from '../types';
import { copyWithNotify, errorMessage } from '../utils';
import InlineAlert from './InlineAlert';
import ToggleSwitch from './ToggleSwitch';

interface Props {
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
}

export default function MCPSettingsPanel({ onNotify, onConfirm, onClose, onBusyChange }: Props) {
  const [info, setInfo] = useState<MCPInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [updating, setUpdating] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onBusyChange?.(updating);
    return () => {
      onBusyChange?.(false);
    };
  }, [updating, onBusyChange]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    api
      .getMCPInfo()
      .then((res) => {
        if (!cancelled) setInfo(res);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(errorMessage(err, '读取 MCP 配置失败'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadTick]);

  const toggleEnabled = async (nextEnabled: boolean) => {
    if (!info || updating) return;
    setUpdating(true);
    try {
      const next = await api.updateMCPConfig({ enabled: nextEnabled });
      if (!mountedRef.current) return;
      setInfo(next);
      onNotify(true, next.enabled ? '已启用本机 HTTP MCP 服务' : '已停用本机 HTTP MCP 服务');
    } catch (err) {
      if (mountedRef.current) onNotify(false, errorMessage(err));
    } finally {
      if (mountedRef.current) setUpdating(false);
    }
  };

  const rotateToken = async () => {
    if (!info || updating) return;
    const ok = await onConfirm(
      '重新生成 MCP 令牌',
      '旧令牌将立即失效，已在外部 AI 客户端配置的 HTTP 连接需要更新令牌。',
      { confirmLabel: '重新生成', danger: true },
    );
    if (!ok || !mountedRef.current) return;
    setUpdating(true);
    try {
      const next = await api.updateMCPConfig({ rotateToken: true });
      if (!mountedRef.current) return;
      setInfo(next);
      onNotify(true, '已重新生成 MCP 访问令牌');
    } catch (err) {
      if (mountedRef.current) onNotify(false, errorMessage(err));
    } finally {
      if (mountedRef.current) setUpdating(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="flex h-52 flex-1 items-center justify-center gap-2 text-fg-3">
          <Loader2 className="h-4 w-4 animate-spin text-accent-fg" />
          <span>正在读取 MCP 服务信息…</span>
        </div>
        <div className="flex shrink-0 justify-end border-t border-line bg-surface-2 px-5 py-3">
          <button type="button" onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
        </div>
      </div>
    );
  }

  if (loadError || !info) {
    return (
      <div className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="flex-1 space-y-3 px-5 py-8 text-center">
          <InlineAlert message={loadError || '未获取到 MCP 服务信息'} mono={false} className="text-left" />
          <button type="button" onClick={() => setReloadTick((t) => t + 1)} className="dv-btn-secondary">
            重试读取
          </button>
        </div>
        <div className="flex shrink-0 justify-end border-t border-line bg-surface-2 px-5 py-3">
          <button type="button" onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4">
      <div className="flex items-center justify-between gap-3 rounded-md border border-line bg-surface-2 px-3.5 py-2.5">
        <div>
          <div className="text-sm font-semibold text-fg">启用本机 HTTP MCP 接口</div>
          <p className="mt-0.5 text-xs text-fg-3">
            仅监听 127.0.0.1（<span className="font-mono-code">{info.httpUrl || '/mcp'}</span>），需携带 Bearer 令牌。
          </p>
        </div>
        <ToggleSwitch
          checked={info.enabled}
          disabled={updating}
          onChange={(v) => void toggleEnabled(v)}
          ariaLabel="启用本机 HTTP MCP 接口"
        />
      </div>

      <div className="rounded-md border border-line bg-surface p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-fg">Stdio 模式（推荐 · 免令牌）</div>
            <p className="mt-0.5 text-xs text-fg-3">
              以只读方式打开 SQLite WAL 库，不抢占桌面窗口端口。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void copyWithNotify(info.stdioConfigJson, '已复制 Stdio MCP 配置 JSON', onNotify)}
            className="dv-btn-secondary h-7 shrink-0 px-2.5 text-xs"
          >
            <Copy className="h-3.5 w-3.5 text-accent-fg" />
            复制 JSON
          </button>
        </div>
        <pre className="font-mono-code mt-2.5 whitespace-pre-wrap break-all rounded-md border border-line bg-bg p-3 text-xs leading-relaxed text-fg-2">
          {info.stdioConfigJson}
        </pre>
      </div>

      <div className="rounded-md border border-line bg-surface p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-fg">Streamable HTTP 模式</div>
            <p className="mt-0.5 text-xs text-fg-3">
              适合 HTTP 客户端；调用时需保持 DevDeck 运行。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={updating}
              onClick={() => void rotateToken()}
              className="dv-btn-secondary h-7 shrink-0 px-2.5 text-xs"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新生成令牌
            </button>
            <button
              type="button"
              onClick={() => void copyWithNotify(info.httpConfigJson, '已复制 HTTP MCP 配置 JSON', onNotify)}
              className="dv-btn-secondary h-7 shrink-0 px-2.5 text-xs"
            >
              <Copy className="h-3.5 w-3.5 text-accent-fg" />
              复制 JSON
            </button>
          </div>
        </div>
        <pre className="font-mono-code mt-2.5 whitespace-pre-wrap break-all rounded-md border border-line bg-bg p-3 text-xs leading-relaxed text-fg-2">
          {info.httpConfigJson}
        </pre>
      </div>

      <div className="overflow-hidden rounded-md border border-line bg-surface">
        <div className="border-b border-line bg-surface-2 px-3.5 py-2 text-xs font-semibold text-fg-2">
          已暴露的只读工具 <span className="font-mono-code font-semibold text-fg-3">({info.tools.length})</span>
        </div>
        <div className="divide-y divide-line">
          {info.tools.map((t) => (
            <div key={t.name} className="flex items-start gap-3 px-3.5 py-2">
              <span className="font-mono-code inline-flex h-5 shrink-0 items-center rounded bg-accent-soft px-1.5 text-xs font-semibold text-accent-fg">
                {t.name}
              </span>
              <span className="text-xs leading-5 text-fg-2">{t.description}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="flex items-start gap-2 rounded-md border border-accent-border bg-accent-soft px-3 py-2 text-xs leading-5 text-fg">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent-fg" />
        <span>所有 MCP 工具均为只读查询且自动二次脱敏，不暴露任何 SSH 或写操作能力。</span>
      </div>
      </div>

      <div className="flex shrink-0 justify-end border-t border-line bg-surface-2 px-5 py-3">
        <button type="button" disabled={updating} onClick={onClose} className="dv-btn-secondary">
          关闭
        </button>
      </div>
    </div>
  );
}
