import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  BookmarkPlus,
  FolderSearch,
  History,
  ListX,
  Maximize2,
  Minimize2,
  Minus,
  PlugZap,
  Plus,
  Search,
  Terminal,
  Wand2,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  ConfirmFn,
  NotifyFn,
  ServerView,
  TerminalHistoryEntry,
  TerminalSnippet,
} from '../types';
import { errorMessage } from '../utils';
import {
  LineTracker,
  buildCompletions,
  getCompletionContext,
  resolvePathQuery,
  shouldSuppressAutocomplete,
  updateTrackedCwd,
  type CompletionItem,
  type DirSuggestionEntry,
} from '../terminal/completion';
import Select from './Select';
import SnippetManagerModal, { SNIPPETS_CHANGED_EVENT } from './SnippetManagerModal';
import XTermSession, { type TermConnState, type XTermSessionHandle } from './XTermSession';

export interface HostTermOpenRequest {
  seq: number;
  serverId: string;
  cwd?: string;
}

interface HostTermTab {
  id: string;
  serverId: string;
  serverName: string;
  shell: 'auto' | '/bin/bash' | '/bin/zsh' | '/bin/sh';
  initialCwd: string;
  cwd: string;
  homeDir: string;
  tick: number;
  connState: TermConnState;
}

interface CachedDir {
  entries: DirSuggestionEntry[];
  home: string;
  fetchedAt: number;
}

