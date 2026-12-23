import { useEffect, useState } from 'react';
import { Copy, FolderCog, Gauge, Info, Loader2, Power, Settings, ShieldCheck } from 'lucide-react';
import { api } from '../api';
import type { ConfirmFn, HealthInfo, NotifyFn, SettingsTab } from '../types';
import { copyWithNotify, errorMessage } from '../utils';
import AISettingsPanel from './AISettingsPanel';
import DevDeckLogo from './DevDeckLogo';
import InlineAlert from './InlineAlert';
import MCPSettingsPanel from './MCPSettingsPanel';
import Modal from './Modal';
import ToggleSwitch from './ToggleSwitch';

interface Props {
  open: boolean;
  initialTab?: SettingsTab;
  showFps?: boolean;
  onToggleShowFps?: (next: boolean) => void;
  onClose: () => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
  onAIChanged?: () => void;
}

export default function AboutModal({
  open,
  initialTab = 'about',
  showFps = false,
  onToggleShowFps,
  onClose,
  onNotify,
  onConfirm,
  onAIChanged,
}: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [info, setInfo] = useState<HealthInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [exited, setExited] = useState(false);
  const [panelBusy, setPanelBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
    } else {
      setExited(false);
      setPanelBusy(false);
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || tab !== 'about') return;
    let cancelled = false;
    setLoading(true);
    api
      .getAppInfo()
      .then((res) => {
        if (!cancelled) setInfo(res);
      })
      .catch((err) => {
        if (!cancelled) {
          onNotify(false, errorMessage(err, '读取版本信息失败'));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab, onNotify]);

  const handleCopy = async (label: string, value: string) => {
    await copyWithNotify(value, `已复制${label}`, onNotify);
  };

  const handleExit = async () => {
    const ok = await onConfirm(
      '退出 DevDeck',
      '确定关闭本地后台服务并退出 DevDeck 吗？已保存的主机凭据不会丢失。',
      { confirmLabel: '退出应用', danger: true },
    );
    if (!ok) return;
    setExiting(true);
    try {
      await api.shutdownApp();
      setExited(true);
      onNotify(true, '后台服务正在关闭，可直接关闭此窗口');
    } catch (err) {
      onNotify(false, errorMessage(err, '退出失败'));
    } finally {
      setExiting(false);
    }
  };

  const modalBusy = exiting || panelBusy;

  return (
    <Modal
      open={open}
      title="关于与设置"
      subtitle="运行环境、AI 解读接口与只读 MCP 服务"
      icon={tab === 'about' ? <Info className="h-4 w-4" /> : <Settings className="h-4 w-4" />}
      maxWidthClass={tab === 'ai' ? 'max-w-4xl' : 'max-w-xl'}
      closeLabel="关闭设置弹窗"
      closeDisabled={modalBusy}
      onClose={() => {
        if (!modalBusy) onClose();
      }}
    >
      <div role="tablist" aria-label="设置分页" className="dv-no-scrollbar flex shrink-0 items-center gap-6 overflow-x-auto border-b border-[#DCE5F2] bg-[#F7FAFE] px-5 pt-2">
        {([
          ['about', '运行信息'],
          ['ai', 'AI 接口'],
          ['mcp', 'MCP 服务'],
        ] as const).map(([key, label]) => {
          const active = tab === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              disabled={modalBusy}
              aria-selected={active}
              onClick={() => {
                if (!modalBusy) setTab(key);
              }}
              className={`relative shrink-0 whitespace-nowrap pb-2 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${
                active ? 'text-[#2563EB]' : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              {label}
              {active && <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-[#2563EB]" />}
            </button>
          );
        })}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden text-xs">
        {tab === 'about' && (
          <div className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            <div className="flex items-center gap-3.5 rounded-[8px] border border-[#DCE5F2] bg-[#F7FAFE] p-4">
              <DevDeckLogo size={46} decorative />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[15px] font-extrabold text-slate-900">DevDeck</span>
                  {info?.version && (
                    <span className="font-mono-code inline-flex h-5 items-center rounded-[4px] bg-blue-100 px-1.5 text-[11px] font-semibold text-blue-700">
                      v{info.version}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-slate-500">开发者远程服务与容器排查工作台</p>
              </div>
            </div>

            <div className="divide-y divide-[#E7EEF7] rounded-[8px] border border-[#E7EEF7] bg-white">
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <span className="shrink-0 text-slate-500">构建时间</span>
                <span className="font-mono-code text-slate-700">{loading ? '读取中…' : info?.buildTime || '-'}</span>
              </div>
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <span className="shrink-0 text-slate-500">监听地址</span>
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="font-mono-code truncate text-slate-700">
                    {info?.listenAddr || window.location.origin}
                  </span>
                  <button
                    type="button"
                    title="复制监听地址"
                    aria-label="复制监听地址"
                    onClick={() => void handleCopy('监听地址', info?.listenAddr || window.location.origin)}
                    className="-m-1 shrink-0 rounded-[4px] p-1 text-blue-600 hover:bg-blue-50 hover:text-blue-800"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <div className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                <span className="inline-flex shrink-0 items-center gap-1 text-slate-500">
                  <FolderCog className="h-3.5 w-3.5" />
                  配置目录
                </span>
                <div className="flex min-w-0 flex-1 items-start justify-end gap-1.5">
                  <span className="font-mono-code min-w-0 break-all text-right text-xs leading-5 text-slate-700">
                    {info?.dataDir || '-'}
                  </span>
                  {info?.dataDir && (
                    <button
                      type="button"
                      title="复制配置目录"
                      aria-label="复制配置目录"
                      onClick={() => void handleCopy('配置目录', info.dataDir)}
                      className="-m-0.5 shrink-0 rounded-[4px] p-1 text-blue-600 hover:bg-blue-50 hover:text-blue-800"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
              {onToggleShowFps && (
                <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-slate-500">
                    <Gauge className="h-3.5 w-3.5 text-[#2563EB]" />
                    <span>显示实时帧率 (FPS)</span>
                  </span>
                  <ToggleSwitch
                    checked={showFps}
                    onChange={onToggleShowFps}
                    ariaLabel="显示实时帧率"
                  />
                </div>
              )}
            </div>

            <div className="flex items-start gap-2 rounded-[8px] border border-blue-200/80 bg-blue-50/70 px-3 py-2 text-[11px] leading-5 text-blue-900">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-700" />
              <span>SSH 凭据与 AI Key 均以 AES-256-GCM 加密保存在本机，卸载默认保留。</span>
            </div>

            {exited && <InlineAlert tone="success" mono={false} message="后台服务正在退出，可安全关闭此窗口。" />}
          </div>

          <div className="flex shrink-0 items-center justify-between border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
            <button
              type="button"
              disabled={exiting || exited}
              onClick={() => void handleExit()}
              className="dv-btn-danger"
            >
              {exiting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />}
              {exited ? '正在退出…' : '退出 DevDeck'}
            </button>
            <button type="button" disabled={modalBusy} onClick={onClose} className="dv-btn-secondary">
              关闭
            </button>
          </div>
          </div>
        )}

        {tab === 'ai' && (
          <AISettingsPanel
            onNotify={onNotify}
            onConfirm={onConfirm}
            onClose={onClose}
            onChanged={onAIChanged}
            onBusyChange={setPanelBusy}
          />
        )}

        {tab === 'mcp' && (
          <MCPSettingsPanel
            onNotify={onNotify}
            onConfirm={onConfirm}
            onClose={onClose}
            onBusyChange={setPanelBusy}
          />
        )}
      </div>
    </Modal>
  );
}
