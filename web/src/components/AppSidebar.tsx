import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Container,
  FolderOpen,
  HardDrive,
  Layers,
  LayoutDashboard,
  Network,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Terminal,
  Workflow,
} from 'lucide-react';
import type { Module } from '../types';

interface NavItem {
  key: Module;
  label: string;
  icon: typeof Container;
}

const NAV_GROUPS: ReadonlyArray<{ title: string; items: ReadonlyArray<NavItem> }> = [
  {
    title: '概览',
    items: [{ key: 'dashboard', label: '总览', icon: LayoutDashboard }],
  },
  {
    title: '运行',
    items: [
      { key: 'containers', label: '容器', icon: Container },
      { key: 'logs', label: '日志', icon: ScrollText },
      { key: 'stacks', label: '编排', icon: Layers },
    ],
  },
  {
    title: '资源',
    items: [
      { key: 'images', label: '镜像', icon: Package },
      { key: 'volumes', label: '数据卷', icon: HardDrive },
      { key: 'networks', label: '网络', icon: Network },
    ],
  },
  {
    title: '主机与工具',
    items: [
      { key: 'files', label: '文件', icon: FolderOpen },
      { key: 'workflows', label: '工作流', icon: Workflow },
    ],
  },
];

interface Props {
  activeModule: Module;
  collapsed: boolean;
  abnormalCount: number;
  terminalOpen: boolean;
  terminalSessionCount: number;
  onSelectModule: (m: Module) => void;
  onToggleTerminal: () => void;
  onToggleCollapsed: () => void;
}