interface Props {
  open: boolean;
  activeServerId: string;
  servers: ServerView[];
  openRequest: HostTermOpenRequest | null;
  onClose: () => void;
  onOpenServers: () => void;
  onSessionCountChange: (count: number) => void;
  onOpenFilePath?: (path: string) => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

const HEIGHT_STORAGE_KEY = 'devdeck_host_term_height';
const AC_STORAGE_KEY = 'devdeck_host_term_autocomplete';
const MIN_HEIGHT = 190;
const DIR_CACHE_TTL_MS = 15_000;

const HOST_QUICK_COMMANDS = [
  { label: 'docker ps', hint: '查看运行中容器', cmd: 'docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"' },
  { label: 'compose ps', hint: '查看编排服务状态', cmd: 'docker compose ps' },
  { label: 'df -h', hint: '查看磁盘空间', cmd: 'df -h' },
  { label: 'free -m', hint: '查看内存占用', cmd: 'free -m' },
  { label: 'ss -tulpn', hint: '查看监听端口', cmd: 'ss -tulpn || netstat -tulpn' },
  { label: 'journalctl', hint: '查看最近 50 条系统日志', cmd: 'journalctl -n 50 --no-pager' },
  { label: 'ls -la', hint: '列出当前目录详细文件', cmd: 'ls -la' },
] as const;

const KIND_META: Record<CompletionItem['kind'], { label: string; activeClass: string; idleClass: string }> = {
  history: {
    label: '历史',
    activeClass: 'bg-white/20 text-amber-100',
    idleClass: 'border-amber-400/25 bg-amber-500/15 text-amber-300',
  },
  path: {
    label: '路径',
    activeClass: 'bg-white/20 text-sky-100',
    idleClass: 'border-sky-400/25 bg-sky-500/15 text-sky-300',
  },
  command: {
    label: '命令',
    activeClass: 'bg-white/20 text-blue-100',
    idleClass: 'border-blue-400/25 bg-blue-500/15 text-blue-300',
  },
  subcommand: {
    label: '子命令',
    activeClass: 'bg-white/20 text-emerald-100',
    idleClass: 'border-emerald-400/25 bg-emerald-500/15 text-emerald-300',
  },
};

function viewportCap(): number {
  if (typeof window === 'undefined') return 360;
  return Math.max(MIN_HEIGHT + 40, Math.round(window.innerHeight * 0.48));
}

function readInitialHeight(): number {
  const vh = typeof window === 'undefined' ? 860 : window.innerHeight;
  const fallback = Math.round(Math.min(300, Math.max(MIN_HEIGHT, vh * 0.34)));
  try {
    const raw = Number(localStorage.getItem(HEIGHT_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= MIN_HEIGHT) {
      return Math.min(raw, viewportCap());
    }
  } catch {
    // 忽略本地存储异常
  }
  return fallback;
}

function readInitialAC(): boolean {
  try {
    const raw = localStorage.getItem(AC_STORAGE_KEY);
    if (raw === '0') return false;
  } catch {
    // 忽略本地存储异常
  }
  return true;
}

function shortCwdLabel(cwd: string, homeDir = ''): string {
  if (!cwd) return '~';
  if (homeDir && cwd === homeDir) return '~';
  if (cwd === '/') return '/';
  const parts = cwd.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : cwd;
}

function TabTerminalPane({
  tab,
  visible,
  autocompleteEnabled,
  history,
  snippets,
  dirCacheRef,
  inFlightDirsRef,
  onStateChange,
  onCwdChange,
  onRecordCommand,
  onManageSnippets,
  onRegisterSearch,
}: {
  tab: HostTermTab;
  visible: boolean;
  autocompleteEnabled: boolean;
  history: TerminalHistoryEntry[];
  snippets: TerminalSnippet[];
  dirCacheRef: React.MutableRefObject<Map<string, CachedDir>>;
  inFlightDirsRef: React.MutableRefObject<Set<string>>;
  onStateChange: (tabId: string, state: TermConnState) => void;
  onCwdChange: (tabId: string, cwd: string, homeDir?: string) => void;
  onRecordCommand: (serverId: string, command: string) => void;
  onManageSnippets: () => void;
  onRegisterSearch: (tabId: string, openFn: (() => void) | null) => void;
}) {
  const termRef = useRef<XTermSessionHandle>(null);

  useEffect(() => {
    onRegisterSearch(tab.id, () => termRef.current?.openSearch());
    return () => onRegisterSearch(tab.id, null);
  }, [tab.id, onRegisterSearch]);
  const trackerRef = useRef(new LineTracker());
  const recentOutputRef = useRef('');
  const suppressedRef = useRef(false);
  const mountedRef = useRef(true);
  const cwdRef = useRef(tab.cwd || tab.initialCwd);
  const homeRef = useRef(tab.homeDir || '/');
  const chipRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [draftLine, setDraftLine] = useState('');
  const [lineUncertain, setLineUncertain] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [suppressed, setSuppressed] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [dirSnap, setDirSnap] = useState<{ basePath: string; entries: DirSuggestionEntry[] }>({
    basePath: '',
    entries: [],
  });

  useEffect(() => {
    cwdRef.current = tab.cwd || tab.initialCwd;
  }, [tab.cwd, tab.initialCwd]);

  useEffect(() => {
    if (tab.homeDir) homeRef.current = tab.homeDir;
  }, [tab.homeDir]);

  // 重连时重置跟踪状态
  useEffect(() => {
    trackerRef.current.reset();
    recentOutputRef.current = '';
    setDraftLine('');
    setLineUncertain(false);
    setDismissed(false);
    setSuppressed(false);
    suppressedRef.current = false;
    setActiveIdx(0);
  }, [tab.tick, tab.shell]);

  // 切回此标签页时仅检查密码提示状态（备用屏动态读取，避免 xterm 异步解析导致误锁存）
  useEffect(() => {
    if (!visible) return;
    const nextSup = shouldSuppressAutocomplete(recentOutputRef.current, false);
    suppressedRef.current = nextSup;
    setSuppressed(nextSup);
  }, [visible]);

  const ensureDirLoaded = useCallback(
    (dirPath: string) => {
      if (!dirPath) return;
      const cacheKey = `${tab.serverId}:${dirPath}`;
      const cached = dirCacheRef.current.get(cacheKey);
      if (cached && Date.now() - cached.fetchedAt < DIR_CACHE_TTL_MS) {
        setDirSnap((prev) =>
          prev.basePath === dirPath && prev.entries === cached.entries
            ? prev
            : { basePath: dirPath, entries: cached.entries },
        );
        if (cached.home && cached.home !== homeRef.current) {
          homeRef.current = cached.home;
          onCwdChange(tab.id, cwdRef.current || cached.home, cached.home);
        }
        return;
      }
      if (inFlightDirsRef.current.has(cacheKey)) return;
      inFlightDirsRef.current.add(cacheKey);
      void api
        .listFiles(tab.serverId, dirPath)
        .then((res) => {
          if (!mountedRef.current) return;
          const entries: DirSuggestionEntry[] = (res.entries ?? []).map((e) => ({
            name: e.name,
            isDir: e.isDir,
            isLinkDir: e.isLinkDir,
          }));
          const resolvedHome = res.home || homeRef.current || '/';
          dirCacheRef.current.set(cacheKey, { entries, home: resolvedHome, fetchedAt: Date.now() });
          if (res.path && res.path !== dirPath) {
            dirCacheRef.current.set(`${tab.serverId}:${res.path}`, {
              entries,
              home: resolvedHome,
              fetchedAt: Date.now(),
            });
          }
          if (resolvedHome !== homeRef.current) {
            homeRef.current = resolvedHome;
            onCwdChange(tab.id, cwdRef.current || resolvedHome, resolvedHome);
          }
          // 记录调用方查询的 dirPath（而非 realpath 展开后的 res.path），避免软链目录下补全键失配
          setDirSnap({ basePath: dirPath, entries });
        })
        .catch(() => {
          // 补全探测失败时静默忽略，不影响终端正常输入
        })
        .finally(() => {
          inFlightDirsRef.current.delete(cacheKey);
        });
    },
    [tab.id, tab.serverId, dirCacheRef, inFlightDirsRef, onCwdChange],
  );

  // 初始化当前目录快照（顺便拿到远端家目录）
  useEffect(() => {
    if (tab.connState === 'connected' && autocompleteEnabled) {
      ensureDirLoaded(cwdRef.current || '~');
    }
  }, [tab.connState, autocompleteEnabled, ensureDirLoaded]);

  // 随输入按需加载对应目录的 SFTP 条目
  useEffect(() => {
    if (!autocompleteEnabled || !visible || lineUncertain || dismissed || suppressed || !draftLine.trim()) {
      return;
    }
    const ctx = getCompletionContext(draftLine);
    if (!ctx.looksLikePath) return;
    const pq = resolvePathQuery(ctx.token, cwdRef.current || homeRef.current, homeRef.current);
    if (pq) {
      ensureDirLoaded(pq.dirPath);
    }
  }, [autocompleteEnabled, visible, lineUncertain, dismissed, suppressed, draftLine, ensureDirLoaded]);

  const candidates = useMemo(() => {
    if (!autocompleteEnabled || !visible || lineUncertain || dismissed || suppressed || !draftLine.trim()) {
      return [];
    }
    if (tab.connState !== 'connected') return [];
    return buildCompletions({
      line: draftLine,
      history,
      dirEntries: dirSnap.entries,
      dirBasePath: dirSnap.basePath,
      currentCwd: tab.cwd || cwdRef.current || tab.homeDir || homeRef.current,
      homeDir: tab.homeDir || homeRef.current,
      maxItems: 8,
    });
  }, [autocompleteEnabled, visible, lineUncertain, dismissed, suppressed, draftLine, tab.connState, tab.cwd, tab.homeDir, history, dirSnap]);

  const clampedIdx = candidates.length === 0 ? 0 : Math.min(activeIdx, candidates.length - 1);

  const candidatesRef = useRef<CompletionItem[]>(candidates);
  const clampedIdxRef = useRef(clampedIdx);
  useEffect(() => {
    candidatesRef.current = candidates;
    clampedIdxRef.current = clampedIdx;
  }, [candidates, clampedIdx]);

  useEffect(() => {
    if (candidates.length > 0) {
      chipRefs.current[clampedIdx]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [candidates.length, clampedIdx]);

  const syncLineState = useCallback((line: string, uncertain: boolean) => {
    setDraftLine(line);
    setLineUncertain(uncertain);
    setActiveIdx(0);
    if (!line.trim()) setDismissed(false);
  }, []);

  const applyCandidate = useCallback(
    (item: CompletionItem) => {
      const removed = trackerRef.current.line.slice(-item.replaceLen);
      const bsCount = item.replaceLen > 0 ? Math.max(0, Array.from(removed).length) : 0;
      const patch = '\x7f'.repeat(bsCount) + item.insertText;
      termRef.current?.send(patch);
      const next = trackerRef.current.feedInput(patch);
      setDismissed(false);
      syncLineState(next.line, next.uncertain);
      termRef.current?.focus();
    },
    [syncLineState],
  );

  const applyCandidateRef = useRef(applyCandidate);
  useEffect(() => {
    applyCandidateRef.current = applyCandidate;
  }, [applyCandidate]);

  const handleInput = useCallback(
    (data: string) => {
      const isAlt = termRef.current?.isAlternateBuffer() ?? false;
      const inSecretOrTui = suppressedRef.current || isAlt;
      if (inSecretOrTui) {
        trackerRef.current.reset();
        syncLineState('', false);
        return;
      }
      const res = trackerRef.current.feedInput(data);
      if (res.submitted) {
        onRecordCommand(tab.serverId, res.submitted);
        const nextCwd = updateTrackedCwd(cwdRef.current || homeRef.current, homeRef.current, res.submitted);
        if (nextCwd === null) {
          cwdRef.current = '';
          onCwdChange(tab.id, '');
        } else if (nextCwd !== cwdRef.current) {
          cwdRef.current = nextCwd;
          onCwdChange(tab.id, nextCwd);
        }
        setDismissed(false);
      }
      if (data === '\x03' || data === '\x15') {
        setDismissed(false);
      }
      syncLineState(res.line, res.uncertain);
    },
    [tab.id, tab.serverId, onRecordCommand, onCwdChange, syncLineState],
  );

  const handleOutput = useCallback((text: string) => {
    recentOutputRef.current = (recentOutputRef.current + text).slice(-512);
    // 仅将密码提示锁存进 suppressedRef；备用屏在输入时实时探测，避免退出 vim/htop 后异步竞态吞首字符。
    const nextSuppressed = shouldSuppressAutocomplete(recentOutputRef.current, false);
    if (nextSuppressed && !suppressedRef.current) {
      trackerRef.current.reset();
      syncLineState('', false);
    }
    suppressedRef.current = nextSuppressed;
    setSuppressed((prev) => (prev === nextSuppressed ? prev : nextSuppressed));
  }, [syncLineState]);

  const handleKeyEvent = useCallback((ev: KeyboardEvent): boolean => {
    if (ev.type !== 'keydown' || ev.isComposing) return true;
    const list = candidatesRef.current;
    if (list.length === 0) return true;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      setActiveIdx((idx) => (idx + 1) % list.length);
      return false;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      setActiveIdx((idx) => (idx - 1 + list.length) % list.length);
      return false;
    }
    if (ev.key === 'Tab') {
      ev.preventDefault();
      const target = list[Math.min(clampedIdxRef.current, list.length - 1)];
      if (target) applyCandidateRef.current(target);
      return false;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      setDismissed(true);
      return false;
    }
    return true;
  }, []);

  const sendSnippet = (cmd: string, autoRun = true) => {
    if (tab.connState !== 'connected') return;
    if (autoRun) {
      trackerRef.current.reset();
      setDraftLine('');
      setLineUncertain(false);
      setDismissed(false);
      termRef.current?.send(cmd + '\r');
      onRecordCommand(tab.serverId, cmd);
    } else {
      termRef.current?.send(cmd);
      const inSecretOrTui = suppressedRef.current || (termRef.current?.isAlternateBuffer() ?? false);
      if (inSecretOrTui) {
        trackerRef.current.reset();
        syncLineState('', false);
      } else {
        const next = trackerRef.current.feedInput(cmd);
        syncLineState(next.line, next.uncertain);
      }
    }
    termRef.current?.focus();
  };

  return (
    <div className={`relative flex min-h-0 flex-1 flex-col ${visible ? '' : 'hidden'}`}>
      <XTermSession
        ref={termRef}
        connectKey={`${tab.id}:${tab.serverId}:${tab.shell}:${tab.tick}`}
        visible={visible}
        buildWsUrl={(cols, rows) =>
          api.hostTerminalWsUrl(tab.serverId, tab.shell, tab.initialCwd, cols, rows)
        }
        onStateChange={(st) => onStateChange(tab.id, st)}
        onInput={handleInput}
        onOutput={handleOutput}
        customKeyEventHandler={handleKeyEvent}
      />

      {/* 固定 32px 深色一体化底栏：融入 #181C24 终端本体 */}
      {candidates.length > 0 ? (
        <div className="flex h-8 shrink-0 items-center gap-2 border-t border-[#2B3D5E] bg-[#141923] px-3">
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-[#60A5FA]">
            <Wand2 className="h-3 w-3" />
            补全
          </span>
          <span className="h-3 w-px shrink-0 bg-[#2A3140]" aria-hidden="true" />
          <div
            role="listbox"
            aria-orientation="horizontal"
            aria-label="命令补全候选"
            className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5"
          >
            {candidates.map((item, idx) => {
              const active = idx === clampedIdx;
              const meta = KIND_META[item.kind];
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    chipRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={active}
                  title={`${item.label} — ${item.detail}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                  }}
                  onClick={() => applyCandidate(item)}
                  onMouseEnter={() => setActiveIdx(idx)}
                  className={`inline-flex h-[22px] max-w-[260px] shrink-0 items-center gap-1.5 rounded-[4px] border px-2 text-[11px] transition-colors ${
                    active
                      ? 'border-[#3B82F6] bg-[#2563EB] font-semibold text-white'
                      : 'border-[#2E374A] bg-[#1E2431] font-medium text-slate-200 hover:border-[#60A5FA]/60 hover:text-white'
                  }`}
                >
                  <span className="font-mono-code truncate">{item.label}</span>
                  <span
                    className={`shrink-0 rounded border px-1 text-[10px] leading-[14px] ${
                      active ? meta.activeClass : meta.idleClass
                    }`}
                  >
                    {meta.label}
                  </span>
                </button>
              );
            })}
          </div>
          <span className="hidden shrink-0 items-center gap-1 text-[10px] text-slate-500 lg:inline-flex">
            <kbd className="rounded border border-[#2E374A] bg-[#1E2431] px-1 font-mono-code text-[10px] text-slate-300">Tab</kbd>
            采纳 ·
            <kbd className="rounded border border-[#2E374A] bg-[#1E2431] px-1 font-mono-code text-[10px] text-slate-300">↑↓</kbd>
            切换 ·
            <kbd className="rounded border border-[#2E374A] bg-[#1E2431] px-1 font-mono-code text-[10px] text-slate-300">Esc</kbd>
            收起
          </span>
        </div>
      ) : (
        <div className="flex h-8 shrink-0 items-center gap-2 border-t border-[#262C38] bg-[#13171F] px-3">
          <button
            type="button"
            onClick={onManageSnippets}
            title="管理自定义快捷命令片段"
            aria-label="管理自定义快捷命令"
            className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[4px] border border-[#2E374A] bg-[#1C222E] px-1.5 text-[11px] font-medium text-slate-300 transition hover:border-[#60A5FA]/60 hover:text-white"
          >
            <BookmarkPlus className="h-3 w-3 text-[#60A5FA]" />
            <span>快捷</span>
          </button>
          <span className="h-3 w-px shrink-0 bg-[#2A3140]" aria-hidden="true" />
          <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {snippets.map((s) => (
              <button
                key={s.id}
                type="button"
                disabled={tab.connState !== 'connected'}
                onClick={() => sendSnippet(s.command, s.autoRun)}
                title={`${s.autoRun ? '点击立即执行' : '点击填充命令（不自动回车）'}：${s.command}`}
                className="font-mono-code inline-flex h-[22px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[#3B82F6]/35 bg-[#1D2A40] px-2 text-[11px] text-[#93C5FD] transition-colors hover:border-[#60A5FA] hover:bg-[#2563EB]/30 hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
              >
                <span>{s.name}</span>
                {!s.autoRun && <span className="text-[9px] text-amber-300">✎</span>}
              </button>
            ))}
            {HOST_QUICK_COMMANDS.map((q) => (
              <button
                key={q.label}
                type="button"
                disabled={tab.connState !== 'connected'}
                onClick={() => sendSnippet(q.cmd, true)}
                title={`${q.hint}：${q.cmd}`}
                className="font-mono-code inline-flex h-[22px] shrink-0 items-center whitespace-nowrap rounded-[4px] px-2 text-[11px] text-slate-400 transition-colors hover:bg-[#222836] hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-35"
              >
                {q.label}
              </button>
            ))}
          </div>
          {autocompleteEnabled && (
            <span className="hidden shrink-0 text-[10px] text-slate-600 xl:inline">
              输入 2+ 字符或 / 触发补全 · Ctrl+F 搜索
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export default function HostTerminalDrawer({
  open,
  activeServerId,
  servers,
  openRequest,
  onClose,
  onOpenServers,
  onSessionCountChange,
  onOpenFilePath,
  onNotify,
  onConfirm,
}: Props) {
  const [tabs, setTabs] = useState<HostTermTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [height, setHeight] = useState<number>(readInitialHeight);
  const [autocompleteEnabled, setAutocompleteEnabled] = useState<boolean>(readInitialAC);
  const [historyMap, setHistoryMap] = useState<Record<string, TerminalHistoryEntry[]>>({});
  const [snippets, setSnippets] = useState<TerminalSnippet[]>([]);
  const [snippetModalOpen, setSnippetModalOpen] = useState(false);

  const seqRef = useRef(0);
  const consumedReqRef = useRef(0);
  const dirCacheRef = useRef<Map<string, CachedDir>>(new Map());
  const inFlightDirsRef = useRef<Set<string>>(new Set());
  const searchHandlersRef = useRef<Map<string, () => void>>(new Map());
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const latestHeightRef = useRef<number>(height);

  const loadSnippets = useCallback(async () => {
    try {
      const list = await api.listTerminalSnippets('host');
      setSnippets(list);
    } catch {
      // 片段拉取失败不阻塞终端使用
    }
  }, []);

  useEffect(() => {
    void loadSnippets();
    const onChanged = () => void loadSnippets();
    window.addEventListener(SNIPPETS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(SNIPPETS_CHANGED_EVENT, onChanged);
  }, [loadSnippets]);

  const registerSearchHandler = useCallback((tabId: string, openFn: (() => void) | null) => {
    if (openFn) {
      searchHandlersRef.current.set(tabId, openFn);
    } else {
      searchHandlersRef.current.delete(tabId);
    }
  }, []);

  useEffect(() => {
    latestHeightRef.current = height;
  }, [height]);

  useEffect(() => {
    onSessionCountChange(tabs.length);
  }, [tabs.length, onSessionCountChange]);

  useEffect(() => {
    try {
      localStorage.setItem(AC_STORAGE_KEY, autocompleteEnabled ? '1' : '0');
    } catch {
      // 忽略本地存储异常
    }
  }, [autocompleteEnabled]);

  useEffect(() => {
    if (!open) setSnippetModalOpen(false);
  }, [open]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  const loadHistory = useCallback(async (serverId: string) => {
    if (!serverId || serverId === 'local') return;
    try {
      const list = await api.listTerminalHistory(serverId, '', 120);
      setHistoryMap((prev) => ({ ...prev, [serverId]: list }));
    } catch {
      // 历史拉取失败不阻塞终端使用
    }
  }, []);

  const createTab = useCallback(
    (serverId: string, cwd = '') => {
      if (!serverId || serverId === 'local') return;
      const srv = servers.find((s) => s.id === serverId);
      const id = `ht-${++seqRef.current}`;
      const newTab: HostTermTab = {
        id,
        serverId,
        serverName: srv?.name ?? serverId,
        shell: 'auto',
        initialCwd: cwd,
        cwd,
        homeDir: '',
        tick: 0,
        connState: 'connecting',
      };
      setTabs((prev) => [...prev, newTab]);
      setActiveTabId(id);
      if (!historyMap[serverId]) {
        void loadHistory(serverId);
      }
    },
    [servers, historyMap, loadHistory],
  );

  // 合并外部打开请求与冷启动自动建签，避免同一提交内创建双标签页。
  useEffect(() => {
    if (openRequest && openRequest.seq !== consumedReqRef.current) {
      consumedReqRef.current = openRequest.seq;
      if (openRequest.serverId && openRequest.serverId !== 'local') {
        createTab(openRequest.serverId, openRequest.cwd ?? '');
        return;
      }
    }
    if (open && tabs.length === 0 && activeServerId && activeServerId !== 'local') {
      createTab(activeServerId, '');
    }
  }, [open, openRequest, tabs.length, activeServerId, createTab]);

  const closeTab = (id: string) => {
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const next = tabs.filter((t) => t.id !== id);
    setTabs(next);
    if (activeTabId === id) {
      setActiveTabId(next.length === 0 ? null : next[Math.min(idx, next.length - 1)].id);
    }
    if (next.length === 0) {
      setMaximized(false);
      onClose();
    }
  };

  const handleStateChange = useCallback((tabId: string, state: TermConnState) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, connState: state } : t)));
  }, []);

  const handleCwdChange = useCallback((tabId: string, cwd: string, homeDir?: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId ? { ...t, cwd, homeDir: homeDir ?? t.homeDir } : t,
      ),
    );
  }, []);

  const handleRecordCommand = useCallback((serverId: string, command: string) => {
    const trimmed = command.trim();
    if (!trimmed) return;
    void api
      .recordTerminalHistory(serverId, trimmed)
      .then((res) => {
        if (!res.saved) return;
        setHistoryMap((prev) => {
          const cur = prev[serverId] ?? [];
          const existing = cur.find((h) => h.command === trimmed);
          const now = new Date().toISOString();
          const updated = existing
            ? cur.map((h) =>
                h.command === trimmed ? { ...h, useCount: h.useCount + 1, lastUsedAt: now } : h,
              )
            : [{ command: trimmed, useCount: 1, lastUsedAt: now }, ...cur];
          updated.sort((a, b) => b.useCount - a.useCount || b.lastUsedAt.localeCompare(a.lastUsedAt));
          return { ...prev, [serverId]: updated.slice(0, 120) };
        });
      })
      .catch(() => {
        // 忽略后台记录失败
      });
  }, []);

  const handleClearHistory = async () => {
    const tab = activeTab;
    if (!tab) return;
    const ok = await onConfirm(
      '清空命令历史',
      `确定清空主机「${tab.serverName}」在本地保存的终端补全历史吗？`,
      { confirmLabel: '清空', danger: true },
    );
    if (!ok) return;
    try {
      await api.deleteTerminalHistory(tab.serverId);
      setHistoryMap((prev) => ({ ...prev, [tab.serverId]: [] }));
      onNotify(true, `已清空 ${tab.serverName} 的命令历史`);
    } catch (e) {
      onNotify(false, errorMessage(e, '清空历史失败'));
    }
  };

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (maximized) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = latestHeightRef.current;
    const maxH = Math.max(MIN_HEIGHT + 80, Math.round(window.innerHeight * 0.75));
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(maxH, Math.max(MIN_HEIGHT, startH + (startY - ev.clientY)));
      latestHeightRef.current = next;
      setHeight(next);
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      dragCleanupRef.current = null;
      try {
        localStorage.setItem(HEIGHT_STORAGE_KEY, String(Math.round(latestHeightRef.current)));
      } catch {
        // 忽略本地存储异常
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
    dragCleanupRef.current = cleanup;
  };

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null;
  const canCreateOnCurrent = activeServerId !== 'local' && servers.some((s) => s.id === activeServerId);

  return (
    <section
      aria-label="宿主机 SSH 终端抽屉"
      style={maximized ? undefined : { height: `${height}px` }}
      className={`${open ? 'flex' : 'hidden'} ${
        maximized
          ? 'absolute inset-0 z-30'
          : 'relative shrink-0 border-t border-[#2A3140]'
      } min-h-0 flex-col bg-[#181C24] shadow-[0_-10px_28px_-16px_rgba(15,23,42,0.45)]`}
    >
      {/* 顶部拖拽调高条 */}
      {!maximized && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="拖动调整终端高度"
          onMouseDown={startResize}
          className="absolute -top-1 left-0 right-0 z-10 h-2 cursor-ns-resize transition hover:bg-[#3B82F6]/45"
        />
      )}

      {/* 深炭色一体化抽屉标签与操作栏 */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[#2A3140] bg-[#1E232E] px-2.5">
        <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <div className="mr-1 flex shrink-0 items-center gap-1.5 px-1 text-xs font-semibold text-slate-200">
            <Terminal className="h-3.5 w-3.5 text-[#60A5FA]" />
            <span className="hidden sm:inline">SSH 终端</span>
          </div>

          <div role="tablist" aria-label="SSH 终端会话标签" className="flex items-center gap-1">
          {tabs.map((t) => {
            const active = t.id === activeTab?.id;
            const dotClass =
              t.connState === 'connected'
                ? 'bg-emerald-400'
                : t.connState === 'connecting'
                  ? 'bg-[#60A5FA] dv-pulse'
                  : 'bg-rose-400';
            return (
              <div
                key={t.id}
                className={`group flex h-[26px] shrink-0 items-center rounded-[5px] border text-xs transition ${
                  active
                    ? 'border-[#39445A] bg-[#283040] font-semibold text-slate-100'
                    : 'border-transparent text-slate-400 hover:bg-[#252B37] hover:text-slate-200'
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={`${t.serverName} — ${t.cwd || t.initialCwd || '~'}`}
                  onClick={() => setActiveTabId(t.id)}
                  className="flex h-full items-center gap-1.5 pl-2 pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#3B82F6]"
                >
                  <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                  <span className="max-w-[110px] truncate">{t.serverName}</span>
                  <span className="font-mono-code max-w-[110px] truncate text-[10px] font-normal text-slate-400">
                    {shortCwdLabel(t.cwd || t.initialCwd, t.homeDir)}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`关闭 ${t.serverName} 终端`}
                  onClick={() => closeTab(t.id)}
                  className="mr-1 rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-rose-400"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
          </div>

          {canCreateOnCurrent && (
            <button
              type="button"
              onClick={() => createTab(activeServerId, '')}
              title="新建当前主机终端标签"
              aria-label="新建终端标签"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] text-slate-400 transition hover:bg-white/10 hover:text-[#60A5FA]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeTab && (
            <>
              <button
                type="button"
                aria-pressed={autocompleteEnabled}
                onClick={() => setAutocompleteEnabled((v) => !v)}
                title="切换智能补全条（历史 / 路径 / 命令词典；关闭后仅使用远端原生 Tab 补全）"
                className={`inline-flex h-7 items-center gap-1 rounded-[5px] border px-2 text-[11px] font-medium transition ${
                  autocompleteEnabled
                    ? 'border-[#3B82F6]/45 bg-[#2563EB]/20 text-[#93C5FD]'
                    : 'border-[#323A49] bg-[#252B37] text-slate-400 hover:text-slate-200'
                }`}
              >
                <Wand2 className="h-3 w-3" />
                <span className="hidden md:inline">补全</span>
              </button>

              <Select
                size="xs"
                tone="dark"
                ariaLabel="选择宿主机终端 Shell"
                value={activeTab.shell}
                onChange={(v) =>
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.id === activeTab.id
                        ? { ...t, shell: v as HostTermTab['shell'], tick: t.tick + 1 }
                        : t,
                    ),
                  )
                }
                options={[
                  { value: 'auto', label: '自动' },
                  { value: '/bin/bash', label: 'bash' },
                  { value: '/bin/zsh', label: 'zsh' },
                  { value: '/bin/sh', label: 'sh' },
                ]}
              />

              <button
                type="button"
                onClick={() => searchHandlersRef.current.get(activeTab.id)?.()}
                title="搜索终端输出 (Ctrl+F)"
                aria-label="搜索终端输出"
                className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
              >
                <Search className="h-3.5 w-3.5" />
              </button>

              {onOpenFilePath && (
                <button
                  type="button"
                  disabled={activeTab.serverId !== activeServerId}
                  onClick={() => onOpenFilePath(activeTab.cwd || activeTab.homeDir || '~')}
                  title={
                    activeTab.serverId === activeServerId
                      ? '在文件管理中打开当前目录'
                      : `当前终端属于「${activeTab.serverName}」，请先在顶部切换至该主机`
                  }
                  aria-label="在文件管理中打开当前目录"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <FolderSearch className="h-3.5 w-3.5" />
                </button>
              )}

              <button
                type="button"
                disabled={(historyMap[activeTab.serverId] ?? []).length === 0}
                onClick={() => void handleClearHistory()}
                title={`清空 ${activeTab.serverName} 补全历史（${(historyMap[activeTab.serverId] ?? []).length} 条）`}
                aria-label="清空补全历史"
                className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-400 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <History className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                onClick={() =>
                  setTabs((prev) =>
                    prev.map((t) => (t.id === activeTab.id ? { ...t, tick: t.tick + 1 } : t)),
                  )
                }
                title="重连当前会话"
                aria-label="重连当前会话"
                className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
              >
                <PlugZap className="h-3.5 w-3.5" />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setMaximized((v) => !v)}
            title={maximized ? '还原终端高度' : '最大化终端'}
            aria-label={maximized ? '还原终端高度' : '最大化终端'}
            className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
          >
            {maximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={onClose}
            title="收起终端（保持后台连接，Ctrl+` 再次打开）"
            aria-label="收起终端抽屉"
            className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>

          {tabs.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setTabs([]);
                setActiveTabId(null);
                setMaximized(false);
                onClose();
              }}
              title="断开并关闭全部终端标签"
              aria-label="关闭全部终端标签"
              className="inline-flex h-7 w-7 items-center justify-center rounded-[5px] text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-400"
            >
              <ListX className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 终端内容区 */}
      {tabs.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center bg-[#181C24] p-4 text-center">
          <div className="mb-2.5 flex h-9 w-9 items-center justify-center rounded-lg border border-[#3B82F6]/30 bg-[#2563EB]/15 text-[#60A5FA]">
            <Terminal className="h-4 w-4" />
          </div>
          <p className="text-sm font-semibold text-slate-200">
            {servers.length > 0 ? '选择远程 SSH 主机' : '暂无远程 SSH 主机'}
          </p>
          {servers.length === 0 && (
            <p className="mt-1 text-xs text-slate-400">添加远程主机后即可打开终端。</p>
          )}
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            {servers.length > 0 ? (
              servers.slice(0, 4).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => createTab(s.id, '')}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[#323A49] bg-[#252B37] px-3 text-xs font-medium text-slate-200 transition hover:border-[#60A5FA] hover:text-white"
                >
                  <Terminal className="h-3.5 w-3.5 text-[#60A5FA]" />
                  连接 {s.name}
                </button>
              ))
            ) : (
              <button
                type="button"
                onClick={onOpenServers}
                className="inline-flex h-8 items-center gap-1.5 rounded-[6px] border border-[#323A49] bg-[#252B37] px-3 text-xs font-medium text-slate-200 transition hover:border-[#60A5FA] hover:text-white"
              >
                <Plus className="h-3.5 w-3.5 text-[#60A5FA]" />
                添加远程 SSH 主机
              </button>
            )}
          </div>
        </div>
      ) : (
        tabs.map((tab) => (
          <TabTerminalPane
            key={tab.id}
            tab={tab}
            visible={open && tab.id === activeTab?.id}
            autocompleteEnabled={autocompleteEnabled}
            history={historyMap[tab.serverId] ?? []}
            snippets={snippets}
            dirCacheRef={dirCacheRef}
            inFlightDirsRef={inFlightDirsRef}
            onStateChange={handleStateChange}
            onCwdChange={handleCwdChange}
            onRecordCommand={handleRecordCommand}
            onManageSnippets={() => setSnippetModalOpen(true)}
            onRegisterSearch={registerSearchHandler}
          />
        ))
      )}

      <SnippetManagerModal
        open={snippetModalOpen}
        defaultScope="host"
        onClose={() => setSnippetModalOpen(false)}
        onNotify={onNotify}
        onConfirm={onConfirm}
      />
    </section>
  );
}
