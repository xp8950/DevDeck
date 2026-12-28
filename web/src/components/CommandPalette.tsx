import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { m } from 'motion/react';
import {
  ArrowLeftRight,
  Container,
  Database,
  Disc3,
  FolderOpen,
  Gauge,
  Globe,
  Laptop,
  Layers,
  Plus,
  ScrollText,
  Search,
  Server,
  ServerCog,
  Settings,
  Sparkles,
  SquareTerminal,
  Table2,
  Terminal,
  TextSearch,
  Workflow,
} from 'lucide-react';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { ContainerSummary, Module, ServerView, SettingsTab, Tab } from '../types';
import Badge from './Badge';
import { useFxLevel } from './fx/useFxLevel';

function highlightMatch(text: string, rawQuery: string) {
  const q = rawQuery.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <span className="font-semibold text-accent-fg underline decoration-accent-fg/50 underline-offset-2">
        {text.slice(idx, idx + q.length)}
      </span>
      {text.slice(idx + q.length)}
    </>
  );
}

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
  onOpenPortForward?: () => void;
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
  onOpenPortForward,
}: Props) {
  const { enabled, isVivid } = useFxLevel();
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const prevActiveRef = useRef<HTMLElement | null>(null);
  const executedActionRef = useRef(false);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!open) return;
    executedActionRef.current = false;
    prevActiveRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery('');
    setActiveIdx(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => {
      window.clearTimeout(timer);
      const didExecute = executedActionRef.current;
      executedActionRef.current = false;
      const prev = prevActiveRef.current;
      prevActiveRef.current = null;
      if (!didExecute && prev && prev.isConnected) {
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
        icon: Laptop,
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
      ...(connected && activeServerId !== 'local' && onOpenPortForward
        ? [
            {
              id: 'act-port-forward',
              group: '常用' as const,
              label: 'SSH 本地端口转发',
              keywords: 'tunnel port forward 隧道 端口 映射 mysql redis',
              icon: ArrowLeftRight,
              action: onOpenPortForward,
            },
          ]
        : []),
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
        icon: ServerCog,
        action: onOpenServersModal,
      },
    );

    const pages: Array<{ key: Module; label: string; keywords: string; icon: typeof Container }> = [
      { key: 'dashboard', label: '总览', keywords: 'dashboard 仪表盘 进程 端口', icon: Gauge },
      { key: 'containers', label: '容器', keywords: 'containers docker', icon: Container },
      { key: 'logs', label: '日志', keywords: 'logs 聚合', icon: TextSearch },
      { key: 'stacks', label: '编排', keywords: 'compose stacks', icon: Layers },
      { key: 'images', label: '镜像', keywords: 'images', icon: Disc3 },
      { key: 'volumes', label: '数据卷', keywords: 'volumes', icon: Database },
      { key: 'networks', label: '网络', keywords: 'networks', icon: Globe },
      { key: 'files', label: '文件', keywords: 'files sftp 上传 下载 解压', icon: FolderOpen },
      {
        key: 'database',
        label: '数据库',
        keywords: 'database mysql redis sql key 表 查询 缓存 数据库',
        icon: Table2,
      },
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
    onOpenPortForward,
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
    if (!open || grouped.flat.length === 0) return;
    itemRefs.current[clampedIdx]?.scrollIntoView({ block: 'nearest' });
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
        executedActionRef.current = true;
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
      className="fixed inset-0 z-[70] flex items-start justify-center bg-[var(--overlay)] px-4 pt-[12vh] backdrop-blur-[4px]"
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
        className={`dv-modal-in w-full max-w-[520px] overflow-hidden rounded-xl border border-line shadow-lg ${
          isVivid ? 'dv-glass-surface' : 'bg-surface'
        }`}
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-fg-3" aria-hidden="true" />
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
            className="w-full bg-transparent text-base text-fg placeholder:text-fg-3 focus:outline-none"
          />
          <kbd className="shrink-0 rounded-sm border border-line bg-sunken px-1.5 py-0.5 font-mono-code text-caption leading-none text-fg-3">
            Esc
          </kbd>
        </div>

        <div
          ref={listRef}
          id="dv-command-listbox"
          role="listbox"
          className="relative max-h-[380px] overflow-y-auto p-1.5"
        >
          {grouped.flat.length === 0 ? (
            <div className="py-10 text-center text-xs text-fg-3">无匹配结果</div>
          ) : (
            grouped.sections.map(([groupName, rows]) => (
              <div key={groupName} className="relative z-10">
                <div className="px-2.5 pb-1 pt-2.5 text-caption font-medium text-fg-3">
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
                        executedActionRef.current = true;
                        item.action();
                        onClose();
                      }}
                      className={`relative flex h-8 w-full items-center justify-between gap-3 rounded-md px-2.5 text-left text-sm transition-colors duration-100 ${
                        active ? 'text-fg' : 'text-fg-2'
                      }`}
                    >
                      {active &&
                        (enabled ? (
                          <m.span
                            layoutId="dv-cmd-active-pill"
                            transition={{ type: 'spring', stiffness: 520, damping: 40 }}
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 rounded-md bg-surface-2 ring-1 ring-inset ring-line/70"
                          />
                        ) : (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 rounded-md bg-surface-2"
                          />
                        ))}
                      <span className="relative z-10 flex min-w-0 flex-1 items-center gap-2.5">
                        <Icon
                          className={`h-4 w-4 shrink-0 ${
                            active ? 'text-accent-fg' : 'text-fg-3'
                          }`}
                        />
                        <span className={`truncate ${active ? 'font-medium text-fg' : 'font-normal'}`}>
                          {highlightMatch(item.label, query)}
                        </span>
                      </span>
                      {item.shortcut ? (
                        <kbd className="font-mono-code relative z-10 shrink-0 rounded-sm border border-line bg-sunken px-1.5 py-0.5 text-caption leading-none text-fg-3">
                          {item.shortcut}
                        </kbd>
                      ) : item.meta ? (
                        item.meta === '当前' ? (
                          <span className="relative z-10">
                            <Badge tone="success">当前</Badge>
                          </span>
                        ) : item.meta === '已停止' ? (
                          <span className="relative z-10">
                            <Badge tone="neutral">已停止</Badge>
                          </span>
                        ) : (
                          <span className="font-mono-code relative z-10 max-w-[160px] shrink-0 truncate text-caption text-fg-3">
                            {item.meta}
                          </span>
                        )
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div
          className={`flex items-center justify-between border-t border-line px-4 py-2 text-caption text-fg-3 ${
            isVivid ? 'bg-surface-2/70' : 'bg-surface-2'
          }`}
        >
          <span className="inline-flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded-sm border border-line bg-surface px-1 py-0.5 font-mono-code text-caption leading-none text-fg-2">
                ↑
              </kbd>
              <kbd className="rounded-sm border border-line bg-surface px-1 py-0.5 font-mono-code text-caption leading-none text-fg-2">
                ↓
              </kbd>
              <span>选择</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded-sm border border-line bg-surface px-1.5 py-0.5 font-mono-code text-caption leading-none text-fg-2">
                Enter
              </kbd>
              <span>打开</span>
            </span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded-sm border border-line bg-surface px-1.5 py-0.5 font-mono-code text-caption leading-none text-fg-2">
              Ctrl
            </kbd>
            <kbd className="rounded-sm border border-line bg-surface px-1.5 py-0.5 font-mono-code text-caption leading-none text-fg-2">
              K
            </kbd>
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
