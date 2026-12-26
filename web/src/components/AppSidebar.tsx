import {
  Container,
  Database,
  Disc3,
  FolderOpen,
  Gauge,
  Globe,
  Layers,
  PanelLeftClose,
  PanelLeftOpen,
  Table2,
  Terminal,
  TextSearch,
  Workflow,
} from 'lucide-react';
import { m } from 'motion/react';
import type { Module } from '../types';
import Badge from './Badge';
import GradualBlur from './fx/GradualBlur';
import { useFxLevel } from './fx/useFxLevel';
import { useRef } from 'react';

interface NavItem {
  key: Module;
  label: string;
  icon: typeof Container;
}

const NAV_GROUPS: ReadonlyArray<{ title: string; items: ReadonlyArray<NavItem> }> = [
  {
    title: '概览',
    items: [{ key: 'dashboard', label: '总览', icon: Gauge }],
  },
  {
    title: '运行',
    items: [
      { key: 'containers', label: '容器', icon: Container },
      { key: 'logs', label: '日志', icon: TextSearch },
      { key: 'stacks', label: '编排', icon: Layers },
    ],
  },
  {
    title: '资源',
    items: [
      { key: 'images', label: '镜像', icon: Disc3 },
      { key: 'volumes', label: '数据卷', icon: Database },
      { key: 'networks', label: '网络', icon: Globe },
    ],
  },
  {
    title: '主机与工具',
    items: [
      { key: 'files', label: '文件', icon: FolderOpen },
      { key: 'database', label: '数据库', icon: Table2 },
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
  const { enabled } = useFxLevel();
  const navScrollRef = useRef<HTMLElement>(null);

  return (
    <aside
      aria-label="主导航"
      className={`flex shrink-0 flex-col border-r border-line bg-bg ${
        collapsed ? 'w-[60px]' : 'w-[212px]'
      }`}
    >
      <div className="relative flex min-h-0 flex-1 flex-col">
        <nav
          ref={navScrollRef}
          className="dv-no-scrollbar relative flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-2.5"
        >
        {NAV_GROUPS.map((group, idx) => (
          <div key={group.title} className={`relative z-10 space-y-0.5 ${idx > 0 ? 'mt-4' : ''}`}>
            {!collapsed && (
              <div className="px-2.5 pb-1 text-caption font-medium text-fg-3">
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
                  type="button"
                  title={collapsed ? item.label : undefined}
                  aria-label={collapsed ? item.label : undefined}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => onSelectModule(item.key)}
                  className={`group relative flex h-9 w-full items-center rounded-md text-sm transition-colors duration-150 ${
                    collapsed ? 'justify-center px-0' : 'gap-3 px-3'
                  } ${
                    active
                      ? 'font-semibold text-fg'
                      : 'font-medium text-fg-2 hover:bg-surface-2 hover:text-fg'
                  }`}
                >
                  {/* 单色精密选中药丸 + 极细中性指示条 */}
                  {active &&
                    (enabled ? (
                      <m.span
                        layoutId="dv-sidebar-active-pill"
                        transition={{ type: 'spring', stiffness: 520, damping: 40 }}
                        aria-hidden="true"
                        className="dv-sidebar-active pointer-events-none absolute inset-0 rounded-md"
                      >
                        <span
                          className={`absolute bottom-2 left-0 top-2 w-[2.5px] rounded-r-full ${
                            enabled ? 'bg-accent shadow-[0_0_8px_var(--accent)]' : 'bg-fg/80'
                          }`}
                        />
                      </m.span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className="dv-sidebar-active pointer-events-none absolute inset-0 rounded-md"
                      >
                        <span className="absolute bottom-2 left-0 top-2 w-[2.5px] rounded-r-full bg-fg/80" />
                      </span>
                    ))}

                  <Icon
                    className={`relative z-10 h-[18px] w-[18px] shrink-0 transition-transform duration-150 ${
                      active ? 'text-accent-fg' : 'text-fg-3 group-hover:scale-[1.06] group-hover:text-fg'
                    }`}
                  />
                  {!collapsed && (
                    <span className="relative z-10 min-w-0 flex-1 truncate text-left">
                      {item.label}
                    </span>
                  )}
                  {showAbnormal && !collapsed && (
                    <span key={abnormalCount} className={`relative z-10 ${enabled ? 'dv-badge-bump' : ''}`}>
                      <Badge tone="danger" mono>
                        {abnormalCount}
                      </Badge>
                    </span>
                  )}
                  {showAbnormal && collapsed && (
                    <span className="absolute right-1.5 top-1.5 z-10 h-2 w-2 rounded-full bg-danger ring-2 ring-bg" />
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </nav>
        <GradualBlur scrollRef={navScrollRef} position="both" size={24} fadeColor="var(--bg)" />
      </div>

      {/* 底部工具区 */}
      {collapsed ? (
        <div className="shrink-0 space-y-1 border-t border-line bg-bg px-2 py-2">
          <button
            type="button"
            aria-pressed={terminalOpen}
            title="SSH 终端 (Ctrl+`)"
            aria-label="打开或收起宿主机 SSH 终端"
            onClick={onToggleTerminal}
            className={`group relative flex h-8 w-full items-center justify-center rounded-md transition ${
              terminalOpen
                ? 'bg-surface text-fg shadow-xs ring-1 ring-inset ring-line'
                : 'text-fg-2 hover:bg-surface-2 hover:text-fg'
            }`}
          >
            <Terminal
              className={`h-4 w-4 shrink-0 transition-transform ${
                terminalOpen ? 'text-accent-fg' : 'text-fg-3 group-hover:scale-[1.06] group-hover:text-fg'
              }`}
            />
            {terminalSessionCount > 0 && (
              <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-success ring-2 ring-bg" />
            )}
          </button>
          <button
            type="button"
            onClick={onToggleCollapsed}
            title="展开侧边栏"
            aria-label="展开侧边栏"
            className="flex h-8 w-full items-center justify-center rounded-md text-fg-3 transition hover:bg-surface-2 hover:text-fg"
          >
            <PanelLeftOpen className="h-4 w-4 shrink-0" />
          </button>
        </div>
      ) : (
        <div className="flex h-[var(--dv-footer-h)] shrink-0 items-center gap-1 border-t border-line bg-bg px-2">
          <button
            type="button"
            aria-pressed={terminalOpen}
            title="打开 / 收起宿主机 SSH 终端 (Ctrl+`)"
            aria-label="打开或收起宿主机 SSH 终端"
            onClick={onToggleTerminal}
            className={`group flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-md px-3 text-sm transition ${
              terminalOpen
                ? 'dv-sidebar-active font-semibold text-fg'
                : 'font-medium text-fg-2 hover:bg-surface-2 hover:text-fg'
            }`}
          >
            <Terminal
              className={`h-[18px] w-[18px] shrink-0 transition-transform ${
                terminalOpen ? 'text-fg' : 'text-fg-3 group-hover:scale-[1.06] group-hover:text-fg'
              }`}
            />
            <span className="min-w-0 flex-1 truncate text-left">SSH 终端</span>
            {terminalSessionCount > 0 && (
              <span key={terminalSessionCount} className={enabled ? 'dv-badge-bump' : ''}>
                <Badge tone="success" dot mono>
                  {terminalSessionCount}
                </Badge>
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={onToggleCollapsed}
            title="收起导航"
            aria-label="收起导航"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-fg-3 transition hover:bg-surface-2 hover:text-fg"
          >
            <PanelLeftClose className="h-4 w-4 shrink-0" />
          </button>
        </div>
      )}
    </aside>
  );
}
