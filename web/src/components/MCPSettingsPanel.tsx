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
        <div className="flex h-52 flex-1 items-center justify-center gap-2 text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
          <span>正在读取 MCP 服务信息…</span>
        </div>
        <div className="flex shrink-0 justify-end border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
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
        <div className="flex shrink-0 justify-end border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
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
      <div className="flex items-center justify-between gap-3 rounded-[8px] border border-[#DCE5F2] bg-[#F7FAFE] px-3.5 py-2.5">
        <div>
          <div className="text-[13px] font-semibold text-slate-900">启用本机 HTTP MCP 接口</div>
          <p className="mt-0.5 text-[11px] text-slate-500">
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

      <div className="rounded-[8px] border border-[#E7EEF7] bg-white p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-slate-900">Stdio 模式（推荐 · 免令牌）</div>
            <p className="mt-0.5 text-[11px] text-slate-500">
              以只读方式打开 SQLite WAL 库，不抢占桌面窗口端口。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void copyWithNotify(info.stdioConfigJson, '已复制 Stdio MCP 配置 JSON', onNotify)}
            className="dv-btn-secondary dv-btn-sm shrink-0"
          >
            <Copy className="h-3.5 w-3.5 text-[#2563EB]" />
            复制 JSON
          </button>
        </div>
        <pre className="font-mono-code mt-2.5 whitespace-pre-wrap break-all rounded-[6px] border border-[#E7EEF7] bg-[#F4F8FF] p-3 text-[11px] leading-relaxed text-slate-700">
          {info.stdioConfigJson}
        </pre>
      </div>

      <div className="rounded-[8px] border border-[#E7EEF7] bg-white p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-slate-900">Streamable HTTP 模式</div>
            <p className="mt-0.5 text-[11px] text-slate-500">
              适合 HTTP 客户端；调用时需保持 DevDeck 运行。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={updating}
              onClick={() => void rotateToken()}
              className="dv-btn-secondary dv-btn-sm shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新生成令牌
            </button>
            <button
              type="button"
              onClick={() => void copyWithNotify(info.httpConfigJson, '已复制 HTTP MCP 配置 JSON', onNotify)}
              className="dv-btn-secondary dv-btn-sm shrink-0"
            >
              <Copy className="h-3.5 w-3.5 text-[#2563EB]" />
              复制 JSON
            </button>
          </div>
        </div>
        <pre className="font-mono-code mt-2.5 whitespace-pre-wrap break-all rounded-[6px] border border-[#E7EEF7] bg-[#F4F8FF] p-3 text-[11px] leading-relaxed text-slate-700">
          {info.httpConfigJson}
        </pre>
      </div>

      <div className="overflow-hidden rounded-[8px] border border-[#E7EEF7] bg-white">
        <div className="border-b border-[#E7EEF7] bg-[#F7FAFE] px-3.5 py-2 text-[11px] font-bold text-slate-700">
          已暴露的只读工具（{info.tools.length}）
        </div>
        <div className="divide-y divide-[#EEF3F9]">
          {info.tools.map((t) => (
            <div key={t.name} className="flex items-start gap-3 px-3.5 py-2">
              <span className="font-mono-code inline-flex h-5 shrink-0 items-center rounded bg-blue-50 px-1.5 text-[11px] font-semibold text-[#2563EB]">
                {t.name}
              </span>
              <span className="text-[11px] leading-5 text-slate-600">{t.description}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="flex items-start gap-2 rounded-[8px] border border-blue-100 bg-blue-50/70 px-3 py-2 text-[11px] leading-5 text-blue-900">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-700" />
        <span>所有 MCP 工具均为只读查询且自动二次脱敏，不暴露任何 SSH 或写操作能力。</span>
      </div>
      </div>

      <div className="flex shrink-0 justify-end border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
        <button type="button" disabled={updating} onClick={onClose} className="dv-btn-secondary">
          关闭
        </button>
      </div>
    </div>
  );
}
