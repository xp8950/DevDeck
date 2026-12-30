import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  FolderCog,
  Gauge,
  Loader2,
  Monitor,
  Moon,
  Power,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
} from 'lucide-react';
import { api } from '../api';
import type { FxLevel } from '../fxLevel';
import { useSlidingTabIndicator } from '../hooks/useSlidingTabIndicator';
import { PET_ROSTER, type PetPrefs, type PetSelection } from '../petConfig';
import type { ThemePreference } from '../theme';
import type { ConfirmFn, HealthInfo, NotifyFn, SettingsTab } from '../types';
import { errorMessage } from '../utils';
import AISettingsPanel from './AISettingsPanel';
import Badge from './Badge';
import CopyIconButton from './CopyIconButton';
import DevDeckLogo from './DevDeckLogo';
import DecryptedText from './fx/DecryptedText';
import { useFxLevel } from './fx/useFxLevel';
import InlineAlert from './InlineAlert';
import MCPSettingsPanel from './MCPSettingsPanel';
import Modal from './Modal';
import SegmentedControl from './SegmentedControl';
import Select from './Select';
import ToggleSwitch from './ToggleSwitch';

const DitherVeil = lazy(() => import('./fx/DitherVeil'));

interface Props {
  open: boolean;
  initialTab?: SettingsTab;
  showFps?: boolean;
  onToggleShowFps?: (next: boolean) => void;
  themePreference?: ThemePreference;
  onChangeThemePreference?: (next: ThemePreference, origin?: { x: number; y: number }) => void;
  fxLevel?: FxLevel;
  onChangeFxLevel?: (next: FxLevel) => void;
  petPrefs?: PetPrefs;
  onChangePetPrefs?: (next: PetPrefs) => void;
  closeToTray?: boolean;
  onChangeCloseToTray?: (next: boolean) => void;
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
  themePreference = 'light',
  onChangeThemePreference,
  fxLevel = 'calm',
  onChangeFxLevel,
  petPrefs,
  onChangePetPrefs,
  closeToTray,
  onChangeCloseToTray,
  onClose,
  onNotify,
  onConfirm,
  onAIChanged,
}: Props) {
  const { reducedMotion } = useFxLevel();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [info, setInfo] = useState<HealthInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [exited, setExited] = useState(false);
  const [panelBusy, setPanelBusy] = useState(false);
  const {
    containerRef: tabsRef,
    setTabRef,
    indicator: tabIndicator,
    animate: animateTabs,
  } = useSlidingTabIndicator<SettingsTab>(tab, [open]);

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

  const lastThemeClickRef = useRef<{ x: number; y: number } | undefined>(undefined);

  const handleThemePick = (next: ThemePreference) => {
    if (!onChangeThemePreference) return;
    onChangeThemePreference(next, lastThemeClickRef.current);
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
      subtitle="运行环境、外观主题、界面特效、AI 解读接口与只读 MCP 服务"
      icon={<Settings className="h-4 w-4" />}
      maxWidthClass="max-w-4xl"
      closeLabel="关闭设置弹窗"
      closeDisabled={modalBusy}
      onClose={() => {
        if (!modalBusy) onClose();
      }}
    >
      <div
        ref={tabsRef}
        role="tablist"
        aria-label="设置分页"
        className="dv-no-scrollbar relative flex shrink-0 items-center gap-6 overflow-x-auto border-b border-line bg-surface-2 px-5 pt-2"
      >
        {([
          ['about', '运行信息与外观'],
          ['ai', 'AI 接口'],
          ['mcp', 'MCP 服务'],
        ] as const).map(([key, label]) => {
          const active = tab === key;
          return (
            <button
              key={key}
              ref={setTabRef(key)}
              type="button"
              role="tab"
              disabled={modalBusy}
              aria-selected={active}
              onClick={() => {
                if (!modalBusy) setTab(key);
              }}
              className={`relative shrink-0 whitespace-nowrap pb-2.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                active ? 'font-semibold text-accent-fg' : 'text-fg-2 hover:text-fg'
              }`}
            >
              {label}
            </button>
          );
        })}
        {tabIndicator.ready && (
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-accent ${
              animateTabs ? 'transition-[transform,width] duration-200 ease-[var(--ease-out)]' : ''
            }`}
            style={{
              width: `${tabIndicator.width}px`,
              transform: `translate3d(${tabIndicator.left}px, 0, 0)`,
            }}
          />
        )}
      </div>

      <div className="flex h-[min(620px,82vh)] min-h-0 flex-col overflow-hidden text-sm">
        {tab === 'about' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
              {/* 品牌头图卡（仅弹窗打开时挂载 DitherVeil） */}
              <div className="overflow-hidden rounded-lg border border-line bg-surface">
                <div className="relative flex h-[144px] items-center justify-center overflow-hidden border-b border-line bg-sunken">
                  <Suspense fallback={null}>
                    <DitherVeil active={open && tab === 'about'} />
                  </Suspense>
                  <div className="relative z-10 flex items-center gap-3 rounded-md border border-line/70 bg-surface/75 px-4 py-2.5 shadow-sm backdrop-blur-md">
                    <DevDeckLogo size={38} decorative />
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-lg font-semibold text-fg">
                          <DecryptedText text="DevDeck" animateOnHover />
                        </span>
                        {info?.version && (
                          <Badge tone="accent" mono>
                            v{info.version}
                          </Badge>
                        )}
                      </div>
                      <p className="text-caption text-fg-2">开发者远程服务与容器排查工作台</p>
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-2 px-4 py-2 text-xs text-fg-3">
                  <span>轻量级本地控制台 · Docker / SSH / DB / AI 排障一体</span>
                  {info?.buildTime && (
                    <span className="font-mono-code">构建于 {info.buildTime}</span>
                  )}
                </div>
              </div>

              {/* 外观、特效、桌宠与托盘偏好 */}
              <div className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
                {onChangeThemePreference && (
                  <div
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    onClickCapture={(e) => {
                      const target = e.target as HTMLElement;
                      if (target.closest('button')) {
                        lastThemeClickRef.current = { x: e.clientX, y: e.clientY };
                      }
                    }}
                  >
                    <div>
                      <div className="text-sm font-medium text-fg">外观主题</div>
                      <div className="mt-0.5 text-xs text-fg-3">
                        选择浅色、暗色或自动跟随系统主题设置
                      </div>
                    </div>
                    <SegmentedControl<ThemePreference>
                      size="sm"
                      ariaLabel="切换界面外观主题"
                      value={themePreference}
                      onChange={handleThemePick}
                      options={[
                        {
                          value: 'light',
                          label: (
                            <span className="inline-flex items-center gap-1.5">
                              <Sun className="h-3.5 w-3.5" />
                              浅色
                            </span>
                          ),
                        },
                        {
                          value: 'dark',
                          label: (
                            <span className="inline-flex items-center gap-1.5">
                              <Moon className="h-3.5 w-3.5" />
                              暗色
                            </span>
                          ),
                        },
                        {
                          value: 'system',
                          label: (
                            <span className="inline-flex items-center gap-1.5">
                              <Monitor className="h-3.5 w-3.5" />
                              跟随系统
                            </span>
                          ),
                        },
                      ]}
                    />
                  </div>
                )}

                {onChangeFxLevel && (
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 text-sm font-medium text-fg">
                          <Sparkles className="h-3.5 w-3.5 text-accent-fg" />
                          界面特效
                        </span>
                        {reducedMotion && (
                          <Badge tone="warning">系统已开启减少动态效果</Badge>
                        )}
                      </div>
                      <div className="mt-0.5 text-xs text-fg-3">
                        克制保留信息型动效；沉浸额外开启极光 Hero、玻璃顶栏与品牌头图
                      </div>
                    </div>
                    <SegmentedControl<FxLevel>
                      size="sm"
                      ariaLabel="切换界面特效强度"
                      value={fxLevel}
                      onChange={onChangeFxLevel}
                      options={[
                        { value: 'off', label: '关闭' },
                        { value: 'calm', label: '克制' },
                        { value: 'vivid', label: '沉浸' },
                      ]}
                    />
                  </div>
                )}

                {petPrefs && onChangePetPrefs && (
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 text-sm font-medium text-fg">
                          桌面宠物
                        </span>
                        <Badge tone="neutral">8 位 AI 娘</Badge>
                      </div>
                      <div className="mt-0.5 text-xs text-fg-3">
                        默认跟随当前 AI 供应商切换，支持 10 帧眨眼/四步交替散步、操作防打扰避让、拎起互动与异常容器提醒
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {petPrefs.enabled && (
                        <Select
                          size="xs"
                          align="right"
                          ariaLabel="选择桌面宠物角色"
                          value={petPrefs.selection}
                          onChange={(v) =>
                            onChangePetPrefs({ ...petPrefs, selection: v as PetSelection })
                          }
                          options={[
                            { value: 'auto', label: '跟随当前 AI' },
                            ...PET_ROSTER.map((p) => ({
                              value: p.id,
                              label: `${p.id} · ${p.alias}`,
                            })),
                          ]}
                        />
                      )}
                      <ToggleSwitch
                        checked={petPrefs.enabled}
                        onChange={(enabled) => onChangePetPrefs({ ...petPrefs, enabled })}
                        ariaLabel="开启桌面宠物"
                      />
                    </div>
                  </div>
                )}

                {onChangeCloseToTray && (
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div>
                      <div className="text-sm font-medium text-fg">关闭窗口时驻留系统托盘</div>
                      <div className="mt-0.5 text-xs text-fg-3">
                        保持后台端口转发、文件传输与定时巡检不断连，右键托盘图标可退出
                      </div>
                    </div>
                    <ToggleSwitch
                      checked={Boolean(closeToTray)}
                      onChange={onChangeCloseToTray}
                      ariaLabel="关闭窗口时驻留系统托盘"
                    />
                  </div>
                )}
              </div>

              <div className="divide-y divide-line rounded-lg border border-line bg-surface">
                <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
                  <span className="shrink-0 text-fg-3">构建时间</span>
                  <span className="font-mono-code text-fg-2">
                    {loading ? '读取中…' : info?.buildTime || '-'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
                  <span className="shrink-0 text-fg-3">监听地址</span>
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="font-mono-code truncate text-fg-2">
                      {info?.listenAddr || window.location.origin}
                    </span>
                    <CopyIconButton
                      value={info?.listenAddr || window.location.origin}
                      label="监听地址"
                      onNotify={onNotify}
                      size="xs"
                    />
                  </div>
                </div>
                <div className="flex items-start justify-between gap-3 px-4 py-2.5 text-xs">
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-fg-3">
                    <FolderCog className="h-3.5 w-3.5" />
                    配置目录
                  </span>
                  <div className="flex min-w-0 flex-1 items-start justify-end gap-1.5">
                    <span className="font-mono-code min-w-0 break-all text-right text-xs leading-5 text-fg-2">
                      {info?.dataDir || '-'}
                    </span>
                    {info?.dataDir && (
                      <CopyIconButton
                        value={info.dataDir}
                        label="配置目录"
                        onNotify={onNotify}
                        size="xs"
                      />
                    )}
                  </div>
                </div>
                {onToggleShowFps && (
                  <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-fg-2">
                      <Gauge className="h-3.5 w-3.5 text-fg-3" />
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

              <div className="flex items-start gap-2 rounded-lg border border-line bg-surface-2 px-3.5 py-2.5 text-xs leading-5 text-fg-2">
                <ShieldCheck className="mt-[3px] h-4 w-4 shrink-0 text-success-fg" />
                <span>SSH、数据库凭据与 AI Key 均以 AES-256-GCM 加密保存在本机，卸载默认保留。</span>
              </div>

              {exited && <InlineAlert tone="success" mono={false} message="后台服务正在退出，可安全关闭此窗口。" />}
            </div>

            <div className="flex shrink-0 items-center justify-between border-t border-line bg-surface-2 px-5 py-3">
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
