import { Fragment, memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  Pause,
  Play,
  PlugZap,
  ScrollText,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useAutoScroll } from '../hooks/useAutoScroll';
import { useLogFontSize } from '../hooks/useLogFontSize';
import type { ContainerSummary, LogEntry, LogLevel } from '../types';
import {
  detectLogLevel,
  extractLogDate,
  formatShortTime,
  hashString,
  isStackTraceLine,
  logLevelBadgeClass,
  logRowToneClass,
  parseLogTimeMs,
  stateBadge,
  stripAnsi,
} from '../utils';
import DisconnectedState from './DisconnectedState';
import LogFontSizeControl from './LogFontSizeControl';
import MultiSelectPopover, { type MultiSelectOption } from './MultiSelectPopover';
import SearchInput from './SearchInput';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  containers: ContainerSummary[];
  onOpenContainer: (containerId: string) => void;
  onOpenServers: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
}

interface MergedLine extends LogEntry {
  id: number;
  containerId: string;
  containerName: string;
  level: LogLevel;
  stackTrace: boolean;
  tsMs: number;
  dateKey: string;
}

const MAX_LINES = 3000;
const MAX_STREAMS = 12;

const TAG_PALETTE = [
  'bg-blue-50 text-blue-700 border-blue-200',
  'bg-sky-50 text-sky-700 border-sky-200',
  'bg-indigo-50 text-indigo-700 border-indigo-200',
  'bg-cyan-50 text-cyan-700 border-cyan-200',
  'bg-slate-100 text-slate-700 border-slate-200',
  'bg-teal-50 text-teal-700 border-teal-200',
];

function containerTagClass(containerId: string): string {
  return TAG_PALETTE[hashString(containerId) % TAG_PALETTE.length];
}

const MergedRow = memo(function MergedRow({
  item,
  wrapLines,
  onOpen,
}: {
  item: MergedLine;
  wrapLines: boolean;
  onOpen: (id: string) => void;
}) {
  const tagClass = containerTagClass(item.containerId);
  return (
    <div
      className={`dv-log-row flex items-stretch transition-colors hover:bg-blue-50/55 ${
        wrapLines ? 'w-full' : 'w-max min-w-full'
      } ${logRowToneClass(
        item.level,
        item.stackTrace,
      )}`}
    >
      <span className="flex w-[100px] shrink-0 select-none items-start border-r border-[#E7EEF7] px-2 py-[3px] text-[11px] text-blue-700/80">
        {formatShortTime(item.ts)}
      </span>
      <span className="flex w-[184px] shrink-0 items-start border-r border-[#E7EEF7] px-2 py-[2px]">
        <button
          type="button"
          onClick={() => onOpen(item.containerId)}
          title={`跳转到容器 ${item.containerName}`}
          className={`max-w-full truncate rounded-[4px] border px-1.5 py-[1px] text-[11px] font-semibold leading-4 hover:underline ${tagClass}`}
        >
          {item.containerName}
        </button>
      </span>
      <span className="flex w-14 shrink-0 select-none items-start justify-center py-[3px]">
        <span className={`rounded-[4px] px-1.5 text-[11px] font-bold leading-4 ${logLevelBadgeClass(item.level)}`}>
          {item.level}
        </span>
      </span>
      <span
        className={`min-w-0 flex-1 px-2.5 py-[3px] ${
          wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
        }`}
      >
        {item.line}
      </span>
    </div>
  );
});

