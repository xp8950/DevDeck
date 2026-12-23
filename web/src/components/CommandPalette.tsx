import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Container,
  FolderOpen,
  HardDrive,
  Layers,
  LayoutDashboard,
  Network,
  Package,
  Plus,
  ScrollText,
  Search,
  Server,
  Settings,
  Sparkles,
  SquareTerminal,
  Terminal,
  Workflow,
} from 'lucide-react';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { ContainerSummary, Module, ServerView, SettingsTab, Tab } from '../types';

type GroupKey = '主机' | '常用' | '页面' | '容器' | '设置';

interface CommandItem {
  id: string;
  group: GroupKey;
  label: string;
  keywords?: string;
  meta?: string;
  shortcut?: string;
  icon: typeof Container;
  searchOnly?: boolean;
  action: () => void;
}

interface Props {
  open: boolean;
  connected: boolean;
  activeServerId: string;
  servers: ServerView[];
  containers: ContainerSummary[];
  onClose: () => void;
  onNavigateModule: (m: Module) => void;
  onSelectServer: (id: string) => void;
  onOpenContainer: (id: string, tab: Tab) => void;
  onOpenServersModal: () => void;
  onOpenCreateContainer: () => void;
  onOpenSettings: (tab: SettingsTab) => void;
  onToggleHostTerminal: () => void;
}

const GROUP_ORDER: ReadonlyArray<GroupKey> = ['主机', '常用', '容器', '页面', '设置'];