export default function AppSidebar({
  activeModule,
  collapsed,
  abnormalCount,
  terminalOpen,
  terminalSessionCount,
  onSelectModule,
  onToggleTerminal,
  onToggleCollapsed,
}: Props) {
  const navRef = useRef<HTMLElement>(null);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicator, setIndicator] = useState<{ top: number; height: number; ready: boolean }>({
    top: 0,
    height: 0,
    ready: false,
  });

  const measure = () => {
    const nav = navRef.current;
    const btn = itemRefs.current[activeModule];
    if (!nav || !btn) return;
    const navRect = nav.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const top = Math.round((btnRect.top - navRect.top + nav.scrollTop) * 10) / 10;
    const height = Math.round(btnRect.height * 10) / 10;
    setIndicator((prev) =>
      prev.ready && prev.top === top && prev.height === height
        ? prev
        : { top, height, ready: true },
    );
  };

  useLayoutEffect(() => {
    measure();
  }, [activeModule, collapsed]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const ro = new ResizeObserver(measure);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [activeModule, collapsed]);

  return (
    <aside
      aria-label="主导航"
      className={`flex shrink-0 flex-col border-r border-[#D4E2F4] bg-[#F7FAFE] transition-[width] duration-150 ${
        collapsed ? 'w-[52px]' : 'w-[176px]'
      }`}
    >
      <nav
        ref={navRef}
        className="dv-no-scrollbar relative flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-2.5"
      >
        {/* 借鉴 React Bits AnimatedList：单枚 GPU translate3d 滑动激活背景与左侧指示条 */}
        {indicator.ready && (
          <div
            aria-hidden="true"
            style={{
              height: `${indicator.height}px`,
              transform: `translate3d(0, ${indicator.top}px, 0)`,
            }}
            className="pointer-events-none absolute left-2 right-2 top-0 rounded-[6px] bg-blue-50 ring-1 ring-inset ring-blue-200/80 transition-[transform,height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
          >
            <span className="absolute bottom-1.5 left-0 top-1.5 w-[2.5px] rounded-r bg-[#2563EB]" />
          </div>
        )}

        {NAV_GROUPS.map((group) => (
          <div key={group.title} className="relative z-10 space-y-0.5">
            {!collapsed && (
              <div className="px-2 pb-1 text-[10px] font-semibold tracking-wider text-slate-400">
                {group.title}
              </div>
            )}
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = activeModule === item.key;
              const showAbnormal = item.key === 'containers' && abnormalCount > 0;
              return (
                <button
                  key={item.key}
                  ref={(el) => {
                    itemRefs.current[item.key] = el;
                  }}
                  type="button"
                  title={collapsed ? item.label : undefined}
                  aria-label={collapsed ? item.label : undefined}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => onSelectModule(item.key)}
                  className={`relative flex h-8 w-full items-center rounded-[6px] text-[12px] font-semibold transition-colors duration-150 ${
                    collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                  } ${
                    active
                      ? 'text-[#2563EB]'
                      : 'text-slate-600 hover:bg-white/80 hover:text-slate-900'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  {!collapsed && <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>}
                  {showAbnormal && !collapsed && (
                    <span className="font-mono-code inline-flex h-[18px] shrink-0 items-center rounded-[4px] bg-rose-50 px-1.5 text-[11px] font-bold text-rose-600 ring-1 ring-inset ring-rose-200/70">
                      {abnormalCount}
                    </span>
                  )}
                  {showAbnormal && collapsed && (
                    <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-[#F7FAFE]" />
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      {/* 底部工具区：与上方导航同尺度的 32px 按钮，保证点击舒适度 */}
      {collapsed ? (
        <div className="shrink-0 space-y-1 border-t border-[#D4E2F4] bg-[#F7FAFE] px-2 py-2">
          <button
            type="button"
            aria-pressed={terminalOpen}
            title="SSH 终端 (Ctrl+`)"
            aria-label="打开或收起宿主机 SSH 终端"
            onClick={onToggleTerminal}
            className={`relative flex h-8 w-full items-center justify-center rounded-[6px] transition ${
              terminalOpen
                ? 'bg-blue-50 text-[#2563EB] ring-1 ring-inset ring-blue-200/90'
                : 'text-slate-600 hover:bg-white hover:text-slate-900'
            }`}
          >
            <Terminal className="h-4 w-4 shrink-0" />
            {terminalSessionCount > 0 && (
              <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-emerald-500 ring-2 ring-[#F7FAFE]" />
            )}
          </button>
          <button
            type="button"
            onClick={onToggleCollapsed}
            title="展开侧边栏"
            aria-label="展开侧边栏"
            className="flex h-8 w-full items-center justify-center rounded-[6px] text-slate-400 transition hover:bg-white hover:text-slate-700"
          >
            <PanelLeftOpen className="h-4 w-4 shrink-0" />
          </button>
        </div>
      ) : (
        <div className="flex h-[var(--dv-footer-h)] shrink-0 items-center gap-1 border-t border-[#D4E2F4] bg-[#F7FAFE] px-2">
          <button
            type="button"
            aria-pressed={terminalOpen}
            title="打开 / 收起宿主机 SSH 终端 (Ctrl+`)"
            aria-label="打开或收起宿主机 SSH 终端"
            onClick={onToggleTerminal}
            className={`flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-[6px] px-2 text-xs font-semibold transition ${
              terminalOpen
                ? 'bg-blue-50 text-[#2563EB] ring-1 ring-inset ring-blue-200/90'
                : 'text-slate-600 hover:bg-white hover:text-slate-900'
            }`}
          >
            <Terminal className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left">SSH 终端</span>
            {terminalSessionCount > 0 && (
              <span className="font-mono-code inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[4px] bg-emerald-50 px-1 text-[10px] font-semibold leading-none text-emerald-700 ring-1 ring-inset ring-emerald-200/80">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                {terminalSessionCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={onToggleCollapsed}
            title="收起导航"
            aria-label="收起导航"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-slate-400 transition hover:bg-white hover:text-slate-700"
          >
            <PanelLeftClose className="h-4 w-4 shrink-0" />
          </button>
        </div>
      )}
    </aside>
  );
}
