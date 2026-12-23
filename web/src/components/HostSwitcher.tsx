import { forwardRef, useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Laptop, Plus, Server, ServerCog } from 'lucide-react';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { ServerView } from '../types';

interface Props {
  activeServerId: string;
  localId: string;
  servers: ServerView[];
  connected: boolean;
  connecting: boolean;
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
  onSelect: () => void;
}

const HostMenuItem = forwardRef<HTMLButtonElement, HostMenuItemProps>(function HostMenuItem(
  { icon: Icon, title, subtitle, monoSubtitle = false, selected, onSelect },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      role="menuitem"
      onClick={onSelect}
      className={`flex w-full items-center justify-between gap-2.5 rounded-[8px] px-2.5 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/35 ${
        selected ? 'bg-blue-50/90 text-slate-900' : 'text-slate-700 hover:bg-slate-50'
      }`}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <div
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] ${
            selected ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-500'
          }`}
        >
          <Icon className="h-3.5 w-3.5" />
        </div>
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold">{title}</div>
          <div className={`truncate text-slate-500 ${monoSubtitle ? 'font-mono-code text-[11px]' : 'text-[11px]'}`}>
            {subtitle}
          </div>
        </div>
      </div>
      {selected && <Check className="h-3.5 w-3.5 shrink-0 text-blue-700" />}
    </button>
  );
});

export default function HostSwitcher({
  activeServerId,
  localId,
  servers,
  connected,
  connecting,
  onSelect,
  onAddServer,
  onManageServers,
}: Props) {
  const [open, setOpen] = useState(false);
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
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      const items = itemRefs.current.filter((el): el is HTMLButtonElement => el !== null);
      if (items.length === 0) return;
      const target = initialFocusLastRef.current ? items[items.length - 1] : items[0];
      target.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const isLocal = activeServerId === localId;
  const activeServer = isLocal ? null : servers.find((s) => s.id === activeServerId) ?? null;
  const activeLabel = isLocal ? '本机 Docker' : activeServer?.name ?? '未知主机';
  const dotColor = connecting
    ? 'bg-blue-500 dv-pulse'
    : connected
      ? 'bg-emerald-500'
      : 'bg-slate-300';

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
        className={`flex h-8 max-w-[172px] items-center gap-2 rounded-[8px] border px-2.5 text-[13px] font-semibold transition ${
          open
            ? 'border-blue-300 bg-blue-50/70 text-slate-900'
            : 'border-transparent bg-slate-100/80 text-slate-800 hover:border-[#DCE5F2] hover:bg-white'
        }`}
      >
        <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
        <span className="truncate">{activeLabel}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${
            open ? 'rotate-180 text-blue-600' : ''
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
          className="dv-rise-in absolute left-0 top-[calc(100%+6px)] z-50 w-[280px] overflow-hidden rounded-[8px] border border-[#D4E2F4] bg-white shadow-xl shadow-blue-500/10"
        >
          <div className="max-h-[320px] overflow-y-auto p-1.5">
            <div className="px-2.5 pb-1 pt-1 text-[11px] font-semibold text-slate-500">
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
              onSelect={() => {
                onSelect(localId);
                setOpen(false);
              }}
            />

            <div className="mt-2 px-2.5 pb-1 text-[11px] font-semibold text-slate-500">
              远程 SSH 主机 ({servers.length})
            </div>

            {servers.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-xs text-slate-400">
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
                    onSelect={() => {
                      onSelect(srv.id);
                      setOpen(false);
                    }}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 border-t border-[#E7EEF7] bg-[#F8FAFD] p-1.5">
            <button
              ref={(el) => {
                itemRefs.current[servers.length + 1] = el;
              }}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onAddServer();
              }}
              className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-[6px] text-xs font-semibold text-blue-700 transition hover:bg-blue-50"
            >
              <Plus className="h-3.5 w-3.5" />
              新增主机
            </button>
            <div className="h-4 w-px bg-[#DCE5F2]" />
            <button
              ref={(el) => {
                itemRefs.current[servers.length + 2] = el;
              }}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onManageServers();
              }}
              className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-[6px] text-xs font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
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