export default function CommandPalette({
  open,
  connected,
  activeServerId,
  servers,
  containers,
  onClose,
  onNavigateModule,
  onSelectServer,
  onOpenContainer,
  onOpenServersModal,
  onOpenCreateContainer,
  onOpenSettings,
  onToggleHostTerminal,
}: Props) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const prevActiveRef = useRef<HTMLElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [highlight, setHighlight] = useState<{ top: number; height: number; ready: boolean }>({
    top: 0,
    height: 0,
    ready: false,
  });

  useEffect(() => {
    if (!open) return;
    prevActiveRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery('');
    setActiveIdx(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => {
      window.clearTimeout(timer);
      const prev = prevActiveRef.current;
      prevActiveRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    if (!open) return [];
    const out: CommandItem[] = [];

    for (const s of servers) {
      out.push({
        id: `srv-${s.id}`,
        group: '主机',
        label: s.name,
        keywords: `${s.user} ${s.host} ssh`,
        meta: s.id === activeServerId ? '当前' : `${s.user}@${s.host}`,
        icon: Server,
        action: () => onSelectServer(s.id),
      });
    }
    if (activeServerId !== 'local' || servers.length === 0) {
      out.push({
        id: 'srv-local',
        group: '主机',
        label: '本机 Docker',
        keywords: 'local',
        meta: activeServerId === 'local' ? '当前' : undefined,
        icon: Server,
        searchOnly: activeServerId === 'local',
        action: () => onSelectServer('local'),
      });
    }

    out.push(
      {
        id: 'act-host-term',
        group: '常用',
        label: 'SSH 终端',
        keywords: 'terminal shell 命令行',
        shortcut: 'Ctrl+`',
        icon: Terminal,
        action: onToggleHostTerminal,
      },
      ...(connected
        ? [
            {
              id: 'act-new-ctr',
              group: '常用' as const,
              label: '新建容器',
              keywords: 'create container',
              icon: Plus,
              action: onOpenCreateContainer,
            },
          ]
        : []),
      {
        id: 'act-add-host',
        group: '常用',
        label: '管理主机',
        keywords: '添加 ssh server host',
        icon: Server,
        action: onOpenServersModal,
      },
    );

    const pages: Array<{ key: Module; label: string; keywords: string; icon: typeof Container }> = [
      { key: 'dashboard', label: '总览', keywords: 'dashboard 仪表盘', icon: LayoutDashboard },
      { key: 'containers', label: '容器', keywords: 'containers docker', icon: Container },
      { key: 'logs', label: '日志', keywords: 'logs 聚合', icon: ScrollText },
      { key: 'stacks', label: '编排', keywords: 'compose stacks', icon: Layers },
      { key: 'images', label: '镜像', keywords: 'images', icon: Package },
      { key: 'volumes', label: '数据卷', keywords: 'volumes', icon: HardDrive },
      { key: 'networks', label: '网络', keywords: 'networks', icon: Network },
      { key: 'files', label: '文件', keywords: 'files sftp 上传 下载', icon: FolderOpen },
      { key: 'workflows', label: '工作流', keywords: 'workflows 聚类 快照', icon: Workflow },
    ];
    for (const p of pages) {
      out.push({
        id: `nav-${p.key}`,
        group: '页面',
        label: p.label,
        keywords: p.keywords,
        icon: p.icon,
        action: () => onNavigateModule(p.key),
      });
    }

    for (const c of containers) {
      out.push({
        id: `ctr-log-${c.id}`,
        group: '容器',
        label: `${c.name} · 日志`,
        keywords: `${c.image} ${c.shortId} log`,
        meta: c.state === 'running' ? undefined : '已停止',
        icon: ScrollText,
        searchOnly: true,
        action: () => onOpenContainer(c.id, 'logs'),
      });
      if (c.state === 'running') {
        out.push({
          id: `ctr-sh-${c.id}`,
          group: '容器',
          label: `${c.name} · 终端`,
          keywords: `${c.image} ${c.shortId} exec shell`,
          icon: SquareTerminal,
          searchOnly: true,
          action: () => onOpenContainer(c.id, 'terminal'),
        });
      }
    }

    out.push(
      {
        id: 'set-ai',
        group: '设置',
        label: 'AI 接口设置',
        keywords: 'openai claude gemini deepseek model api',
        icon: Sparkles,
        searchOnly: true,
        action: () => onOpenSettings('ai'),
      },
      {
        id: 'set-mcp',
        group: '设置',
        label: 'MCP 服务设置',
        keywords: 'stdio http token mcp',
        icon: Settings,
        searchOnly: true,
        action: () => onOpenSettings('mcp'),
      },
    );

    return out;
  }, [
    open,
    connected,
    activeServerId,
    servers,
    containers,
    onNavigateModule,
    onSelectServer,
    onOpenContainer,
    onOpenServersModal,
    onOpenCreateContainer,
    onOpenSettings,
    onToggleHostTerminal,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matchKeywords = (keywords?: string) =>
      keywords ? keywords.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)) : false;
    const list = q
      ? items.filter(
          (i) =>
            i.label.toLowerCase().includes(q) ||
            (i.meta ?? '').toLowerCase().includes(q) ||
            matchKeywords(i.keywords) ||
            i.group.includes(q),
        )
      : items.filter((i) => !i.searchOnly);
    return q ? list.slice(0, 18) : list;
  }, [items, query]);

  const grouped = useMemo(() => {
    const map = new Map<GroupKey, Array<{ item: CommandItem; flatIdx: number }>>();
    const flat: CommandItem[] = [];
    for (const g of GROUP_ORDER) {
      const bucket = filtered.filter((i) => i.group === g);
      if (bucket.length === 0) continue;
      map.set(
        g,
        bucket.map((item) => {
          const idx = flat.length;
          flat.push(item);
          return { item, flatIdx: idx };
        }),
      );
    }
    return { sections: Array.from(map.entries()), flat };
  }, [filtered]);

  const clampedIdx = grouped.flat.length === 0 ? 0 : Math.min(activeIdx, grouped.flat.length - 1);

  const activeItemId = grouped.flat[clampedIdx]?.id ?? '';
  useEffect(() => {
    const listEl = listRef.current;
    if (!open || !listEl || grouped.flat.length === 0) {
      setHighlight((h) => (h.ready ? { ...h, ready: false } : h));
      return;
    }
    const el = itemRefs.current[clampedIdx];
    if (!el) return;
    el.scrollIntoView({ block: 'nearest' });
    const listRect = listEl.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    setHighlight({
      top: Math.round((elRect.top - listRect.top + listEl.scrollTop) * 10) / 10,
      height: Math.round(elRect.height * 10) / 10,
      ready: true,
    });
  }, [open, clampedIdx, grouped.flat.length, activeItemId, query]);

  useEscapeKey(open, onClose);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx(Math.min(grouped.flat.length - 1, clampedIdx + 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx(Math.max(0, clampedIdx - 1));
      } else if (e.key === 'Enter' && grouped.flat[clampedIdx]) {
        e.preventDefault();
        grouped.flat[clampedIdx].action();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, grouped.flat, clampedIdx, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-slate-900/25 px-4 pt-[12vh]"
      onDragEnter={(e) => e.stopPropagation()}
      onDragOver={(e) => e.stopPropagation()}
      onDrop={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索"
        onKeyDown={(e) => {
          if (e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            inputRef.current?.focus();
          }
        }}
        className="dv-rise-in w-full max-w-[480px] overflow-hidden rounded-[8px] border border-[#D4E2F4] bg-white shadow-xl shadow-blue-500/10"
      >
        <div className="flex items-center gap-2.5 border-b border-[#DCE5F2] px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-[#2563EB]" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="dv-command-listbox"
            aria-activedescendant={
              grouped.flat[clampedIdx] ? `dv-cmd-${grouped.flat[clampedIdx].id}` : undefined
            }
            aria-label="搜索主机、页面、容器或设置"
            placeholder="搜索主机、页面、容器或设置…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            className="w-full bg-transparent text-[13px] text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />
          <kbd className="shrink-0 rounded-[4px] border border-[#DCE5F2] bg-[#F7FAFE] px-1.5 py-0.5 font-mono-code text-[10px] leading-none text-slate-500">
            Esc
          </kbd>
        </div>

        <div
          ref={listRef}
          id="dv-command-listbox"
          role="listbox"
          className="relative max-h-[380px] overflow-y-auto px-1.5 pb-2 pt-1"
        >
          {highlight.ready && grouped.flat.length > 0 && (
            <span
              aria-hidden="true"
              style={{
                height: `${highlight.height}px`,
                transform: `translate3d(0, ${highlight.top}px, 0)`,
              }}
              className="pointer-events-none absolute left-1.5 right-1.5 top-0 rounded-[6px] bg-blue-50 transition-[transform,height] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
            />
          )}
          {grouped.flat.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-400">无匹配结果</div>
          ) : (
            grouped.sections.map(([groupName, rows]) => (
              <div key={groupName} className="relative z-10">
                <div className="px-2.5 pb-1 pt-2.5 text-[11px] font-medium text-slate-400">
                  {groupName}
                </div>
                {rows.map(({ item, flatIdx }) => {
                  const Icon = item.icon;
                  const active = flatIdx === clampedIdx;
                  return (
                    <button
                      key={item.id}
                      id={`dv-cmd-${item.id}`}
                      role="option"
                      aria-selected={active}
                      ref={(el) => {
                        itemRefs.current[flatIdx] = el;
                      }}
                      type="button"
                      onMouseEnter={() => setActiveIdx(flatIdx)}
                      onClick={() => {
                        item.action();
                        onClose();
                      }}
                      className={`relative flex h-8 w-full items-center justify-between gap-3 rounded-[6px] px-2.5 text-left text-[12.5px] transition-colors duration-100 ${
                        active ? 'text-[#2563EB]' : 'text-slate-700'
                      }`}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Icon
                          className={`h-3.5 w-3.5 shrink-0 ${
                            active ? 'text-[#2563EB]' : 'text-slate-400'
                          }`}
                        />
                        <span className={`truncate ${active ? 'font-semibold' : 'font-medium'}`}>
                          {item.label}
                        </span>
                      </span>
                      {item.shortcut ? (
                        <kbd className="font-mono-code shrink-0 rounded-[4px] border border-[#DCE5F2] bg-white px-1.5 py-0.5 text-[10px] leading-none text-slate-500">
                          {item.shortcut}
                        </kbd>
                      ) : item.meta ? (
                        <span
                          className={`font-mono-code shrink-0 truncate text-[11px] ${
                            item.meta === '当前'
                              ? 'rounded-[4px] bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700'
                              : 'max-w-[160px] text-slate-400'
                          }`}
                        >
                          {item.meta}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[#E7EEF7] bg-[#F7FAFE] px-3.5 py-1.5 text-[11px] text-slate-400">
          <span>↑↓ 选择 · Enter 打开</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
