import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { compileSearchRegex } from '../utils';

export type TermConnState = 'connecting' | 'connected' | 'closed';

export interface XTermSessionHandle {
  send: (data: string) => void;
  focus: () => void;
  openSearch: () => void;
  isAlternateBuffer: () => boolean;
}

interface Props {
  buildWsUrl: (cols: number, rows: number) => string;
  connectKey: string;
  visible?: boolean;
  onStateChange?: (state: TermConnState) => void;
  onInput?: (data: string) => void;
  onOutput?: (text: string) => void;
  customKeyEventHandler?: (ev: KeyboardEvent) => boolean;
}

const XTERM_THEME = {
  background: '#181C24',
  foreground: '#E5E7EB',
  cursor: '#60A5FA',
  selectionBackground: '#2563EB66',
  black: '#1F2937',
  red: '#F87171',
  green: '#4ADE80',
  yellow: '#FBBF24',
  blue: '#60A5FA',
  magenta: '#C084FC',
  cyan: '#22D3EE',
  white: '#F8FAFC',
};

const SEARCH_DECORATIONS: NonNullable<ISearchOptions['decorations']> = {
  matchBackground: '#1E3A5F',
  matchBorder: '#60A5FA',
  matchOverviewRuler: '#60A5FA',
  activeMatchBackground: '#B45309',
  activeMatchBorder: '#FBBF24',
  activeMatchColorOverviewRuler: '#FBBF24',
};

