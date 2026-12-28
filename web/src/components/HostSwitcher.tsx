import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Laptop, Plus, Server, ServerCog } from 'lucide-react';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { ServerView } from '../types';
import DecryptedText from './fx/DecryptedText';
import SignalOrb, { type SignalTone } from './fx/SignalOrb';
import { useFxLevel } from './fx/useFxLevel';

interface Props {
  activeServerId: string;
  localId: string;
  servers: ServerView[];
  serversLoaded?: boolean;
  connected: boolean;
  connecting: boolean;
  hasError?: boolean;
  onSelect: (id: string) => void;
  onAddServer: () => void;
  onManageServers: () => void;
}

interface HostMenuItemProps {
  icon: typeof Server;
  title: string;
  subtitle: string;
  monoSubtitle?: boolean;
  selected: boolean;
  fxEnabled: boolean;
  onHover: () => void;
  onSelect: () => void;
}

const HostMenuItem = forwardRef<HTMLButtonElement, HostMenuItemProps>(function HostMenuItem(
  { icon: Icon, title, subtitle, monoSubtitle = false, selected, fxEnabled, onHover, onSelect },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      role="menuitem"
      onMouseEnter={onHover}
      onFocus={onHover}
      onClick={onSelect}
      className={`relative z-10 flex w-full items-center justify-between gap-2.5 rounded-sm px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring ${
        selected
          ? 'bg-accent-soft text-fg'
          : fxEnabled
            ? 'text-fg-2 hover:text-fg'
            : 'text-fg-2 hover:bg-surface-2 hover:text-fg'
      }`}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <div
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-sm border ${
            selected
              ? 'border-accent-solid bg-accent-solid text-white'
              : 'border-line bg-surface-2 text-fg-3'
          }`}
        >
          <Icon className="h-3.5 w-3.5" />
        </div>
        <div className="min-w-0">
          <div className={`truncate text-sm ${selected ? 'font-semibold text-fg' : 'font-medium text-fg'}`}>
            {title}
          </div>
          <div
            className={`truncate text-fg-3 ${
              monoSubtitle ? 'font-mono-code text-caption' : 'text-caption'
            }`}
          >
            {subtitle}
          </div>
        </div>
      </div>
      {selected && <Check className="h-3.5 w-3.5 shrink-0 text-accent-fg" />}
    </button>
  );
});

export default function HostSwitcher({
  activeServerId,
  localId,
  servers,
  serversLoaded = true,
  connected,
  connecting,
  hasError = false,
  onSelect,
  onAddServer,
  onManageServers,
}: Props) {
  const { enabled } = useFxLevel();
  const [open, setOpen] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [glide, setGlide] = useState<{
    top: number;
    height: number;
    visible: boolean;
    animate: boolean;
  }>({
    top: 0,
    height: 0,
    visible: false,
    animate: false,
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const initialFocusLastRef = useRef(false);

  const close = useCallback(() => setOpen(false), []);
  const closeAndRestoreFocus = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);
  useEscapeKey(open, closeAndRestoreFocus);
  useClickOutside(rootRef, open, close);

  useEffect(() => {
    if (!open) {
      setHoverIdx(null);
      return;
    }
    const raf = requestAnimationFrame(() => {
      const items = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null);
      if (items.length === 0) return;
      const target = initialFocusLastRef.current ? items[items.length - 1] : items[0];
      target.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !enabled || hoverIdx === null) {
      setGlide((prev) => (prev.visible ? { ...prev, visible: false, animate: false } : prev));
      return;
    }
    const el = itemRefs.current[hoverIdx];
    if (!el) {
      setGlide((prev) => (prev.visible ? { ...prev, visible: false, animate: false } : prev));
      return;
    }
    const top = el.offsetTop;
    const height = el.offsetHeight;
    setGlide((prev) =>
      prev.visible && prev.top === top && prev.height === height
        ? prev
        : { top, height, visible: true, animate: prev.visible },
    );
  }, [open, enabled, hoverIdx, servers.length]);

  const isLocal = activeServerId === localId;
  const activeServer = isLocal ? null : servers.find((s) => s.id === activeServerId) ?? null;
  const activeLabel = isLocal
    ? '本机 Docker'
    : activeServer?.name ?? (!serversLoaded ? '加载主机…' : '未知主机');
  const activeAddr = isLocal
    ? 'local'
    : activeServer
      ? `${activeServer.host}:${activeServer.port}`
      : '';

  const orbTone: SignalTone = connecting
    ? 'accent'
    : connected
      ? 'success'
      : hasError
        ? 'danger'
        : 'neutral';

  itemRefs.current.length = servers.length + 3;

  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={(e) => {
        if (open && !rootRef.current?.contains(e.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`切换主机，当前为 ${activeLabel}`}
        onClick={() => {
          initialFocusLastRef.current = false;
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            initialFocusLastRef.current = e.key === 'ArrowUp';
            setOpen(true);
          }
        }}
        className={`flex h-9 max-w-[260px] items-center gap-2 rounded-full border px-3.5 text-sm transition lg:max-w-[320px] ${
          open
            ? 'border-line-strong bg-surface text-fg shadow-xs'
            : 'border-line bg-surface-2 text-fg hover:border-line-strong hover:bg-surface'
        }`}
      >
        <SignalOrb tone={orbTone} active={connecting || connected} size="sm" />
        <span className="truncate font-semibold leading-none text-fg">
          {enabled ? <DecryptedText text={activeLabel} durationMs={300} /> : activeLabel}
        </span>
        {activeAddr && (
          <span className="font-mono-code hidden max-w-[136px] truncate text-caption leading-none text-fg-3 md:inline">
            {activeAddr}
          </span>
        )}
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-fg-3 transition-transform duration-150 ${
            open ? 'rotate-180 text-fg' : ''
          }`}
        />
      </button>

      {open && (
        <div
          tabIndex={-1}
          role="menu"
          aria-label="主机列表"
          onKeyDown={(e) => {
            const items = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null);
            if (items.length === 0) return;
            const cur = items.findIndex((el) => el === document.activeElement);
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              items[(cur + 1) % items.length]?.focus();
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              items[(cur - 1 + items.length) % items.length]?.focus();
            } else if (e.key === 'Home') {
              e.preventDefault();
              items[0]?.focus();
            } else if (e.key === 'End') {
              e.preventDefault();
              items[items.length - 1]?.focus();
            } else if (e.key === 'Tab') {
              setOpen(false);
            }
          }}
          className="dv-rise-in dv-glass-surface absolute left-0 top-[calc(100%+6px)] z-50 w-[296px] overflow-hidden rounded-lg border border-line shadow-lg"
        >
          <div
            onMouseLeave={() => setHoverIdx(null)}
            className="relative max-h-[320px] overflow-y-auto p-1"
          >
            {/* Glide Select：跟随悬停与焦点平滑滑移的浅色高亮条 */}
            {enabled && (
              <span
                aria-hidden="true"
                style={{
                  height: `${glide.height}px`,
                  transform: `translate3d(0, ${glide.top}px, 0)`,
                  opacity: glide.visible ? 1 : 0,
                }}
                className={`pointer-events-none absolute inset-x-1 top-0 rounded-sm bg-surface-2 ring-1 ring-inset ring-line/60 motion-reduce:transition-none ${
                  glide.animate
                    ? 'transition-[transform,height,opacity] duration-150 ease-[var(--ease-out)]'
                    : 'transition-opacity duration-150 ease-[var(--ease-out)]'
                }`}
              />
            )}
            <div className="relative z-10 px-2.5 pb-1 pt-1.5 text-caption font-medium text-fg-3">
              本机环境
            </div>
            <HostMenuItem
              ref={(el) => {
                itemRefs.current[0] = el;
              }}
              icon={Laptop}
              title="本机 Docker"
              subtitle="本机 Docker 引擎"
              selected={isLocal}
              fxEnabled={enabled}
              onHover={() => setHoverIdx(0)}
              onSelect={() => {
                onSelect(localId);
                setOpen(false);
              }}
            />

            <div className="relative z-10 mt-2 px-2.5 pb-1 text-caption font-medium text-fg-3">
              远程 SSH 主机 ({servers.length})
            </div>

            {servers.length === 0 ? (
              <div className="px-2.5 py-4 text-center text-xs text-fg-3">
                暂未添加远程主机
              </div>
            ) : (
              <div className="space-y-0.5">
                {servers.map((srv, idx) => (
                  <HostMenuItem
                    key={srv.id}
                    ref={(el) => {
                      itemRefs.current[idx + 1] = el;
                    }}
                    icon={Server}
                    title={srv.name}
                    subtitle={`${srv.user}@${srv.host}:${srv.port}`}
                    monoSubtitle
                    selected={activeServerId === srv.id}
                    fxEnabled={enabled}
                    onHover={() => setHoverIdx(idx + 1)}
                    onSelect={() => {
                      onSelect(srv.id);
                      setOpen(false);
                    }}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 border-t border-line bg-surface-2 p-1">
            <button
              ref={(el) => {
                itemRefs.current[servers.length + 1] = el;
              }}
              type="button"
              role="menuitem"
              onFocus={() => setHoverIdx(null)}
              onClick={() => {
                setOpen(false);
                onAddServer();
              }}
              className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-sm text-xs font-medium text-accent-fg transition hover:bg-accent-soft"
            >
              <Plus className="h-3.5 w-3.5" />
              新增主机
            </button>
            <div className="h-4 w-px bg-line" />
            <button
              ref={(el) => {
                itemRefs.current[servers.length + 2] = el;
              }}
              type="button"
              role="menuitem"
              onFocus={() => setHoverIdx(null)}
              onClick={() => {
                setOpen(false);
                onManageServers();
              }}
              className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-sm text-xs font-medium text-fg-2 transition hover:bg-surface hover:text-fg"
            >
              <ServerCog className="h-3.5 w-3.5" />
              管理主机
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
