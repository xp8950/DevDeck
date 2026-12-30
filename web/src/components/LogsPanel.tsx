import { lazy, memo, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Pause,
  Play,
  PlugZap,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  WrapText,
} from 'lucide-react';
import { api } from '../api';
import {
  advanceLogWatermark,
  createLogWatermark,
  createResumeDeduper,
} from '../logsReconnect';
import { selectDiagnosticLogs } from '../logDiagnose';
import { useAutoScroll } from '../hooks/useAutoScroll';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useLogFontSize } from '../hooks/useLogFontSize';
import { useTrayHibernation } from '../hooks/useTrayHibernation';
import { useVirtualRows } from '../hooks/useVirtualRows';
import type { LogEntry, LogLevel, NotifyFn } from '../types';
import {
  closeWebSocketCleanly,
  compileSearchRegex,
  computeCenteredScrollTop,
  computeLogRowHeight,
  detectLogLevel,
  errorMessage,
  formatShortTime,
  isEditableTarget,
  isStackTraceLine,
  logLevelBadgeClass,
  logRowToneClass,
  stripAnsi,
} from '../utils';
import LogFontSizeControl from './LogFontSizeControl';
import SearchInput from './SearchInput';
import SegmentedControl from './SegmentedControl';
import Select from './Select';
import GradientText from './fx/GradientText';
import GradualBlur from './fx/GradualBlur';
import LatticeLoader from './fx/LatticeLoader';
import { useFxLevel } from './fx/useFxLevel';

const ContainerLogAIPanel = lazy(() => import('./ContainerLogAIPanel'));

interface Props {
  serverId: string;
  containerId: string;
  containerName: string;
  containerImage?: string;
  containerStatus?: string;
  aiTick?: number;
  hotkeysDisabled?: boolean;
  onOpenAISettings?: () => void;
  onNotify: NotifyFn;
}

interface RichLogEntry extends LogEntry {
  id: number;
  level: LogLevel;
  stackTrace: boolean;
}

const MAX_LINES = 5000;

interface LogRowProps {
  entry: RichLogEntry;
  rowHeight: number;
  showTimestamps: boolean;
  wrapLines: boolean;
  highlighted: boolean;
  highlightRe: RegExp | null;
}

const LogRow = memo(function LogRow({
  entry,
  rowHeight,
  showTimestamps,
  wrapLines,
  highlighted,
  highlightRe,
}: LogRowProps) {
  const content = useMemo<ReactNode>(() => {
    if (!highlightRe) return entry.line;
    highlightRe.lastIndex = 0;
    const parts: ReactNode[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = highlightRe.exec(entry.line)) !== null && guard < 60) {
      guard++;
      if (m[0].length === 0) {
        highlightRe.lastIndex++;
        continue;
      }
      if (m.index > last) parts.push(entry.line.slice(last, m.index));
      parts.push(
        <mark key={m.index} className="rounded-sm bg-warning-soft px-0.5 font-medium text-warning-fg">
          {m[0]}
        </mark>,
      );
      last = m.index + m[0].length;
    }
    if (last < entry.line.length) parts.push(entry.line.slice(last));
    return parts.length > 0 ? parts : entry.line;
  }, [entry.line, highlightRe]);

  return (
    <div
      data-log-id={entry.id}
      style={!wrapLines ? { height: `${rowHeight}px` } : undefined}
      className={`flex transition-colors hover:bg-surface-2 ${
        wrapLines ? 'dv-log-row w-full items-stretch' : 'w-max min-w-full items-center overflow-y-hidden'
      } ${highlighted ? 'dv-row-error-flash' : ''} ${logRowToneClass(
        entry.level,
        entry.stackTrace,
        highlighted,
        entry.id % 2 === 0,
      )}`}
    >
      <span className="flex h-full w-12 shrink-0 select-none items-center justify-end border-r border-line bg-surface-2/60 px-2 py-[2px] text-right text-xs tabular-nums text-fg-3">
        {entry.id}
      </span>
      {showTimestamps && (
        <span className="flex h-full w-[100px] shrink-0 select-none items-center border-r border-line px-2 py-[3px] text-xs tabular-nums text-fg-3">
          {formatShortTime(entry.ts)}
        </span>
      )}
      <span className="flex h-full w-14 shrink-0 select-none items-center justify-center py-[3px]">
        <span className={`rounded-sm px-1.5 text-xs font-semibold leading-4 ${logLevelBadgeClass(entry.level)}`}>
          {entry.level}
        </span>
      </span>
      <span
        className={`min-w-0 flex-1 px-2.5 py-[3px] ${
          wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
        }`}
      >
        {content}
      </span>
    </div>
  );
});