export default function LogsView({
  serverId,
  isLocal,
  connecting: hostConnecting = false,
  retrying = false,
  connected,
  connError,
  containers,
  onOpenContainer,
  onOpenServers,
  onRetry,
  onResetHostKey,
}: Props) {
  const allEligible = useMemo(
    () => containers.filter((c) => c.state === 'running' || c.state === 'restarting' || c.abnormal),
    [containers],
  );

  const [fontSize, setFontSize] = useLogFontSize();
  const [subscribedIds, setSubscribedIds] = useState<string[]>([]);
  const [userCleared, setUserCleared] = useState(false);
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [hideDebug, setHideDebug] = useState(false);
  const [wrapLines, setWrapLines] = useState(true);
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);

  const [lines, setLines] = useState<MergedLine[]>([]);
  const [activeCount, setActiveCount] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [reconnectTick, setReconnectTick] = useState(0);

  const seqRef = useRef(0);
  const batchRef = useRef<MergedLine[]>([]);
  const pausedRef = useRef(paused);

  const lastLineId = lines.length > 0 ? lines[lines.length - 1].id : 0;
  const { scrollRef, onScroll } = useAutoScroll(lastLineId, autoScroll, paused, setAutoScroll);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    setSubscribedIds([]);
    setUserCleared(false);
    setPaused(false);
    pausedRef.current = false;
    setAutoScroll(true);
    setStreamError('');
    batchRef.current = [];
    setLines([]);
  }, [serverId]);

  // 默认自动勾选最多 MAX_STREAMS 个容器，除非用户已主动清空。
  useEffect(() => {
    if (!connected || allEligible.length === 0) return;
    setSubscribedIds((cur) => {
      const valid = cur.filter((id) => allEligible.some((c) => c.id === id));
      if (valid.length > 0 || userCleared) return valid;
      return allEligible.slice(0, MAX_STREAMS).map((c) => c.id);
    });
  }, [connected, allEligible, userCleared]);

  // 使用稳定键值，避免手动刷新容器列表时断开现有 WebSocket。
  const subKey = useMemo(() => [...subscribedIds].sort().join(','), [subscribedIds]);
  const nameMap = useMemo(() => {
    const m = new Map<string, string>();
    allEligible.forEach((c) => m.set(c.id, c.name));
    return m;
  }, [allEligible]);
  const nameMapRef = useRef(nameMap);

  useEffect(() => {
    nameMapRef.current = nameMap;
  }, [nameMap]);

  useEffect(() => {
    let disposed = false;
    batchRef.current = [];
    setLines([]);
    setStreamError('');
    const ids = connected && subKey ? subKey.split(',') : [];
    if (ids.length === 0) {
      setActiveCount(0);
      setConnecting(false);
      return;
    }

    const sockets: WebSocket[] = [];
    let openCnt = 0;
    let pendingCnt = ids.length;
    setConnecting(true);
    const timer = window.setInterval(() => {
      if (disposed || document.hidden || pausedRef.current || batchRef.current.length === 0) return;
      const take = batchRef.current.splice(0, batchRef.current.length);
      setLines((prev) => {
        const prevLastTs = prev.length > 0 ? prev[prev.length - 1].tsMs : 0;
        const needsSort = take.some((l, i) => {
          if (prevLastTs > 0 && l.tsMs === 0) return true;
          if (l.tsMs > 0 && l.tsMs < prevLastTs) return true;
          if (i > 0) {
            const prevItem = take[i - 1];
            if (prevItem.tsMs > 0 && l.tsMs === 0) return true;
            if (l.tsMs > 0 && prevItem.tsMs > 0 && l.tsMs < prevItem.tsMs) return true;
          }
          return false;
        });
        const merged = prev.concat(take);
        if (needsSort) {
          merged.sort((a, b) => {
            const aHas = a.tsMs > 0;
            const bHas = b.tsMs > 0;
            if (aHas !== bHas) return aHas ? 1 : -1;
            if (aHas && a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
            return a.id - b.id;
          });
        }
        return merged.length > MAX_LINES ? merged.slice(-MAX_LINES) : merged;
      });
    }, 140);

    let hasStreamErr = false;
    ids.forEach((cid) => {
      const ws = new WebSocket(api.logsWsUrl(serverId, cid, 60, true));
      let settled = false;
      let opened = false;
      const markSettled = () => {
        if (!settled) {
          settled = true;
          pendingCnt = Math.max(0, pendingCnt - 1);
          if (pendingCnt === 0) setConnecting(false);
        }
      };
      ws.onopen = () => {
        if (disposed) return;
        markSettled();
        if (!opened) {
          opened = true;
          openCnt++;
          setActiveCount(openCnt);
        }
        if (openCnt === ids.length && !hasStreamErr) setStreamError('');
      };
      ws.onmessage = (ev) => {
        if (disposed) return;
        try {
          const msg = JSON.parse(ev.data as string);
          if (msg.type === 'logs' && Array.isArray(msg.entries)) {
            const cname = nameMapRef.current.get(cid) ?? cid.slice(0, 12);
            for (const e of msg.entries as LogEntry[]) {
              const cleanLine = stripAnsi(e.line);
              batchRef.current.push({
                ...e,
                line: cleanLine,
                id: ++seqRef.current,
                containerId: cid,
                containerName: cname,
                level: detectLogLevel(cleanLine),
                stackTrace: isStackTraceLine(cleanLine),
                tsMs: parseLogTimeMs(e.ts),
                dateKey: extractLogDate(e.ts),
              });
            }
            if (batchRef.current.length > MAX_LINES) {
              batchRef.current.splice(0, batchRef.current.length - MAX_LINES);
            }
          } else if (msg.type === 'error') {
            hasStreamErr = true;
            setStreamError(msg.message || '部分容器日志流异常');
          }
        } catch {
          // 忽略格式异常的数据包。
        }
      };
      ws.onerror = () => {
        if (disposed) return;
        hasStreamErr = true;
        markSettled();
        setStreamError('部分容器日志流连接失败');
      };
      ws.onclose = () => {
        if (disposed) return;
        markSettled();
        if (opened) {
          opened = false;
          openCnt = Math.max(0, openCnt - 1);
          setActiveCount(openCnt);
        }
      };
      sockets.push(ws);
    });

    return () => {
      disposed = true;
      window.clearInterval(timer);
      sockets.forEach((s) => s.close());
    };
  }, [serverId, connected, subKey, reconnectTick]);

  const toggleSub = (id: string) => {
    if (subscribedIds.includes(id)) {
      const next = subscribedIds.filter((x) => x !== id);
      setSubscribedIds(next);
      if (next.length === 0) setUserCleared(true);
      return;
    }
    if (subscribedIds.length >= MAX_STREAMS) return;
    setUserCleared(false);
    setSubscribedIds([...subscribedIds, id]);
  };

  const clearLines = () => {
    batchRef.current = [];
    setLines([]);
    setStreamError('');
  };

  const filtered = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const keepStackByCtr = new Map<string, boolean>();
    return lines.filter((item) => {
      if (onlyErrors) {
        if (item.level === 'ERR') {
          keepStackByCtr.set(item.containerId, true);
        } else if (keepStackByCtr.get(item.containerId) && item.stackTrace) {
          // 保留该容器上一条匹配错误后的异常堆栈行。
        } else {
          keepStackByCtr.set(item.containerId, false);
          return false;
        }
      } else if (hideDebug && item.level === 'DEBUG') {
        return false;
      }
      return !q || item.line.toLowerCase().includes(q) || item.containerName.toLowerCase().includes(q);
    });
  }, [lines, onlyErrors, hideDebug, deferredSearch]);

  const { errCount, debugCount } = useMemo(() => {
    let err = 0;
    let dbg = 0;
    for (const l of lines) {
      if (l.level === 'ERR') err++;
      else if (l.level === 'DEBUG') dbg++;
    }
    return { errCount: err, debugCount: dbg };
  }, [lines]);

  const subscribedContainers = useMemo(
    () => allEligible.filter((c) => subscribedIds.includes(c.id)),
    [allEligible, subscribedIds],
  );

  const selectorOptions = useMemo<MultiSelectOption[]>(
    () =>
      allEligible.map((c) => {
        const st = stateBadge(c.state, c.status);
        return {
          id: c.id,
          label: c.name,
          hint: c.image,
          badge: c.abnormal ? st.label : undefined,
          badgeClass: 'bg-rose-50 text-rose-600',
        };
      }),
    [allEligible],
  );

  const selectRunningPreset = () => {
    setUserCleared(false);
    setSubscribedIds(allEligible.filter((c) => c.state === 'running').slice(0, MAX_STREAMS).map((c) => c.id));
  };

  const selectAbnormalPreset = () => {
    const abn = allEligible.filter((c) => c.abnormal).slice(0, MAX_STREAMS).map((c) => c.id);
    setUserCleared(abn.length === 0);
    setSubscribedIds(abn);
  };

  const clearSubscriptions = () => {
    setUserCleared(true);
    setSubscribedIds([]);
  };

  const toggleClass = (active: boolean) =>
    `dv-btn-secondary w-8 px-0 ${active ? 'border-blue-200 bg-blue-50 text-[#2563EB]' : 'text-slate-600'}`;

  if (!connected) {
    return (
      <DisconnectedState
        isLocal={isLocal}
        connecting={hostConnecting}
        retrying={retrying}
        connError={connError}
        onAddServer={onOpenServers}
        onRetry={onRetry}
        onResetHostKey={onResetHostKey}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#F4F8FF]">
      <div className="space-y-2 border-b border-[#DCE5F2] bg-white px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            compact
            value={search}
            onChange={setSearch}
            placeholder="搜索日志或容器名…"
            className="min-w-[180px] max-w-sm flex-1"
          />

          <button
            type="button"
            aria-pressed={onlyErrors}
            onClick={() => setOnlyErrors((v) => !v)}
            className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[6px] border px-3 text-xs font-semibold transition ${
              onlyErrors
                ? 'border-rose-600 bg-rose-600 text-white'
                : errCount > 0
                  ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
                  : 'border-[#DCE5F2] bg-white font-medium text-slate-600 hover:border-blue-300 hover:text-blue-700'
            }`}
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            <span className="tabular-nums">仅看报错 ({errCount})</span>
          </button>

          <button
            type="button"
            aria-pressed={hideDebug}
            disabled={onlyErrors}
            onClick={() => setHideDebug((v) => !v)}
            title="隐藏 DEBUG / TRACE 调试日志"
            className={`inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border px-2.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
              hideDebug && !onlyErrors
                ? 'border-blue-200 bg-blue-50 font-semibold text-[#2563EB]'
                : 'border-[#DCE5F2] bg-white text-slate-600 hover:border-blue-300 hover:text-blue-700'
            }`}
          >
            <span>隐藏调试</span>
            {debugCount > 0 && <span className="tabular-nums text-[11px] opacity-80">({debugCount})</span>}
          </button>

          {allEligible.length > 0 && (
            <MultiSelectPopover
              label="选择容器"
              options={selectorOptions}
              selectedIds={subscribedIds}
              maxSelected={MAX_STREAMS}
              searchPlaceholder="搜索容器名或镜像…"
              quickActions={[
                { label: '运行中', onClick: selectRunningPreset },
                { label: '仅异常', onClick: selectAbnormalPreset },
                { label: '清空', onClick: clearSubscriptions },
              ]}
              onToggle={toggleSub}
            />
          )}

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={wrapLines}
              aria-label={wrapLines ? '切换为横向滚动' : '切换为自动换行'}
              title={wrapLines ? '切换为横向滚动（长 JSON 更清晰）' : '切换为自动换行'}
              onClick={() => setWrapLines((v) => !v)}
              className={toggleClass(wrapLines)}
            >
              <WrapText className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-pressed={autoScroll}
              aria-label="自动滚到底部"
              title={autoScroll ? '关闭自动跟随' : '开启自动跟随'}
              onClick={() => setAutoScroll((v) => !v)}
              className={toggleClass(autoScroll)}
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="清空日志"
              title="清空日志"
              onClick={clearLines}
              className="dv-btn-secondary w-8 px-0 text-slate-600"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>

            <LogFontSizeControl value={fontSize} onChange={setFontSize} />

            <span className="mx-0.5 h-4 w-px bg-[#DCE5F2]" aria-hidden="true" />

            <button
              type="button"
              aria-pressed={paused}
              onClick={() => setPaused((v) => !v)}
              className={paused ? 'dv-btn-secondary border-amber-300 bg-amber-50 text-amber-700' : 'dv-btn-secondary'}
            >
              {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              {paused ? '继续' : '暂停'}
            </button>
            {(streamError || (connected && !connecting && subscribedIds.length > 0 && activeCount === 0)) && (
              <button
                type="button"
                onClick={() => {
                  setStreamError('');
                  setReconnectTick((t) => t + 1);
                }}
                className="dv-btn-primary"
              >
                <PlugZap className="h-3.5 w-3.5" />
                重连
              </button>
            )}
          </div>
        </div>

        {subscribedContainers.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {subscribedContainers.map((c) => (
              <span
                key={c.id}
                className={`inline-flex items-center gap-1 rounded-[4px] border pl-2 pr-1 py-0.5 text-[11px] font-medium ${containerTagClass(c.id)}`}
              >
                <button
                  type="button"
                  onClick={() => onOpenContainer(c.id)}
                  title={`跳转到容器 ${c.name}`}
                  className="max-w-[180px] truncate hover:underline"
                >
                  {c.name}
                </button>
                <button
                  type="button"
                  aria-label={`取消订阅 ${c.name}`}
                  title="取消订阅"
                  onClick={() => toggleSub(c.id)}
                  className="rounded p-0.5 opacity-60 transition hover:bg-black/5 hover:opacity-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        style={{ fontSize }}
        className="font-mono-code min-h-0 flex-1 overflow-auto bg-white leading-[1.5]"
      >
        {allEligible.length === 0 ? (
          <div className="dv-grid-bg font-ui-sans flex h-full flex-col items-center justify-center p-6 text-center">
            <div className="dv-card w-full max-w-md px-7 py-7">
              <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-[10px] border border-[#D4E2F4] bg-[#F4F8FF] text-[#2563EB]">
                <ScrollText className="h-5 w-5" />
              </div>
              <p className="text-[15px] font-bold tracking-tight text-slate-900">
                暂无运行中或异常容器
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
                启动容器后，此处会自动汇总最多 12 个容器的实时日志流。
              </p>
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <div className="dv-grid-bg font-ui-sans flex h-full items-center justify-center px-6 text-center text-xs text-slate-400">
            {subscribedIds.length === 0
              ? '请先在上方「选择容器」勾选要聚合的容器'
              : `暂无匹配日志行（已连接 ${activeCount} 个容器流）`}
          </div>
        ) : (() => {
          let lastDateKey = '';
          return filtered.map((item) => {
            const showDateDivider = Boolean(item.dateKey && item.dateKey !== lastDateKey);
            if (item.dateKey) lastDateKey = item.dateKey;
            return (
              <Fragment key={item.id}>
                {showDateDivider && (
                  <div className="flex items-center gap-2 border-y border-[#E7EEF7] bg-[#F4F8FF] px-3 py-0.5 text-[11px] font-semibold text-slate-500">
                    <span>{item.dateKey}</span>
                  </div>
                )}
                <MergedRow item={item} wrapLines={wrapLines} onOpen={onOpenContainer} />
              </Fragment>
            );
          });
        })()}
      </div>

      <footer className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-[#D4E2F4] bg-[#F7FAFE] px-5 text-xs text-slate-600">
        <span
          title={streamError || undefined}
          className={`min-w-0 truncate font-medium ${streamError ? 'text-rose-600' : 'text-slate-700'}`}
        >
          {streamError || (connecting ? '正在连接实时流…' : `已连接 ${activeCount} 条实时流`)}
        </span>
        <span className="tabular-nums shrink-0 whitespace-nowrap text-slate-500">
          显示 {filtered.length} / {lines.length} 行
        </span>
      </footer>
    </div>
  );
}
