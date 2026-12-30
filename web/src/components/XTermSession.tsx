import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { closeWebSocketCleanly, compileSearchRegex } from '../utils';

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

function readCssVar(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function buildXtermTheme(): ITheme {
  return {
    background: readCssVar('--term-bg', 'rgb(13, 16, 20)'),
    foreground: readCssVar('--term-fg', 'rgb(215, 218, 224)'),
    cursor: readCssVar('--term-cursor', 'rgb(91, 140, 255)'),
    cursorAccent: readCssVar('--term-bg', 'rgb(13, 16, 20)'),
    selectionBackground: readCssVar('--term-selection', 'rgba(91, 140, 255, 0.25)'),
    black: readCssVar('--term-black', 'rgb(27, 31, 39)'),
    red: readCssVar('--term-red', 'rgb(224, 108, 117)'),
    green: readCssVar('--term-green', 'rgb(126, 198, 153)'),
    yellow: readCssVar('--term-yellow', 'rgb(229, 192, 123)'),
    blue: readCssVar('--term-blue', 'rgb(97, 175, 239)'),
    magenta: readCssVar('--term-magenta', 'rgb(198, 120, 221)'),
    cyan: readCssVar('--term-cyan', 'rgb(86, 182, 194)'),
    white: readCssVar('--term-white', 'rgb(171, 178, 191)'),
    brightBlack: readCssVar('--term-bright-black', 'rgb(92, 99, 112)'),
    brightRed: readCssVar('--term-bright-red', 'rgb(240, 128, 138)'),
    brightGreen: readCssVar('--term-bright-green', 'rgb(152, 214, 173)'),
    brightYellow: readCssVar('--term-bright-yellow', 'rgb(240, 206, 142)'),
    brightBlue: readCssVar('--term-bright-blue', 'rgb(124, 194, 250)'),
    brightMagenta: readCssVar('--term-bright-magenta', 'rgb(214, 149, 235)'),
    brightCyan: readCssVar('--term-bright-cyan', 'rgb(114, 203, 214)'),
    brightWhite: readCssVar('--term-bright-white', 'rgb(230, 237, 243)'),
  };
}

function buildSearchDecorations(): NonNullable<ISearchOptions['decorations']> {
  const accent = readCssVar('--term-cursor', 'rgb(91, 140, 255)');
  const warn = readCssVar('--term-yellow', 'rgb(229, 192, 123)');
  return {
    matchBackground: 'rgba(91, 140, 255, 0.25)',
    matchBorder: accent,
    matchOverviewRuler: accent,
    activeMatchBackground: 'rgba(229, 192, 123, 0.4)',
    activeMatchBorder: warn,
    activeMatchColorOverviewRuler: warn,
  };
}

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
    const term = termRef.current;
    if (!el || !fit || !term || !term.element?.isConnected) return;
    if (el.offsetParent === null || el.clientWidth < 16 || el.clientHeight < 16) return;
    // xterm v5 在渲染核心尚未完成首帧初始化或隐藏销毁时，fit() 读取 dimensions 会抛 TypeError
    const core = (
      term as unknown as {
        _core?: { _renderService?: { dimensions?: unknown } };
      }
    )._core;
    if (!core?._renderService?.dimensions) return;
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
        decorations: buildSearchDecorations(),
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

  useEffect(() => {
    const syncCursorBlink = () => {
      if (!termRef.current) return;
      termRef.current.options.cursorBlink = Boolean(
        visible && (typeof document === 'undefined' || !document.hidden),
      );
    };
    syncCursorBlink();
    document.addEventListener('visibilitychange', syncCursorBlink);
    return () => {
      document.removeEventListener('visibilitychange', syncCursorBlink);
    };
  }, [visible]);

  useEffect(() => {
    if (!visible || !fitRef.current || !containerRef.current) return;
    let raf2 = 0;
    const raf = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (!visibleRef.current) return;
        safeFit();
        const ws = wsRef.current;
        const term = termRef.current;
        if (ws && term && term.element?.isConnected && ws.readyState === WebSocket.OPEN && term.cols >= 20 && term.rows >= 5) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
        if (term?.element?.isConnected) term.focus();
      });
    });
    return () => {
      cancelAnimationFrame(raf);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [visible]);

  useEffect(() => {
    if (!containerRef.current) return;
    let disposed = false;

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: Boolean(
        visibleRef.current && (typeof document === 'undefined' || !document.hidden),
      ),
      scrollback: 5000,
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily:
        '"JetBrains Mono", "Cascadia Mono", "Cascadia Code", Consolas, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", monospace',
      theme: buildXtermTheme(),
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
    term.options.cursorBlink = Boolean(
      visibleRef.current && (typeof document === 'undefined' || !document.hidden),
    );

    const initialFitRaf = requestAnimationFrame(() => {
      if (!disposed) safeFit();
    });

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
      cancelAnimationFrame(initialFitRaf);
      if (connectTimer) window.clearTimeout(connectTimer);
      if (searchSyncTimer) window.clearTimeout(searchSyncTimer);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      ro.disconnect();
      disp.dispose();
      searchResDisp.dispose();
      searchAddon.dispose();
      closeWebSocketCleanly(ws);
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
    <div className="dv-term-panel relative flex min-h-0 flex-1 flex-col overflow-hidden border-t">
      <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden p-3" />

      {searchOpen && (
        <div
          role="search"
          aria-label="终端输出搜索"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closeSearchBar();
            } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
              e.preventDefault();
              searchInputRef.current?.focus();
              searchInputRef.current?.select();
            }
          }}
          className="dv-rise-in absolute right-3 top-3 z-20 flex items-center gap-1 rounded-lg border border-term-line bg-term-surface px-2 py-1 text-xs text-term-fg shadow-lg"
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-term-muted" />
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
            className={`font-mono-code h-6 w-44 rounded-sm border bg-term-bg px-2 text-xs text-term-fg placeholder:text-term-muted focus:outline-none ${
              searchInvalid
                ? 'border-danger focus:border-danger'
                : 'border-term-line focus:border-accent'
            }`}
          />
          {matchLabel && (
            <span
              className={`tabular-nums min-w-[38px] text-center text-caption ${
                searchInvalid || matchState.count === 0 ? 'text-danger-fg' : 'text-term-muted'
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
            className={`font-mono-code inline-flex h-6 w-6 items-center justify-center rounded-sm border text-caption font-semibold transition ${
              caseSensitive
                ? 'border-accent/50 bg-accent-soft text-accent-fg'
                : 'border-transparent text-term-muted hover:bg-term-surface-2 hover:text-term-fg'
            }`}
          >
            Aa
          </button>
          <button
            type="button"
            aria-pressed={useRegex}
            onClick={() => setUseRegex((v) => !v)}
            title="使用正则表达式"
            className={`font-mono-code inline-flex h-6 w-6 items-center justify-center rounded-sm border text-caption font-semibold transition ${
              useRegex
                ? 'border-accent/50 bg-accent-soft text-accent-fg'
                : 'border-transparent text-term-muted hover:bg-term-surface-2 hover:text-term-fg'
            }`}
          >
            .*
          </button>
          <span className="h-3.5 w-px bg-term-line" aria-hidden="true" />
          <button
            type="button"
            disabled={!searchQuery || searchInvalid}
            onClick={() => runSearch('prev', searchQuery, false)}
            title="上一个匹配 (Shift+Enter)"
            aria-label="上一个匹配"
            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-term-muted transition hover:bg-term-surface-2 hover:text-term-fg disabled:opacity-35"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!searchQuery || searchInvalid}
            onClick={() => runSearch('next', searchQuery, false)}
            title="下一个匹配 (Enter)"
            aria-label="下一个匹配"
            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-term-muted transition hover:bg-term-surface-2 hover:text-term-fg disabled:opacity-35"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={closeSearchBar}
            title="关闭搜索 (Esc)"
            aria-label="关闭搜索"
            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-term-muted transition hover:bg-term-surface-2 hover:text-term-fg"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
});

export default XTermSession;
