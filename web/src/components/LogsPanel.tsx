import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  Clock,
  Download,
  Pause,
  Play,
  PlugZap,
  SlidersHorizontal,
  Trash2,
  WrapText,
} from 'lucide-react';
import { api } from '../api';
import { useAutoScroll } from '../hooks/useAutoScroll';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useLogFontSize } from '../hooks/useLogFontSize';
import type { LogEntry, LogLevel, NotifyFn } from '../types';
import {
  compileSearchRegex,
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

interface Props {
  serverId: string;
  containerId: string;
  containerName: string;
  hotkeysDisabled?: boolean;
  onNotify: NotifyFn;
}

interface RichLogEntry extends LogEntry {
  id: number;
  level: LogLevel;
  stackTrace: boolean;
}

const MAX_LINES = 5000;

interface LogRowProps {
  rowNum: number;
  entry: RichLogEntry;
  showTimestamps: boolean;
  wrapLines: boolean;
  highlighted: boolean;
  highlightRe: RegExp | null;
  onRef: (id: number, el: HTMLDivElement | null) => void;
}

const LogRow = memo(function LogRow({
  rowNum,
  entry,
  showTimestamps,
  wrapLines,
  highlighted,
  highlightRe,
  onRef,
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
        <mark key={m.index} className="rounded-xs bg-blue-200 px-0.5 text-blue-950">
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
      ref={(node) => onRef(entry.id, node)}
      className={`dv-log-row flex items-stretch transition-colors hover:bg-blue-50/55 ${
        wrapLines ? 'w-full' : 'w-max min-w-full'
      } ${logRowToneClass(
        entry.level,
        entry.stackTrace,
        highlighted,
        rowNum % 2 === 0,
      )}`}
    >
      <span className="w-11 shrink-0 select-none border-r border-[#E7EEF7] bg-slate-50/60 px-2 py-[2px] text-right text-[11px] text-slate-500">
        {rowNum}
      </span>
      {showTimestamps && (
        <span className="w-[100px] shrink-0 select-none border-r border-[#E7EEF7] px-2 py-[3px] text-[11px] text-blue-700/80">
          {formatShortTime(entry.ts)}
        </span>
      )}
      <span className="flex w-14 shrink-0 select-none items-start justify-center py-[3px]">
        <span className={`rounded-[4px] px-1.5 text-[11px] font-bold leading-4 ${logLevelBadgeClass(entry.level)}`}>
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
  hotkeysDisabled,
  onNotify,
}: Props) {
  const [fontSize, setFontSize] = useLogFontSize();
  const [entries, setEntries] = useState<RichLogEntry[]>([]);
  const [status, setStatus] = useState<'connecting' | 'live' | 'ended' | 'error'>('connecting');
  const [errorMsg, setErrorMsg] = useState('');
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [wrapLines, setWrapLines] = useState(true);
  const [streamFilter, setStreamFilter] = useState<'all' | 'stdout' | 'stderr'>('all');
  const [levelFilter, setLevelFilter] = useState<'all' | 'ERR' | 'WARN'>('all');
  const [hideDebug, setHideDebug] = useState(false);
  const [tail, setTail] = useState(300);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [useRegex, setUseRegex] = useState(false);
  const [reconnectTick, setReconnectTick] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [highlightId, setHighlightId] = useState<number | null>(null);

  const seqRef = useRef(0);
  const pausedRef = useRef(paused);
  const pendingRef = useRef<RichLogEntry[]>([]);
  const batchRef = useRef<RichLogEntry[]>([]);
  const flushTimerRef = useRef<number>(0);
  const mountedRef = useRef(true);
  const lineRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const highlightTimerRef = useRef<number>(0);

  const lastEntryId = entries.length > 0 ? entries[entries.length - 1].id : 0;
  const { scrollRef, onScroll } = useAutoScroll(lastEntryId, autoScroll, paused, setAutoScroll);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      if (flushTimerRef.current) window.clearTimeout(flushTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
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
    lineRefs.current.clear();
    setErrorMsg('');
    setStatus('connecting');
    setHighlightId(null);
    if (highlightTimerRef.current) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = 0;
    }

    const scheduleFlush = () => {
      if (flushTimerRef.current) return;
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = 0;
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
      }, 120);
    };

    const ws = new WebSocket(api.logsWsUrl(serverId, containerId, tail, true));

    ws.onmessage = (ev) => {
      if (disposed) return;
      try {
        const msg = JSON.parse(ev.data as string);
        if (msg.type === 'ready') {
          setStatus('live');
        } else if (msg.type === 'logs' && Array.isArray(msg.entries)) {
          const enriched: RichLogEntry[] = (msg.entries as LogEntry[]).map((e) => {
            const cleanLine = stripAnsi(e.line);
            return {
              ...e,
              line: cleanLine,
              id: ++seqRef.current,
              level: detectLogLevel(cleanLine),
              stackTrace: isStackTraceLine(cleanLine),
            };
          });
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
      if (flushTimerRef.current) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = 0;
      }
      batchRef.current = [];
      ws.close();
    };
  }, [serverId, containerId, tail, reconnectTick]);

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
    lineRefs.current.clear();
    setEntries([]);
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

  const errorIds = useMemo(() => {
    const ids: number[] = [];
    for (const e of filtered) {
      if (e.level === 'ERR') ids.push(e.id);
    }
    return ids;
  }, [filtered]);

  const jumpToLatestError = () => {
    if (errorIds.length === 0) return;
    const targetId = errorIds[errorIds.length - 1];
    setAutoScroll(false);
    setHighlightId(targetId);
    lineRefs.current.get(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightId((cur) => (cur === targetId ? null : cur));
    }, 2200);
  };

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
  const moreRef = useRef<HTMLDivElement>(null);
  const closeMore = useCallback(() => setMoreOpen(false), []);
  useEscapeKey(moreOpen, closeMore);
  useClickOutside(moreRef, moreOpen, closeMore);

  const hasExtraFilter =
    streamFilter !== 'all' ||
    tail !== 300 ||
    (hideDebug && levelFilter === 'all') ||
    !showTimestamps;

  const setRowRef = useCallback((id: number, node: HTMLDivElement | null) => {
    if (node) lineRefs.current.set(id, node);
    else lineRefs.current.delete(id);
  }, []);

  const toggleClass = (active: boolean) =>
    `dv-btn-secondary ${active ? 'border-blue-200 bg-blue-50 text-[#2563EB]' : 'text-slate-600'}`;

  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[#DCE5F2] bg-[#F7FAFE] px-3 py-1.5">
        <SearchInput
          compact
          value={search}
          onChange={setSearch}
          placeholder={useRegex ? '正则过滤…' : '搜索关键词…'}
          ariaLabel="搜索日志"
          className="min-w-[110px] max-w-[240px] flex-1"
          inputClassName={`h-7 pr-8 text-xs ${invalidRegex ? 'border-rose-400' : ''}`}
          rightSlot={
            <button
              type="button"
              aria-pressed={useRegex}
              aria-label="切换正则表达式"
              onClick={() => setUseRegex((v) => !v)}
              title="切换正则表达式"
              className={`absolute right-1 top-1/2 -translate-y-1/2 rounded-[4px] px-1 py-0.5 font-mono-code text-[11px] font-semibold leading-none transition ${
                useRegex ? 'bg-[#2563EB] text-white' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'
              }`}
            >
              .*
            </button>
          }
        />

        <SegmentedControl
          ariaLabel="日志级别筛选"
          value={levelFilter}
          onChange={(lv) => setLevelFilter((cur) => (cur === lv && lv !== 'all' ? 'all' : lv))}
          options={[
            { value: 'all', label: '全部', activeClass: 'bg-[#2563EB] text-white' },
            { value: 'ERR', label: '错误', activeClass: 'bg-rose-600 text-white' },
            { value: 'WARN', label: '警告', activeClass: 'bg-amber-500 text-white' },
          ]}
        />

        <button
          type="button"
          aria-label={`跳转到最近错误（共 ${errorIds.length} 条）`}
          title={`跳转到最近错误（共 ${errorIds.length} 条）`}
          onClick={jumpToLatestError}
          disabled={errorIds.length === 0}
          className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border px-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
            errorIds.length > 0
              ? 'border-rose-200 bg-rose-50 font-semibold text-rose-700 hover:bg-rose-100'
              : 'border-[#DCE5F2] bg-white text-slate-500'
          }`}
        >
          <AlertTriangle className="h-3 w-3" />
          <span className="tabular-nums">{errorIds.length}</span>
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
            className="dv-btn-secondary h-7 w-7 px-0 text-slate-600"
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
              onClick={() => setMoreOpen((v) => !v)}
              className={`${toggleClass(moreOpen || hasExtraFilter)} relative h-7 w-7 px-0`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {hasExtraFilter && (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[#2563EB]" />
              )}
            </button>

            {moreOpen && (
              <div
                role="dialog"
                aria-label="更多日志选项"
                className="dv-rise-in absolute right-0 top-[calc(100%+6px)] z-30 w-[236px] space-y-3 rounded-[8px] border border-[#D4E2F4] bg-white p-3 text-xs shadow-xl shadow-blue-500/10"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-slate-600">输出流</span>
                  <Select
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
                  <span className="font-medium text-slate-600">初始行数</span>
                  <Select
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
                  <span className="font-medium text-slate-600">日志字号</span>
                  <LogFontSizeControl value={fontSize} onChange={setFontSize} />
                </div>
                <div className="space-y-1.5 border-t border-[#E7EEF7] pt-2.5">
                  <button
                    type="button"
                    aria-pressed={hideDebug}
                    disabled={levelFilter !== 'all'}
                    onClick={() => setHideDebug((v) => !v)}
                    className={`${toggleClass(hideDebug && levelFilter === 'all')} h-7 w-full justify-between px-2.5 disabled:opacity-50`}
                  >
                    <span>隐藏 DEBUG / TRACE</span>
                    <span className="tabular-nums text-[11px] opacity-80">{debugCount}</span>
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
                    <span className="text-[11px] opacity-80">{showTimestamps ? '开' : '关'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <span className="mx-0.5 h-4 w-px bg-[#DCE5F2]" aria-hidden="true" />

          <button
            type="button"
            aria-pressed={paused}
            onClick={togglePause}
            title="暂停/继续 (快捷键 P)"
            className={`dv-btn-secondary h-7 px-2.5 ${
              paused ? 'border-amber-300 bg-amber-50 text-amber-700' : 'text-slate-700'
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
            className="dv-btn-tint h-7 px-2.5"
          >
            <Download className="h-3.5 w-3.5" />
            下载
          </button>

          {(status === 'ended' || status === 'error') && (
            <button
              type="button"
              onClick={() => setReconnectTick((t) => t + 1)}
              className="dv-btn-primary h-7 px-2.5"
            >
              <PlugZap className="h-3.5 w-3.5" />
              重连
            </button>
          )}
        </div>
      </div>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        style={{ fontSize }}
        className="font-mono-code min-h-0 flex-1 overflow-auto bg-white leading-[1.5]"
      >
        {filtered.length === 0 ? (
          <div className="dv-grid-bg font-ui-sans flex h-full items-center justify-center px-6 text-center text-xs text-slate-400">
            {status === 'connecting' ? (
              '正在建立实时日志通道…'
            ) : status === 'error' ? (
              <span className="text-rose-600">{errorMsg || '日志流连接异常'}</span>
            ) : (
              '暂无匹配日志行'
            )}
          </div>
        ) : (
          filtered.map((entry, idx) => (
            <LogRow
              key={entry.id}
              rowNum={idx + 1}
              entry={entry}
              showTimestamps={showTimestamps}
              wrapLines={wrapLines}
              highlighted={highlightId === entry.id}
              highlightRe={highlightRe}
              onRef={setRowRef}
            />
          ))
        )}
      </div>

      <footer className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-[#D4E2F4] bg-[#F7FAFE] px-4 text-xs text-slate-600">
        <span
          title={status === 'error' ? errorMsg || undefined : undefined}
          className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              status === 'live'
                ? paused
                  ? 'bg-amber-500'
                  : 'bg-emerald-500 dv-pulse'
                : status === 'connecting'
                  ? 'bg-blue-600 dv-pulse'
                  : status === 'error'
                    ? 'bg-rose-500'
                    : 'bg-slate-400'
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
  );
}