export default function LogsPanel({
  serverId,
  containerId,
  containerName,
  containerImage,
  containerStatus,
  aiTick = 0,
  hotkeysDisabled,
  onOpenAISettings,
  onNotify,
}: Props) {
  const [fontSize, setFontSize] = useLogFontSize();
  const [entries, setEntries] = useState<RichLogEntry[]>([]);
  const [status, setStatus] = useState<'connecting' | 'live' | 'ended' | 'error'>('connecting');
  const [errorMsg, setErrorMsg] = useState('');
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [wrapLines, setWrapLines] = useState(false);
  const [streamFilter, setStreamFilter] = useState<'all' | 'stdout' | 'stderr'>('all');
  const [levelFilter, setLevelFilter] = useState<'all' | 'ERR' | 'WARN'>('all');
  const [hideDebug, setHideDebug] = useState(false);
  const [tail, setTail] = useState(300);
  const hibernated = useTrayHibernation(25_000);
  const { enabled: fxEnabled } = useFxLevel();
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [useRegex, setUseRegex] = useState(false);
  const [matchCursor, setMatchCursor] = useState(-1);
  const [reconnectTick, setReconnectTick] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiTriggerSeq, setAiTriggerSeq] = useState(0);

  // 切换主机或容器时清零自动触发序号，避免侧栏开启状态下点击其他容器自动消耗大模型额度。
  useEffect(() => {
    setAiTriggerSeq(0);
  }, [serverId, containerId]);

  const seqRef = useRef(0);
  const pausedRef = useRef(paused);
  const pendingRef = useRef<RichLogEntry[]>([]);
  const batchRef = useRef<RichLogEntry[]>([]);
  const flushTimerRef = useRef<number>(0);
  const mountedRef = useRef(true);
  const highlightTimerRef = useRef<number>(0);
  const wasHibernatedRef = useRef(false);
  const hibernatedRef = useRef(hibernated);
  hibernatedRef.current = hibernated;
  const watermarkRef = useRef(createLogWatermark());

  const lastEntryId = entries.length > 0 ? entries[entries.length - 1].id : 0;
  const { scrollRef, onScroll } = useAutoScroll(lastEntryId, autoScroll, paused, setAutoScroll);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    if (autoScroll && !paused && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [wrapLines, fontSize, autoScroll, paused, scrollRef]);

  useEffect(() => {
    setMatchCursor(-1);
  }, [deferredSearch, useRegex, streamFilter, levelFilter, hideDebug]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      if (flushTimerRef.current) window.clearTimeout(flushTimerRef.current);
    };
  }, []);

  // 切换容器、初始行数或手动重连时重置日志缓冲区
  useEffect(() => {
    wasHibernatedRef.current = false;
    watermarkRef.current = createLogWatermark();
    seqRef.current = 0;
    setEntries([]);
    setPaused(false);
    pausedRef.current = false;
    setAutoScroll(true);
    pendingRef.current = [];
    batchRef.current = [];
    if (flushTimerRef.current) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = 0;
    }
    setErrorMsg('');
    setStatus('connecting');
    setHighlightId(null);
    setMatchCursor(-1);
    if (highlightTimerRef.current) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = 0;
    }
  }, [serverId, containerId, tail, reconnectTick]);

  // 管理实时日志 WebSocket：托盘休眠时释放远端 SSH 会话通道，恢复可见时基于水位增量衔接不丢现场
  useEffect(() => {
    if (hibernated) {
      wasHibernatedRef.current = true;
      return;
    }

    let disposed = false;
    const isResume = wasHibernatedRef.current;
    wasHibernatedRef.current = false;
    const acceptEntry = isResume ? createResumeDeduper(watermarkRef.current) : null;
    setErrorMsg('');
    setStatus('connecting');

    const flushBatchNow = () => {
      if (disposed || batchRef.current.length === 0) return;
      const take = batchRef.current.splice(0, batchRef.current.length);
      if (pausedRef.current) {
        pendingRef.current.push(...take);
        if (pendingRef.current.length > MAX_LINES) {
          pendingRef.current = pendingRef.current.slice(-MAX_LINES);
        }
        return;
      }
      setEntries((prev) => {
        const next = prev.concat(take);
        return next.length > MAX_LINES ? next.slice(-MAX_LINES) : next;
      });
    };

    const scheduleFlush = () => {
      if (document.hidden || flushTimerRef.current) return;
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = 0;
        if (document.hidden) return;
        flushBatchNow();
      }, 120);
    };

    const onVisibilityChange = () => {
      if (!document.hidden && batchRef.current.length > 0) {
        if (flushTimerRef.current) {
          window.clearTimeout(flushTimerRef.current);
          flushTimerRef.current = 0;
        }
        flushBatchNow();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const ws = new WebSocket(api.logsWsUrl(serverId, containerId, tail, true));

    ws.onmessage = (ev) => {
      if (disposed) return;
      try {
        const msg = JSON.parse(ev.data as string);
        if (msg.type === 'ready') {
          setStatus('live');
        } else if (msg.type === 'logs' && Array.isArray(msg.entries)) {
          const enriched: RichLogEntry[] = [];
          for (const e of msg.entries as LogEntry[]) {
            const cleanLine = stripAnsi(e.line);
            if (acceptEntry) {
              if (!acceptEntry(e.ts, e.stream, cleanLine)) continue;
            } else {
              advanceLogWatermark(watermarkRef.current, e.ts, e.stream, cleanLine);
            }
            enriched.push({
              ...e,
              line: cleanLine,
              id: ++seqRef.current,
              level: detectLogLevel(cleanLine),
              stackTrace: isStackTraceLine(cleanLine),
            });
          }
          if (enriched.length === 0) return;
          if (pausedRef.current) {
            pendingRef.current.push(...enriched);
            if (pendingRef.current.length > MAX_LINES) {
              pendingRef.current = pendingRef.current.slice(-MAX_LINES);
            }
          } else {
            batchRef.current.push(...enriched);
            if (batchRef.current.length > MAX_LINES) {
              batchRef.current.splice(0, batchRef.current.length - MAX_LINES);
            }
            scheduleFlush();
          }
        } else if (msg.type === 'end') {
          setStatus('ended');
        } else if (msg.type === 'error') {
          setStatus('error');
          setErrorMsg(msg.message || '日志流异常');
        }
      } catch {
        // 忽略格式异常的消息。
      }
    };

    ws.onerror = () => {
      if (disposed) return;
      setStatus('error');
      setErrorMsg('无法连接日志流 WebSocket');
    };

    ws.onclose = () => {
      if (disposed) return;
      setStatus((cur) => (cur === 'live' || cur === 'connecting' ? 'ended' : cur));
    };

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (flushTimerRef.current) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = 0;
      }
      if (hibernatedRef.current && batchRef.current.length > 0) {
        const take = batchRef.current.splice(0, batchRef.current.length);
        if (pausedRef.current) {
          pendingRef.current.push(...take);
          if (pendingRef.current.length > MAX_LINES) {
            pendingRef.current = pendingRef.current.slice(-MAX_LINES);
          }
        } else {
          setEntries((prev) => {
            const next = prev.concat(take);
            return next.length > MAX_LINES ? next.slice(-MAX_LINES) : next;
          });
        }
      } else {
        batchRef.current = [];
      }
      closeWebSocketCleanly(ws);
    };
  }, [serverId, containerId, tail, reconnectTick, hibernated]);

  const togglePause = useCallback(() => {
    const nextPaused = !pausedRef.current;
    pausedRef.current = nextPaused;
    setPaused(nextPaused);
    if (!nextPaused) {
      const merged = batchRef.current.splice(0).concat(pendingRef.current.splice(0));
      if (merged.length > 0) {
        setEntries((prev) => {
          const next = prev.concat(merged);
          return next.length > MAX_LINES ? next.slice(-MAX_LINES) : next;
        });
      }
    }
  }, []);

  const clearLogs = () => {
    batchRef.current = [];
    pendingRef.current = [];
    if (flushTimerRef.current) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = 0;
    }
    setEntries([]);
    setMatchCursor(-1);
    setHighlightId(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || hotkeysDisabled || e.ctrlKey || e.metaKey || e.altKey || isEditableTarget(e.target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) return;
      if (e.key.toLowerCase() === 'p') togglePause();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hotkeysDisabled, togglePause]);

  const { re: matchRe, highlightRe, invalid: invalidRegex } = useMemo(() => {
    const compiled = compileSearchRegex(deferredSearch, useRegex, 'i');
    return {
      re: compiled.re,
      highlightRe: compiled.re ? new RegExp(compiled.re.source, 'gi') : null,
      invalid: compiled.invalid,
    };
  }, [deferredSearch, useRegex]);

  const debugCount = useMemo(() => {
    let n = 0;
    for (const e of entries) {
      if (e.level === 'DEBUG') n++;
    }
    return n;
  }, [entries]);

  const filtered = useMemo(() => {
    let keepStack = false;
    return entries.filter((e) => {
      if (streamFilter !== 'all' && e.stream !== streamFilter) {
        keepStack = false;
        return false;
      }
      if (levelFilter === 'all' && hideDebug && e.level === 'DEBUG') return false;
      if (levelFilter !== 'all') {
        if (e.level === levelFilter) {
          keepStack = true;
        } else if (keepStack && e.stackTrace) {
          // 保留紧跟在匹配错误后的异常堆栈行。
        } else {
          keepStack = false;
          return false;
        }
      }
      if (!matchRe) return true;
      const hay = useRegex && e.line.length > 8192 ? e.line.slice(0, 8192) : e.line;
      return matchRe.test(hay);
    });
  }, [entries, streamFilter, levelFilter, hideDebug, matchRe, useRegex]);

  const rowHeight = useMemo(() => computeLogRowHeight(fontSize), [fontSize]);
  const virtualWindow = useVirtualRows(scrollRef, {
    count: wrapLines ? 0 : filtered.length,
    rowHeight,
    overscan: 14,
    threshold: 80,
    resetKey: `${serverId}:${containerId}`,
  });

  const { errorIds, errorIndices } = useMemo(() => {
    const ids: number[] = [];
    const indices: number[] = [];
    for (let i = 0; i < filtered.length; i++) {
      if (filtered[i].level === 'ERR') {
        ids.push(filtered[i].id);
        indices.push(i);
      }
    }
    return { errorIds: ids, errorIndices: indices };
  }, [filtered]);

  const scrollToFilteredIndex = useCallback(
    (targetIdx: number) => {
      if (targetIdx < 0 || targetIdx >= filtered.length) return;
      const targetId = filtered[targetIdx].id;
      setAutoScroll(false);
      setHighlightId(targetId);
      const el = scrollRef.current;
      if (el) {
        const domRow = el.querySelector<HTMLElement>(`[data-log-id="${targetId}"]`);
        if (wrapLines) {
          domRow?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else if (
          virtualWindow.virtualized &&
          (targetIdx < virtualWindow.startIndex || targetIdx >= virtualWindow.endIndex || !domRow)
        ) {
          el.scrollTop = computeCenteredScrollTop(targetIdx, rowHeight, el.clientHeight);
        } else if (domRow) {
          domRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else {
          el.scrollTop = computeCenteredScrollTop(targetIdx, rowHeight, el.clientHeight);
        }
      }
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightId((cur) => (cur === targetId ? null : cur));
      }, 2200);
    },
    [filtered, wrapLines, virtualWindow, rowHeight, scrollRef, setAutoScroll],
  );

  const jumpToLatestError = () => {
    if (errorIndices.length === 0) return;
    scrollToFilteredIndex(errorIndices[errorIndices.length - 1]);
  };

  const jumpSearchMatch = useCallback(
    (delta: 1 | -1) => {
      if (filtered.length === 0) return;
      const nextIdx =
        matchCursor < 0
          ? delta > 0
            ? 0
            : filtered.length - 1
          : (matchCursor + delta + filtered.length) % filtered.length;
      setMatchCursor(nextIdx);
      scrollToFilteredIndex(nextIdx);
    },
    [filtered.length, matchCursor, scrollToFilteredIndex],
  );

  const handleDownload = async () => {
    setDownloading(true);
    try {
      const blob = await api.downloadLogsBlob(serverId, containerId, tail);
      const objUrl = URL.createObjectURL(blob);
      const safeName = (containerName || 'container').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = `${safeName}-tail${tail}.log`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
    } catch (e) {
      if (mountedRef.current) onNotify(false, errorMessage(e, '下载日志失败'));
    } finally {
      if (mountedRef.current) setDownloading(false);
    }
  };

  const [moreOpen, setMoreOpen] = useState(false);
  const [moreAlign, setMoreAlign] = useState<'left' | 'right'>('right');
  const moreRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const closeMore = useCallback(() => setMoreOpen(false), []);
  useEscapeKey(moreOpen, closeMore);
  useClickOutside(moreRef, moreOpen, closeMore);

  const hasExtraFilter =
    streamFilter !== 'all' ||
    tail !== 300 ||
    (hideDebug && levelFilter === 'all') ||
    !showTimestamps;

  const latestLogsRef = useRef({ entries, filtered, levelFilter, streamFilter, search });
  useEffect(() => {
    latestLogsRef.current = { entries, filtered, levelFilter, streamFilter, search };
  }, [entries, filtered, levelFilter, streamFilter, search]);

  const captureDiagnosticSnapshot = useCallback(() => {
    const cur = latestLogsRef.current;
    return selectDiagnosticLogs(cur.entries, cur.filtered, {
      levelFilter: cur.levelFilter,
      streamFilter: cur.streamFilter,
      search: cur.search,
    });
  }, []);

  const toggleClass = (active: boolean) =>
    `dv-btn-secondary ${active ? 'border-accent-border bg-accent-soft text-accent-fg' : 'text-fg-2'}`;

  return (
    <div ref={paneRef} className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-surface-2 px-3 py-1.5">
        <div
          className="flex min-w-[110px] max-w-[280px] flex-1 items-center gap-1"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' && search.trim() && !invalidRegex && filtered.length > 0) {
              e.preventDefault();
              jumpSearchMatch(e.shiftKey ? -1 : 1);
            }
          }}
        >
          <SearchInput
            compact
            value={search}
            onChange={setSearch}
            placeholder={useRegex ? '正则过滤…' : '搜索关键词…'}
            ariaLabel="搜索日志"
            className="min-w-0 flex-1"
            inputClassName={invalidRegex ? 'border-danger/60' : ''}
            rightSlot={
              <button
                type="button"
                aria-pressed={useRegex}
                aria-label="切换正则表达式"
                onClick={() => setUseRegex((v) => !v)}
                title="切换正则表达式"
                className={`rounded-sm px-1 py-0.5 font-mono-code text-xs font-semibold leading-none transition ${
                  useRegex ? 'bg-accent-solid text-white' : 'bg-sunken text-fg-3 hover:bg-line'
                }`}
              >
                .*
              </button>
            }
          />
          {Boolean(search.trim() && !invalidRegex && filtered.length > 0) && (
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => jumpSearchMatch(-1)}
                title="上一处匹配 (Shift+Enter)"
                aria-label="上一处匹配"
                className="dv-btn-secondary h-7 w-6 px-0 text-fg-2"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => jumpSearchMatch(1)}
                title="下一处匹配 (Enter)"
                aria-label="下一处匹配"
                className="dv-btn-secondary h-7 w-6 px-0 text-fg-2"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        <SegmentedControl
          size="xs"
          ariaLabel="日志级别筛选"
          value={levelFilter}
          onChange={(lv) => setLevelFilter((cur) => (cur === lv && lv !== 'all' ? 'all' : lv))}
          options={[
            { value: 'all', label: '全部' },
            { value: 'ERR', label: '错误', activeClass: 'bg-danger-solid text-white' },
            { value: 'WARN', label: '警告', activeClass: 'bg-warning-solid text-white' },
          ]}
        />

        <button
          type="button"
          aria-label={`跳转到最近错误（共 ${errorIds.length} 条）`}
          title={`跳转到最近错误（共 ${errorIds.length} 条）`}
          onClick={jumpToLatestError}
          disabled={errorIds.length === 0}
          className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border px-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
            errorIds.length > 0
              ? 'dv-soft-danger-hover border-danger-border bg-danger-soft font-semibold text-danger-fg'
              : 'border-line bg-surface text-fg-3'
          }`}
        >
          <AlertTriangle className="h-3 w-3" />
          <span key={errorIds.length} className={`tabular-nums ${fxEnabled && errorIds.length > 0 ? 'dv-badge-bump' : ''}`}>
            {errorIds.length}
          </span>
        </button>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-pressed={wrapLines}
            aria-label={wrapLines ? '切换为横向滚动' : '切换为自动换行'}
            onClick={() => setWrapLines((v) => !v)}
            title={wrapLines ? '切换为横向滚动（长 JSON 更清晰）' : '切换为自动换行'}
            className={`${toggleClass(wrapLines)} h-7 w-7 px-0`}
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            aria-pressed={autoScroll}
            aria-label="自动滚到底部"
            onClick={() => setAutoScroll((v) => !v)}
            title={autoScroll ? '关闭自动跟随' : '开启自动跟随'}
            className={`${toggleClass(autoScroll)} h-7 w-7 px-0`}
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={clearLogs}
            aria-label="清空日志"
            title="清空日志"
            className="dv-btn-secondary h-7 w-7 px-0 text-fg-2"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>

          <div ref={moreRef} className="relative">
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
              aria-label="更多日志选项"
              title="筛选与显示设置"
              onClick={() => {
                setMoreOpen((v) => {
                  const next = !v;
                  if (next && moreRef.current && paneRef.current) {
                    const btnRect = moreRef.current.getBoundingClientRect();
                    const paneRect = paneRef.current.getBoundingClientRect();
                    setMoreAlign(btnRect.right - paneRect.left < 248 ? 'left' : 'right');
                  }
                  return next;
                });
              }}
              className={`${toggleClass(moreOpen || hasExtraFilter)} relative h-7 w-7 px-0`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {hasExtraFilter && (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent" />
              )}
            </button>

            {moreOpen && (
              <div
                role="dialog"
                aria-label="更多日志选项"
                className={`dv-rise-in dv-glass-surface absolute top-[calc(100%+6px)] z-30 w-[236px] max-w-[calc(100vw-24px)] space-y-3 rounded-lg border border-line p-3 text-xs shadow-lg ${
                  moreAlign === 'left' ? 'left-0' : 'right-0'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-fg-2">输出流</span>
                  <Select
                    size="xs"
                    ariaLabel="输出流筛选"
                    value={streamFilter}
                    onChange={(v) => setStreamFilter(v as 'all' | 'stdout' | 'stderr')}
                    options={[
                      { value: 'all', label: '全部流' },
                      { value: 'stdout', label: '标准输出' },
                      { value: 'stderr', label: '标准错误' },
                    ]}
                  />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-fg-2">初始行数</span>
                  <Select
                    size="xs"
                    ariaLabel="初始加载行数"
                    value={String(tail)}
                    onChange={(v) => setTail(Number(v))}
                    options={[
                      { value: '100', label: '100 行' },
                      { value: '300', label: '300 行' },
                      { value: '1000', label: '1000 行' },
                      { value: '3000', label: '3000 行' },
                    ]}
                  />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-fg-2">日志字号</span>
                  <LogFontSizeControl value={fontSize} onChange={setFontSize} />
                </div>
                <div className="space-y-1.5 border-t border-line pt-2.5">
                  <button
                    type="button"
                    aria-pressed={hideDebug}
                    disabled={levelFilter !== 'all'}
                    onClick={() => setHideDebug((v) => !v)}
                    className={`${toggleClass(hideDebug && levelFilter === 'all')} h-7 w-full justify-between px-2.5 disabled:opacity-50`}
                  >
                    <span>隐藏 DEBUG / TRACE</span>
                    <span className="tabular-nums text-xs opacity-80">{debugCount}</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={showTimestamps}
                    onClick={() => setShowTimestamps((v) => !v)}
                    className={`${toggleClass(showTimestamps)} h-7 w-full justify-between px-2.5`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Clock className="h-3.5 w-3.5" />
                      显示时间戳
                    </span>
                    <span className="text-xs opacity-80">{showTimestamps ? '开' : '关'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <span className="mx-0.5 h-4 w-px bg-line" aria-hidden="true" />

          <button
            type="button"
            aria-pressed={paused}
            onClick={togglePause}
            title="暂停/继续 (快捷键 P)"
            className={`dv-btn-secondary h-7 px-2.5 text-xs ${
              paused ? 'border-warning-border bg-warning-soft text-warning-fg' : 'text-fg-2'
            }`}
          >
            {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            {paused ? '继续' : '暂停'}
          </button>

          <button
            type="button"
            disabled={downloading}
            onClick={() => void handleDownload()}
            title={`下载最近 ${tail} 行日志`}
            className="dv-btn-tint h-7 px-2.5 text-xs"
          >
            <Download className="h-3.5 w-3.5" />
            下载
          </button>

          <button
            type="button"
            aria-pressed={aiOpen}
            onClick={() => {
              setAiOpen((prev) => {
                const next = !prev;
                if (next) setAiTriggerSeq((s) => s + 1);
                return next;
              });
            }}
            title="对当前容器实时日志发起脱敏 AI 流式诊断"
            className={`group inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border px-2.5 text-xs font-semibold transition ${
              aiOpen
                ? 'border-accent-solid bg-accent-solid text-white shadow-xs'
                : errorIds.length > 0
                  ? 'dv-soft-accent-hover border-accent-border bg-accent-soft text-accent-fg'
                  : 'border-line bg-surface text-fg-2 hover:border-accent-border hover:bg-surface-2 hover:text-fg'
            }`}
          >
            <Sparkles className={`h-3.5 w-3.5 transition-transform duration-200 group-hover:rotate-12 ${aiOpen ? 'text-white' : 'text-accent-fg'}`} />
            {aiOpen || !fxEnabled ? 'AI 诊断' : <GradientText variant="ai">AI 诊断</GradientText>}
          </button>

          {(status === 'ended' || status === 'error') && (
            <button
              type="button"
              onClick={() => setReconnectTick((t) => t + 1)}
              className="dv-btn-primary h-7 px-2.5 text-xs"
            >
              <PlugZap className="h-3.5 w-3.5" />
              重连
            </button>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              ref={scrollRef}
              onScroll={onScroll}
              style={{ fontSize }}
              className="font-mono-code min-h-0 flex-1 overflow-auto bg-sunken leading-[1.6]"
            >
              {filtered.length === 0 ? (
                <div className="dv-grid-bg font-ui-sans flex h-full items-center justify-center px-6 text-center text-xs text-fg-3">
                  {status === 'connecting' ? (
                    <LatticeLoader label="正在建立实时日志通道…" />
                  ) : status === 'error' ? (
                    <span className="text-danger-fg">{errorMsg || '日志流连接异常'}</span>
                  ) : (
                    '暂无匹配日志行'
                  )}
                </div>
              ) : !wrapLines && virtualWindow.virtualized ? (
                <>
                  {virtualWindow.topPad > 0 && (
                    <div aria-hidden="true" style={{ height: `${virtualWindow.topPad}px` }} />
                  )}
                  {filtered.slice(virtualWindow.startIndex, virtualWindow.endIndex).map((entry) => (
                    <LogRow
                      key={entry.id}
                      entry={entry}
                      rowHeight={rowHeight}
                      showTimestamps={showTimestamps}
                      wrapLines={wrapLines}
                      highlighted={highlightId === entry.id}
                      highlightRe={highlightRe}
                    />
                  ))}
                  {virtualWindow.bottomPad > 0 && (
                    <div aria-hidden="true" style={{ height: `${virtualWindow.bottomPad}px` }} />
                  )}
                </>
              ) : (
                filtered.map((entry) => (
                  <LogRow
                    key={entry.id}
                    entry={entry}
                    rowHeight={rowHeight}
                    showTimestamps={showTimestamps}
                    wrapLines={wrapLines}
                    highlighted={highlightId === entry.id}
                    highlightRe={highlightRe}
                  />
                ))
              )}
            </div>
            <GradualBlur scrollRef={scrollRef} position="both" size={26} fadeColor="var(--surface-sunken)" />
          </div>

          <footer className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-4 text-xs text-fg-2">
            <span
              title={status === 'error' ? errorMsg || undefined : undefined}
              className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium leading-none"
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${
                  status === 'live'
                    ? paused
                      ? 'bg-warning'
                      : 'bg-success dv-pulse'
                    : status === 'connecting'
                      ? 'bg-accent dv-pulse'
                      : status === 'error'
                        ? 'bg-danger'
                        : 'bg-fg-3'
                }`}
              />
              {status === 'live'
                ? paused
                  ? '已暂停'
                  : '实时流'
                : status === 'connecting'
                  ? '连接中…'
                  : status === 'error'
                    ? `异常：${errorMsg}`
                    : '已断开'}
            </span>
            <span className="tabular-nums shrink-0 whitespace-nowrap">
              显示 {filtered.length} / {entries.length} 行
            </span>
          </footer>
        </div>

        {aiOpen && (
          <Suspense
            fallback={
              <aside className="flex w-[400px] shrink-0 items-center justify-center border-l border-line bg-surface">
                <LatticeLoader label="正在加载 AI 诊断侧栏…" />
              </aside>
            }
          >
            <ContainerLogAIPanel
              key={`${serverId}:${containerId}`}
              serverId={serverId}
              containerId={containerId}
              containerName={containerName}
              containerImage={containerImage}
              containerStatus={containerStatus}
              aiTick={aiTick}
              hasLogs={entries.length > 0}
              autoTriggerSeq={aiTriggerSeq}
              captureLogs={captureDiagnosticSnapshot}
              onOpenAISettings={onOpenAISettings}
              onClose={() => setAiOpen(false)}
              onNotify={onNotify}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}