const XTermSession = forwardRef<XTermSessionHandle, Props>(function XTermSession(
  {
    buildWsUrl,
    connectKey,
    visible = true,
    onStateChange,
    onInput,
    onOutput,
    customKeyEventHandler,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [searchInvalid, setSearchInvalid] = useState(false);
  const [matchState, setMatchState] = useState<{ index: number; count: number }>({
    index: -1,
    count: 0,
  });

  // 通过 ref 保存易变回调，避免切换提示/状态时重连 WebSocket。
  const buildWsUrlRef = useRef(buildWsUrl);
  const onStateChangeRef = useRef(onStateChange);
  const onInputRef = useRef(onInput);
  const onOutputRef = useRef(onOutput);
  const customKeyRef = useRef(customKeyEventHandler);
  const visibleRef = useRef(visible);

  useEffect(() => {
    buildWsUrlRef.current = buildWsUrl;
    onStateChangeRef.current = onStateChange;
    onInputRef.current = onInput;
    onOutputRef.current = onOutput;
    customKeyRef.current = customKeyEventHandler;
    visibleRef.current = visible;
  });

  const safeFit = () => {
    const el = containerRef.current;
    const fit = fitRef.current;
    if (!el || !fit || el.clientWidth < 10 || el.clientHeight < 10) return;
    try {
      fit.fit();
    } catch {
      // 忽略显隐切换或卸载瞬间的 fit 竞态错误。
    }
  };

  const openSearchBar = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false);
    setSearchInvalid(false);
    setMatchState({ index: -1, count: 0 });
    searchAddonRef.current?.clearDecorations();
    termRef.current?.clearSelection();
    termRef.current?.focus();
  }, []);

  const runSearch = useCallback(
    (direction: 'next' | 'prev', query = searchQuery, incremental = false) => {
      const addon = searchAddonRef.current;
      if (!addon) return;
      if (!query) {
        setSearchInvalid(false);
        setMatchState({ index: -1, count: 0 });
        addon.clearDecorations();
        termRef.current?.clearSelection();
        return;
      }
      if (useRegex) {
        const checked = compileSearchRegex(query, true, caseSensitive ? '' : 'i');
        if (checked.invalid) {
          setSearchInvalid(true);
          setMatchState({ index: -1, count: 0 });
          addon.clearDecorations();
          return;
        }
      }
      setSearchInvalid(false);
      const opts: ISearchOptions = {
        caseSensitive,
        regex: useRegex,
        incremental,
        decorations: SEARCH_DECORATIONS,
      };
      try {
        if (direction === 'prev') {
          addon.findPrevious(query, opts);
        } else {
          addon.findNext(query, opts);
        }
      } catch {
        setSearchInvalid(true);
      }
    },
    [searchQuery, caseSensitive, useRegex],
  );

  const runSearchRef = useRef(runSearch);
  const searchOpenRef = useRef(searchOpen);
  const searchQueryRef = useRef(searchQuery);
  useEffect(() => {
    runSearchRef.current = runSearch;
    searchOpenRef.current = searchOpen;
    searchQueryRef.current = searchQuery;
  }, [runSearch, searchOpen, searchQuery]);

  // 搜索条件变动时即时增量查找。
  useEffect(() => {
    if (!searchOpen) return;
    runSearch('next', searchQuery, true);
  }, [searchOpen, searchQuery, caseSensitive, useRegex, runSearch]);

  useImperativeHandle(ref, () => ({
    send: (data: string) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(data);
    },
    focus: () => {
      termRef.current?.focus();
    },
    openSearch: openSearchBar,
    isAlternateBuffer: () => termRef.current?.buffer.active.type === 'alternate',
  }));

  // 从隐藏标签页切回时重新适配终端尺寸并聚焦。
  useEffect(() => {
    if (!visible || !fitRef.current || !containerRef.current) return;
    const raf = requestAnimationFrame(() => {
      safeFit();
      const ws = wsRef.current;
      const term = termRef.current;
      if (ws && term && ws.readyState === WebSocket.OPEN && term.cols >= 20 && term.rows >= 5) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
      term?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [visible]);

  useEffect(() => {
    if (!containerRef.current) return;
    let disposed = false;

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      scrollback: 5000,
      fontSize: 13,
      lineHeight: 1.28,
      fontFamily:
        '"JetBrains Mono", "Cascadia Mono", "Cascadia Code", Consolas, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", monospace',
      theme: XTERM_THEME,
    });
    setMatchState({ index: -1, count: 0 });
    setSearchInvalid(false);
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    const searchResDisp = searchAddon.onDidChangeResults((ev) => {
      if (disposed) return;
      setMatchState({ index: ev.resultIndex, count: ev.resultCount });
    });

    term.attachCustomKeyEventHandler((ev) => {
      if (
        ev.type === 'keydown' &&
        !ev.isComposing &&
        (ev.ctrlKey || ev.metaKey) &&
        !ev.altKey &&
        !ev.shiftKey &&
        ev.key.toLowerCase() === 'f'
      ) {
        ev.preventDefault();
        openSearchBar();
        return false;
      }
      if (customKeyRef.current) {
        return customKeyRef.current(ev);
      }
      return true;
    });
    term.open(containerRef.current);
    fitRef.current = fitAddon;
    searchAddonRef.current = searchAddon;
    termRef.current = term;

    safeFit();

    onStateChangeRef.current?.('connecting');
    const url = buildWsUrlRef.current(Math.max(20, term.cols), Math.max(5, term.rows));
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    const decoder = new TextDecoder();
    let markedConnected = false;
    let closedMsgShown = false;
    let connectTimer = 0;
    let searchSyncTimer = 0;
    let initialSearchSynced = false;

    const clearConnectTimer = () => {
      if (connectTimer) {
        window.clearTimeout(connectTimer);
        connectTimer = 0;
      }
    };

    const scheduleInitialSearchSync = () => {
      if (initialSearchSynced || !searchOpenRef.current || !searchQueryRef.current) return;
      if (searchSyncTimer) window.clearTimeout(searchSyncTimer);
      searchSyncTimer = window.setTimeout(() => {
        searchSyncTimer = 0;
        if (!disposed && searchOpenRef.current && searchQueryRef.current) {
          initialSearchSynced = true;
          runSearchRef.current('next', searchQueryRef.current, true);
        }
      }, 150);
    };

    ws.onopen = () => {
      if (disposed) return;
      ws.send(JSON.stringify({ type: 'resize', cols: Math.max(20, term.cols), rows: Math.max(5, term.rows) }));
      connectTimer = window.setTimeout(() => {
        connectTimer = 0;
        if (!disposed && !markedConnected && ws.readyState === WebSocket.OPEN) {
          markedConnected = true;
          onStateChangeRef.current?.('connected');
          if (visibleRef.current) term.focus();
        }
      }, 280);
    };
    ws.onmessage = (ev) => {
      if (disposed) return;
      clearConnectTimer();
      if (!markedConnected) {
        markedConnected = true;
        onStateChangeRef.current?.('connected');
        if (visibleRef.current) term.focus();
      }
      if (typeof ev.data === 'string') {
        term.write(ev.data);
        onOutputRef.current?.(ev.data);
      } else {
        const text = decoder.decode(new Uint8Array(ev.data), { stream: true });
        term.write(text);
        if (text) onOutputRef.current?.(text);
      }
      scheduleInitialSearchSync();
    };
    ws.onclose = () => {
      if (disposed) return;
      clearConnectTimer();
      const tail = decoder.decode();
      if (tail) {
        term.write(tail);
        onOutputRef.current?.(tail);
      }
      onStateChangeRef.current?.('closed');
      if (!closedMsgShown) {
        closedMsgShown = true;
        term.writeln('\r\n\x1b[90m[终端会话已断开]\x1b[0m');
      }
    };
    ws.onerror = () => {
      if (disposed) return;
      clearConnectTimer();
      onStateChangeRef.current?.('closed');
      if (!closedMsgShown) {
        closedMsgShown = true;
        term.writeln('\r\n\x1b[31m[WebSocket 连接失败]\x1b[0m');
      }
    };

    const disp = term.onData((data) => {
      if (!disposed && ws.readyState === WebSocket.OPEN) {
        onInputRef.current?.(data);
        ws.send(data);
      }
    });

    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (disposed) return;
        safeFit();
        if (ws.readyState === WebSocket.OPEN && term.cols >= 20 && term.rows >= 5) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      });
    });
    ro.observe(containerRef.current);

    return () => {
      disposed = true;
      if (connectTimer) window.clearTimeout(connectTimer);
      if (searchSyncTimer) window.clearTimeout(searchSyncTimer);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      ro.disconnect();
      disp.dispose();
      searchResDisp.dispose();
      searchAddon.dispose();
      ws.close();
      term.dispose();
      wsRef.current = null;
      termRef.current = null;
      fitRef.current = null;
      searchAddonRef.current = null;
    };
  }, [connectKey, openSearchBar]);

  const matchLabel = searchInvalid
    ? '语法错误'
    : !searchQuery
      ? ''
      : matchState.count === 0
        ? '0/0'
        : matchState.index < 0
          ? `${matchState.count}+`
          : `${matchState.index + 1}/${matchState.count}`;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[#181C24]">
      <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden px-3 py-1.5" />

      {searchOpen && (
        <div
          role="search"
          aria-label="终端输出搜索"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              closeSearchBar();
            } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
              e.preventDefault();
              searchInputRef.current?.focus();
              searchInputRef.current?.select();
            }
          }}
          className="absolute right-3 top-2 z-20 flex items-center gap-1 rounded-[7px] border border-[#344056] bg-[#1E2431]/95 px-2 py-1 text-xs text-slate-200 shadow-lg backdrop-blur-xs"
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                runSearch(e.shiftKey ? 'prev' : 'next', searchQuery, false);
              }
            }}
            placeholder="搜索终端输出…"
            aria-label="搜索终端输出"
            className={`font-mono-code h-6 w-44 rounded-[4px] border bg-[#13171F] px-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none ${
              searchInvalid
                ? 'border-rose-500 focus:border-rose-400'
                : 'border-[#2E374A] focus:border-[#3B82F6]'
            }`}
          />
          {matchLabel && (
            <span
              className={`tabular-nums min-w-[38px] text-center text-[11px] ${
                searchInvalid || matchState.count === 0 ? 'text-rose-400' : 'text-slate-400'
              }`}
            >
              {matchLabel}
            </span>
          )}
          <button
            type="button"
            aria-pressed={caseSensitive}
            onClick={() => setCaseSensitive((v) => !v)}
            title="区分大小写"
            className={`font-mono-code inline-flex h-6 w-6 items-center justify-center rounded-[4px] border text-[11px] font-semibold transition ${
              caseSensitive
                ? 'border-[#3B82F6] bg-[#2563EB]/30 text-[#93C5FD]'
                : 'border-transparent text-slate-400 hover:bg-white/10 hover:text-slate-200'
            }`}
          >
            Aa
          </button>
          <button
            type="button"
            aria-pressed={useRegex}
            onClick={() => setUseRegex((v) => !v)}
            title="使用正则表达式"
            className={`font-mono-code inline-flex h-6 w-6 items-center justify-center rounded-[4px] border text-[11px] font-semibold transition ${
              useRegex
                ? 'border-[#3B82F6] bg-[#2563EB]/30 text-[#93C5FD]'
                : 'border-transparent text-slate-400 hover:bg-white/10 hover:text-slate-200'
            }`}
          >
            .*
          </button>
          <span className="h-3.5 w-px bg-[#2E374A]" aria-hidden="true" />
          <button
            type="button"
            disabled={!searchQuery || searchInvalid}
            onClick={() => runSearch('prev', searchQuery, false)}
            title="上一个匹配 (Shift+Enter)"
            aria-label="上一个匹配"
            className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100 disabled:opacity-35"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!searchQuery || searchInvalid}
            onClick={() => runSearch('next', searchQuery, false)}
            title="下一个匹配 (Enter)"
            aria-label="下一个匹配"
            className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100 disabled:opacity-35"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={closeSearchBar}
            title="关闭搜索 (Esc)"
            aria-label="关闭搜索"
            className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
});

export default XTermSession;
