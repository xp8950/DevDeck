import { Fragment, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ChevronDown,
  ChevronUp,
  Download,
  Pause,
  Play,
  PlugZap,
  ScrollText,
  SlidersHorizontal,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useAutoScroll } from '../hooks/useAutoScroll';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useLogFontSize } from '../hooks/useLogFontSize';
import { useTrayHibernation } from '../hooks/useTrayHibernation';
import { useVirtualRows } from '../hooks/useVirtualRows';
import {
  DEFAULT_AUTO_STREAMS,
  advanceLogWatermark,
  computeReconnectDelayMs,
  createLogWatermark,
  createResumeDeduper,
  isSSHChannelLimitError,
  shouldAutoReconnect,
  suggestReducedStreamIds,
  type LogWatermark,
} from '../logsReconnect';
import {
  formatMergedLogsExport,
  mergeChronologicalLogBatch,
  type SortableMergedLog,
} from '../mergedLogs';
import type { AutoRefreshSec, ContainerSummary, LogEntry } from '../types';
import {
  closeWebSocketCleanly,
  compileSearchRegex,
  computeCenteredScrollTop,
  computeLogRowHeight,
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
import EmptyState from './EmptyState';
import GradualBlur from './fx/GradualBlur';
import LatticeLoader from './fx/LatticeLoader';
import LogFontSizeControl from './LogFontSizeControl';
import MultiSelectPopover, { type MultiSelectOption } from './MultiSelectPopover';
import SearchInput from './SearchInput';
import SegmentedControl from './SegmentedControl';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  containers: ContainerSummary[];
  initialStack?: string;
  intentTick?: number;
  autoRefreshSec?: AutoRefreshSec;
  onPauseAutoRefresh?: () => void;
  onOpenContainer: (containerId: string) => void;
  onOpenServers: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
}

type MergedLine = SortableMergedLog;

const MAX_LINES = 3000;
const MAX_STREAMS = 12;
const MAX_AUTO_RECONNECT_ATTEMPTS = 4;
const STREAM_STAGGER_MS = 55;

const TAG_PALETTE = [
  'bg-accent-soft text-accent-fg border-accent-border',
  'bg-info-soft text-info-fg border-info-border',
  'bg-sunken text-fg-2 border-line',
  'bg-success-soft text-success-fg border-success-border',
];

function containerTagClass(containerId: string): string {
  return TAG_PALETTE[hashString(containerId) % TAG_PALETTE.length];
}

const MergedRow = memo(function MergedRow({
  item,
  rowHeight,
  wrapLines,
  highlighted,
  onOpen,
}: {
  item: MergedLine;
  rowHeight: number;
  wrapLines: boolean;
  highlighted: boolean;
  onOpen: (id: string) => void;
}) {
  const tagClass = containerTagClass(item.containerId);
  return (
    <div
      data-log-id={item.id}
      style={!wrapLines ? { height: `${rowHeight}px` } : undefined}
      className={`flex transition-colors hover:bg-surface-2 ${
        wrapLines ? 'dv-log-row w-full items-stretch' : 'w-max min-w-full items-center overflow-y-hidden'
      } ${highlighted ? 'dv-row-error-flash' : ''} ${logRowToneClass(
        item.level,
        item.stackTrace,
        highlighted,
      )}`}
    >
      <span className="flex h-full w-[108px] shrink-0 select-none items-center overflow-hidden whitespace-nowrap border-r border-line px-2 py-[3px] text-xs tabular-nums text-fg-3">
        {formatShortTime(item.ts)}
      </span>
      <span className="flex h-full w-[184px] shrink-0 items-center overflow-hidden border-r border-line px-2 py-[2px]">
        <button
          type="button"
          onClick={() => onOpen(item.containerId)}
          title={`跳转到容器 ${item.containerName}`}
          className={`block min-w-0 max-w-full truncate rounded-sm border px-1.5 py-[1px] text-xs font-semibold leading-4 hover:underline ${tagClass}`}
        >
          {item.containerName}
        </button>
      </span>
      <span className="flex h-full w-14 shrink-0 select-none items-center justify-center py-[3px]">
        <span className={`rounded-sm px-1.5 text-xs font-semibold leading-4 ${logLevelBadgeClass(item.level)}`}>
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
  initialStack,
  intentTick,
  autoRefreshSec = 0,
  onPauseAutoRefresh,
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
  const [levelFilter, setLevelFilter] = useState<'all' | 'ERR' | 'WARN'>('all');
  const [hideDebug, setHideDebug] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const [paused, setPaused] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [useRegex, setUseRegex] = useState(false);
  const [matchCursor, setMatchCursor] = useState(-1);
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const hibernated = useTrayHibernation(25_000);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const closeMore = useCallback(() => setMoreOpen(false), []);
  useEscapeKey(moreOpen, closeMore);
  useClickOutside(moreRef, moreOpen, closeMore);

  const [lines, setLines] = useState<MergedLine[]>([]);
  const [activeCount, setActiveCount] = useState(0);
  const [endedCount, setEndedCount] = useState(0);
  const [droppedCount, setDroppedCount] = useState(0);
  const [reconnectingCount, setReconnectingCount] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [channelLimitHit, setChannelLimitHit] = useState(false);
  const [reconnectTick, setReconnectTick] = useState(0);

  const seqRef = useRef(0);
  const batchRef = useRef<MergedLine[]>([]);
  const lastTsByCtrRef = useRef<Map<string, number>>(new Map());
  const watermarksByCtrRef = useRef<Map<string, LogWatermark>>(new Map());
  const pendingStackRef = useRef<string | null>(initialStack ?? null);
  const pausedRef = useRef(paused);
  const wasHibernatedRef = useRef(false);
  const highlightTimerRef = useRef<number>(0);

  const lastLineId = lines.length > 0 ? lines[lines.length - 1].id : 0;
  const { scrollRef, onScroll } = useAutoScroll(lastLineId, autoScroll, paused, setAutoScroll);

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
  }, [deferredSearch, useRegex, levelFilter, hideDebug]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (initialStack) {
      pendingStackRef.current = initialStack;
    }
  }, [initialStack, intentTick]);

  useEffect(() => {
    setSubscribedIds([]);
    setUserCleared(false);
    setPaused(false);
    pausedRef.current = false;
    pendingStackRef.current = null;
    setAutoScroll(true);
    setStreamError('');
    setChannelLimitHit(false);
    setEndedCount(0);
    setDroppedCount(0);
    setReconnectingCount(0);
    batchRef.current = [];
    lastTsByCtrRef.current.clear();
    watermarksByCtrRef.current.clear();
    setLines([]);
  }, [serverId]);

  // 默认自动勾选最多 DEFAULT_AUTO_STREAMS (6) 个容器（避免首次打开即占满远端 OpenSSH MaxSessions 10；手动仍可选至 12 个）。
  useEffect(() => {
    if (!connected || allEligible.length === 0) return;
    if (pendingStackRef.current) {
      const targetStack = pendingStackRef.current;
      const matched = allEligible
        .filter((c) => c.stack === targetStack)
        .slice(0, MAX_STREAMS)
        .map((c) => c.id);
      if (matched.length === 0 && retrying) {
        return;
      }
      pendingStackRef.current = null;
      setUserCleared(matched.length === 0);
      setSubscribedIds(matched);
      return;
    }
    setSubscribedIds((cur) => {
      const valid = cur.filter((id) => allEligible.some((c) => c.id === id));
      if (valid.length > 0 || userCleared) return valid;
      const liveFirst = [
        ...allEligible.filter((c) => c.state === 'running' || c.state === 'restarting'),
        ...allEligible.filter((c) => c.state !== 'running' && c.state !== 'restarting'),
      ];
      return liveFirst.slice(0, DEFAULT_AUTO_STREAMS).map((c) => c.id);
    });
  }, [connected, allEligible, userCleared, initialStack, intentTick, retrying]);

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

  // 订阅集合、主机连接状态或手动重连变更时重置聚合缓冲区
  useEffect(() => {
    wasHibernatedRef.current = false;
    batchRef.current = [];
    lastTsByCtrRef.current.clear();
    watermarksByCtrRef.current.clear();
    setLines([]);
    setStreamError('');
    setChannelLimitHit(false);
    setEndedCount(0);
    setDroppedCount(0);
    setReconnectingCount(0);
    setHighlightId(null);
    setMatchCursor(-1);
  }, [serverId, connected, subKey, reconnectTick]);

  // 管理最多 12 路实时日志连接：托盘休眠超过 25s 时释放远端 SSH 通道并停表，恢复可见时无缝重连拉取最新 tail
  useEffect(() => {
    let disposed = false;
    const ids = connected && subKey ? subKey.split(',') : [];
    if (ids.length === 0) {
      setActiveCount(0);
      setConnecting(false);
      return;
    }

    const flushQueuedBatch = () => {
      if (disposed || pausedRef.current || batchRef.current.length === 0) return;
      const take = batchRef.current.splice(0, batchRef.current.length);
      setLines((prev) => mergeChronologicalLogBatch(prev, take, lastTsByCtrRef.current, MAX_LINES));
    };

    if (hibernated) {
      wasHibernatedRef.current = true;
      flushQueuedBatch();
      setActiveCount(0);
      setReconnectingCount(0);
      setConnecting(false);
      return;
    }

    const isHibernationResume = wasHibernatedRef.current;
    wasHibernatedRef.current = false;
    if (isHibernationResume) {
      setStreamError('');
      setChannelLimitHit(false);
      setEndedCount(0);
      setDroppedCount(0);
      setReconnectingCount(0);
    }

    type SlotState = 'connecting' | 'open' | 'reconnecting' | 'ended' | 'dropped';
    interface StreamSlot {
      cid: string;
      ws: WebSocket | null;
      timer: number | null;
      state: SlotState;
      attempt: number;
      channelLimited: boolean;
      lastErr: string;
    }

    const slots: StreamSlot[] = ids.map((cid) => ({
      cid,
      ws: null,
      timer: null,
      state: 'connecting',
      attempt: 0,
      channelLimited: false,
      lastErr: '',
    }));

    const syncCounts = () => {
      if (disposed) return;
      let openCnt = 0;
      let endedCnt = 0;
      let droppedCnt = 0;
      let reconnCnt = 0;
      let initPending = 0;
      let anyLimited = false;
      let firstErr = '';
      for (const s of slots) {
        if (s.state === 'open') openCnt++;
        else if (s.state === 'ended') endedCnt++;
        else if (s.state === 'dropped') droppedCnt++;
        else if (s.state === 'reconnecting') reconnCnt++;
        else initPending++;
        if (s.channelLimited) anyLimited = true;
        if (!firstErr && s.lastErr) firstErr = s.lastErr;
      }
      setActiveCount(openCnt);
      setEndedCount(endedCnt);
      setDroppedCount(droppedCnt);
      setReconnectingCount(reconnCnt);
      setConnecting(initPending > 0);
      setChannelLimitHit(anyLimited);
      if (droppedCnt === 0 && reconnCnt === 0 && !firstErr) {
        setStreamError('');
      } else if (firstErr) {
        setStreamError(firstErr);
      }
    };

    setConnecting(true);
    const flushTimer = window.setInterval(() => {
      if (document.hidden) return;
      flushQueuedBatch();
    }, 140);

    const onVisibilityChange = () => {
      if (!document.hidden) {
        flushQueuedBatch();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const connectSlot = (slot: StreamSlot, isRetry: boolean) => {
      if (disposed) return;
      if (slot.timer !== null) {
        window.clearTimeout(slot.timer);
        slot.timer = null;
      }
      if (slot.ws) {
        const staleWs = slot.ws;
        slot.ws = null;
        closeWebSocketCleanly(staleWs);
      }
      slot.state = isRetry ? 'reconnecting' : 'connecting';
      syncCounts();

      let wm = watermarksByCtrRef.current.get(slot.cid);
      if (!wm) {
        wm = createLogWatermark();
        watermarksByCtrRef.current.set(slot.cid, wm);
      }
      const acceptEntry =
        isRetry || isHibernationResume ? createResumeDeduper(wm) : null;

      const ws = new WebSocket(api.logsWsUrl(serverId, slot.cid, isRetry ? 20 : 60, true));
      slot.ws = ws;

      ws.onopen = () => {
        if (disposed || slot.ws !== ws) return;
        slot.state = 'open';
        syncCounts();
      };

      ws.onmessage = (ev) => {
        if (disposed || slot.ws !== ws) return;
        try {
          const msg = JSON.parse(ev.data as string);
          if (msg.type === 'ready') {
            slot.attempt = 0;
            slot.channelLimited = false;
            slot.lastErr = '';
            slot.state = 'open';
            syncCounts();
          } else if (msg.type === 'logs' && Array.isArray(msg.entries)) {
            if (slot.attempt > 0 || slot.lastErr) {
              slot.attempt = 0;
              slot.channelLimited = false;
              slot.lastErr = '';
              syncCounts();
            }
            const cname = nameMapRef.current.get(slot.cid) ?? slot.cid.slice(0, 12);
            for (const e of msg.entries as LogEntry[]) {
              const cleanLine = stripAnsi(e.line);
              if (acceptEntry) {
                if (!acceptEntry(e.ts, e.stream, cleanLine)) continue;
              } else {
                advanceLogWatermark(wm, e.ts, e.stream, cleanLine);
              }
              const parsedTs = parseLogTimeMs(e.ts);
              if (parsedTs > 0) {
                lastTsByCtrRef.current.set(slot.cid, parsedTs);
              }
              batchRef.current.push({
                ...e,
                line: cleanLine,
                id: ++seqRef.current,
                containerId: slot.cid,
                containerName: cname,
                level: detectLogLevel(cleanLine),
                stackTrace: isStackTraceLine(cleanLine),
                tsMs: parsedTs,
                sortTsMs: parsedTs,
                dateKey: extractLogDate(e.ts),
              });
            }
            if (batchRef.current.length > MAX_LINES) {
              batchRef.current.splice(0, batchRef.current.length - MAX_LINES);
            }
          } else if (msg.type === 'end') {
            slot.state = 'ended';
            slot.attempt = 0;
            slot.channelLimited = false;
            slot.lastErr = '';
            syncCounts();
            flushQueuedBatch();
          } else if (msg.type === 'error') {
            const errText = String(msg.message || '部分容器日志流异常');
            slot.lastErr = errText;
            if (isSSHChannelLimitError(errText)) {
              slot.channelLimited = true;
            }
            syncCounts();
          }
        } catch {
          // 忽略格式异常的数据包。
        }
      };

      ws.onerror = () => {
        if (disposed || slot.ws !== ws) return;
        if (!slot.lastErr) {
          slot.lastErr = '部分容器日志流连接失败';
        }
        syncCounts();
      };

      ws.onclose = () => {
        if (disposed || slot.ws !== ws) return;
        slot.ws = null;
        closeWebSocketCleanly(ws);
        if (slot.state === 'ended') {
          flushQueuedBatch();
          syncCounts();
          return;
        }
        flushQueuedBatch();
        const canRetry = shouldAutoReconnect({
          attempt: slot.attempt,
          maxAttempts: MAX_AUTO_RECONNECT_ATTEMPTS,
          endedCleanly: false,
          disposed,
          paused: pausedRef.current,
        });
        if (canRetry) {
          const delay = computeReconnectDelayMs(slot.attempt, slot.channelLimited);
          slot.attempt += 1;
          slot.state = 'reconnecting';
          syncCounts();
          slot.timer = window.setTimeout(() => {
            slot.timer = null;
            connectSlot(slot, true);
          }, delay);
        } else {
          slot.state = 'dropped';
          syncCounts();
        }
      };
    };

    // 错峰发起连接，避免同时打开多条 SSH 通道导致瞬时撞上 MaxSessions。
    slots.forEach((slot, idx) => {
      if (idx === 0) {
        connectSlot(slot, false);
      } else {
        slot.timer = window.setTimeout(() => {
          slot.timer = null;
          connectSlot(slot, false);
        }, idx * STREAM_STAGGER_MS);
      }
    });

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearInterval(flushTimer);
      for (const s of slots) {
        if (s.timer !== null) {
          window.clearTimeout(s.timer);
          s.timer = null;
        }
        if (s.ws) {
          const ws = s.ws;
          s.ws = null;
          closeWebSocketCleanly(ws);
        }
      }
    };
  }, [serverId, connected, subKey, reconnectTick, hibernated]);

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
    lastTsByCtrRef.current.clear();
    setLines([]);
    setMatchCursor(-1);
    setHighlightId(null);
    setStreamError('');
  };

  const { re: matchRe, invalid: invalidRegex } = useMemo(
    () => compileSearchRegex(deferredSearch, useRegex, 'i'),
    [deferredSearch, useRegex],
  );

  const filtered = useMemo(() => {
    const keepStackByCtr = new Map<string, boolean>();
    return lines.filter((item) => {
      if (levelFilter !== 'all') {
        if (item.level === levelFilter) {
          keepStackByCtr.set(item.containerId, true);
        } else if (keepStackByCtr.get(item.containerId) && item.stackTrace) {
          // 保留该容器上一条匹配错误/警告后的异常堆栈行。
        } else {
          keepStackByCtr.set(item.containerId, false);
          return false;
        }
      } else if (hideDebug && item.level === 'DEBUG') {
        return false;
      }
      if (!matchRe) return true;
      const hay = useRegex && item.line.length > 8192 ? item.line.slice(0, 8192) : item.line;
      return matchRe.test(hay) || matchRe.test(item.containerName);
    });
  }, [lines, levelFilter, hideDebug, matchRe, useRegex]);

  const rowHeight = useMemo(() => computeLogRowHeight(fontSize), [fontSize]);

  type VirtualMergedRow =
    | { kind: 'date'; key: string; dateKey: string }
    | { kind: 'log'; item: MergedLine };

  const { virtualItems, logVirtualIndices } = useMemo(() => {
    const items: VirtualMergedRow[] = [];
    const indices: number[] = [];
    let lastDateKey = '';
    for (const item of filtered) {
      if (item.dateKey && item.dateKey !== lastDateKey) {
        lastDateKey = item.dateKey;
        items.push({ kind: 'date', key: `date-${item.dateKey}-${item.id}`, dateKey: item.dateKey });
      }
      indices.push(items.length);
      items.push({ kind: 'log', item });
    }
    return { virtualItems: items, logVirtualIndices: indices };
  }, [filtered]);

  const virtualWindow = useVirtualRows(scrollRef, {
    count: wrapLines ? 0 : virtualItems.length,
    rowHeight,
    overscan: 14,
    threshold: 80,
    resetKey: serverId,
  });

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
      const target = filtered[nextIdx];
      const vIdx = logVirtualIndices[nextIdx] ?? nextIdx;
      setAutoScroll(false);
      setHighlightId(target.id);
      const el = scrollRef.current;
      if (el) {
        const domRow = el.querySelector<HTMLElement>(`[data-log-id="${target.id}"]`);
        if (wrapLines) {
          domRow?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else if (
          virtualWindow.virtualized &&
          (vIdx < virtualWindow.startIndex || vIdx >= virtualWindow.endIndex || !domRow)
        ) {
          el.scrollTop = computeCenteredScrollTop(vIdx, rowHeight, el.clientHeight);
        } else if (domRow) {
          domRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else {
          el.scrollTop = computeCenteredScrollTop(vIdx, rowHeight, el.clientHeight);
        }
      }
      if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightId((cur) => (cur === target.id ? null : cur));
      }, 2200);
    },
    [filtered, matchCursor, logVirtualIndices, wrapLines, virtualWindow, rowHeight, scrollRef, setAutoScroll],
  );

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
          hint: c.stack ? `${c.stack} · ${c.image}` : c.image,
          badge: c.abnormal ? st.label : undefined,
          badgeClass: 'bg-danger-soft text-danger-fg',
        };
      }),
    [allEligible],
  );

  const stackNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of allEligible) {
      if (c.stack) counts.set(c.stack, (counts.get(c.stack) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 6)
      .map(([name]) => name);
  }, [allEligible]);

  const selectStackPreset = (stackName: string) => {
    const ids = allEligible
      .filter((c) => c.stack === stackName)
      .slice(0, MAX_STREAMS)
      .map((c) => c.id);
    setUserCleared(ids.length === 0);
    setSubscribedIds(ids);
  };

  const reducedStreamIds = useMemo(
    () => suggestReducedStreamIds(subscribedIds),
    [subscribedIds],
  );
  const showStreamGuidance =
    !hibernated &&
    connected &&
    subscribedIds.length > 0 &&
    (channelLimitHit || isSSHChannelLimitError(streamError) || (!connecting && droppedCount > 0));

  const selectRunningPreset = () => {
    setUserCleared(false);
    setSubscribedIds(
      allEligible.filter((c) => c.state === 'running').slice(0, DEFAULT_AUTO_STREAMS).map((c) => c.id),
    );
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

  const exportMergedLogs = () => {
    if (filtered.length === 0) return;
    const text = formatMergedLogsExport(filtered) + '\n';
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const pad = (n: number) => String(n).padStart(2, '0');
    const now = new Date();
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = `devdeck-merged-logs-${stamp}.log`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const toggleClass = (active: boolean) =>
    `dv-btn-secondary ${active ? 'border-accent-border bg-accent-soft text-accent-fg' : 'text-fg-2'}`;
  const hasExtraFilter = hideDebug && levelFilter === 'all';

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
    <main className="flex h-full min-h-0 flex-col bg-bg">
      <div className="dv-module-header space-y-1.5 px-4 py-2">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <div
            className="flex min-w-[150px] max-w-[360px] flex-1 items-center gap-1"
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
              placeholder={useRegex ? '正则过滤日志或容器名…' : '搜索日志或容器名…'}
              ariaLabel="搜索聚合日志"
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
              {
                value: 'ERR',
                label: errCount > 0 ? `错误 ${errCount}` : '错误',
                activeClass: 'bg-danger-solid text-white',
              },
              { value: 'WARN', label: '警告', activeClass: 'bg-warning-solid text-white' },
            ]}
          />

          {allEligible.length > 0 && (
            <MultiSelectPopover
              compact
              label="选择容器"
              options={selectorOptions}
              selectedIds={subscribedIds}
              maxSelected={MAX_STREAMS}
              searchPlaceholder="搜索容器名、编排栈或镜像…"
              quickActions={[
                { label: '运行中', onClick: selectRunningPreset },
                { label: '仅异常', onClick: selectAbnormalPreset },
                ...stackNames.map((s) => ({ label: `栈:${s}`, onClick: () => selectStackPreset(s) })),
                { label: '清空', onClick: clearSubscriptions },
              ]}
              onToggle={toggleSub}
            />
          )}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-pressed={wrapLines}
              aria-label={wrapLines ? '切换为横向滚动' : '切换为自动换行'}
              title={wrapLines ? '切换为横向滚动（长 JSON 更清晰）' : '切换为自动换行'}
              onClick={() => setWrapLines((v) => !v)}
              className={`${toggleClass(wrapLines)} h-7 w-7 px-0`}
            >
              <WrapText className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-pressed={autoScroll}
              aria-label="自动滚到底部"
              title={autoScroll ? '关闭自动跟随' : '开启自动跟随'}
              onClick={() => setAutoScroll((v) => !v)}
              className={`${toggleClass(autoScroll)} h-7 w-7 px-0`}
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={filtered.length === 0}
              aria-label="导出当前筛选日志"
              title="导出当前筛选的聚合日志 (.log)"
              onClick={exportMergedLogs}
              className="dv-btn-secondary h-7 w-7 px-0 text-fg-2 disabled:opacity-45"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="清空日志"
              title="清空日志"
              onClick={clearLines}
              className="dv-btn-secondary h-7 w-7 px-0 text-fg-2"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>

            <div ref={moreRef} className="relative">
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={moreOpen}
                aria-label="更多显示设置"
                title="显示与降噪设置"
                onClick={() => setMoreOpen((v) => !v)}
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
                  aria-label="更多显示设置"
                  className="dv-rise-in absolute right-0 top-[calc(100%+6px)] z-30 w-[224px] space-y-2.5 rounded-lg border border-line bg-surface p-3 text-xs shadow-lg"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-fg-2">日志字号</span>
                    <LogFontSizeControl value={fontSize} onChange={setFontSize} />
                  </div>
                  <div className="border-t border-line pt-2.5">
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
                  </div>
                </div>
              )}
            </div>

            <span className="mx-0.5 h-4 w-px bg-line" aria-hidden="true" />

            <button
              type="button"
              aria-pressed={paused}
              onClick={() => setPaused((v) => !v)}
              className={`dv-btn-secondary h-7 px-2.5 text-xs ${
                paused ? 'border-warning-border bg-warning-soft text-warning-fg' : ''
              }`}
            >
              {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              {paused ? '继续' : '暂停'}
            </button>
            {(streamError || (connected && !connecting && subscribedIds.length > 0 && (droppedCount > 0 || reconnectingCount > 0))) && (
              <button
                type="button"
                onClick={() => {
                  setStreamError('');
                  setChannelLimitHit(false);
                  setReconnectTick((t) => t + 1);
                }}
                className="dv-btn-primary h-7 px-2.5 text-xs"
              >
                <PlugZap className="h-3.5 w-3.5" />
                重连
              </button>
            )}
          </div>
        </div>

        {subscribedContainers.length > 0 && (
          <div className="relative">
          <div className="dv-no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5 pr-8">
            {subscribedContainers.map((c) => (
              <span
                key={c.id}
                className={`inline-flex shrink-0 items-center gap-1 rounded-sm border py-0.5 pl-2 pr-1 text-xs font-medium ${containerTagClass(c.id)}`}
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
                  className="rounded p-0.5 opacity-60 transition hover:bg-fg/10 hover:opacity-100"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-surface to-transparent"
          />
          </div>
        )}
      </div>

      {showStreamGuidance && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-warning-border bg-warning-soft px-4 py-2 text-xs text-warning-fg"
        >
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {channelLimitHit || isSSHChannelLimitError(streamError)
                ? reconnectingCount > 0
                  ? `远端 SSH 并发通道紧张（MaxSessions），已为 ${reconnectingCount} 条流开启指数退避重连，建议降低并发流数`
                  : '远端 SSH 并发通道数已达上限（MaxSessions），部分容器流已暂停，建议降低并发流数或暂停后台自动刷新'
                : `${droppedCount} 条容器日志流已断开${reconnectingCount > 0 ? `，另有 ${reconnectingCount} 条正在自动重连` : ''}`}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {reducedStreamIds.length < subscribedIds.length && (
              <button
                type="button"
                onClick={() => {
                  setStreamError('');
                  setChannelLimitHit(false);
                  setSubscribedIds(reducedStreamIds);
                }}
                className="dv-btn-secondary h-7 px-2.5 text-xs"
              >
                降至 {reducedStreamIds.length} 路流
              </button>
            )}
            {autoRefreshSec > 0 && onPauseAutoRefresh && (
              <button
                type="button"
                onClick={onPauseAutoRefresh}
                className="dv-btn-secondary h-7 px-2.5 text-xs"
              >
                暂停后台自动刷新
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setStreamError('');
                setChannelLimitHit(false);
                setReconnectTick((t) => t + 1);
              }}
              className="dv-btn-secondary h-7 px-2.5 text-xs"
            >
              <PlugZap className="h-3 w-3" />
              立即重连
            </button>
          </div>
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        style={{ fontSize }}
        className="font-mono-code min-h-0 flex-1 overflow-auto bg-sunken leading-[1.6]"
      >
        {allEligible.length === 0 ? (
          <div className="dv-grid-bg font-ui-sans flex h-full flex-col items-center justify-center p-6 text-center">
            <EmptyState
              variant="stage"
              icon={<ScrollText className="h-5 w-5" />}
              title="暂无运行中或异常容器"
              description="启动容器后，此处会自动汇总最多 12 个容器的实时日志流。"
              tags={['实时聚合', '最多 12 流', '级别筛选']}
            />
          </div>
        ) : filtered.length === 0 ? (
          <div className="dv-grid-bg font-ui-sans flex h-full items-center justify-center px-6 text-center text-xs text-fg-3">
            {subscribedIds.length === 0 ? (
              '请先在上方「选择容器」勾选要聚合的容器'
            ) : connecting && activeCount === 0 ? (
              <LatticeLoader label="正在建立实时日志通道…" />
            ) : (
              `暂无匹配日志行（已连接 ${activeCount} 个容器流）`
            )}
          </div>
        ) : !wrapLines && virtualWindow.virtualized ? (
          <>
            {virtualWindow.topPad > 0 && (
              <div aria-hidden="true" style={{ height: `${virtualWindow.topPad}px` }} />
            )}
            {virtualItems.slice(virtualWindow.startIndex, virtualWindow.endIndex).map((row) =>
              row.kind === 'date' ? (
                <div
                  key={row.key}
                  style={{ height: `${rowHeight}px` }}
                  className="flex items-center gap-2 border-y border-line bg-bg px-3 text-xs font-semibold text-fg-3"
                >
                  <span>{row.dateKey}</span>
                </div>
              ) : (
                <MergedRow
                  key={row.item.id}
                  item={row.item}
                  rowHeight={rowHeight}
                  wrapLines={wrapLines}
                  highlighted={highlightId === row.item.id}
                  onOpen={onOpenContainer}
                />
              ),
            )}
            {virtualWindow.bottomPad > 0 && (
              <div aria-hidden="true" style={{ height: `${virtualWindow.bottomPad}px` }} />
            )}
          </>
        ) : (() => {
          let lastDateKey = '';
          return filtered.map((item) => {
            const showDateDivider = Boolean(item.dateKey && item.dateKey !== lastDateKey);
            if (item.dateKey) lastDateKey = item.dateKey;
            return (
              <Fragment key={item.id}>
                {showDateDivider && (
                  <div className="flex items-center gap-2 border-y border-line bg-bg px-3 py-0.5 text-xs font-semibold text-fg-3">
                    <span>{item.dateKey}</span>
                  </div>
                )}
                <MergedRow
                  item={item}
                  rowHeight={rowHeight}
                  wrapLines={wrapLines}
                  highlighted={highlightId === item.id}
                  onOpen={onOpenContainer}
                />
              </Fragment>
            );
          });
        })()}
      </div>
      <GradualBlur scrollRef={scrollRef} position="both" size={24} fadeColor="var(--surface-sunken)" />
      </div>

      <footer className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-4 text-xs text-fg-2">
        <span
          title={streamError || undefined}
          className={`inline-flex min-w-0 items-center gap-1.5 truncate font-medium leading-none ${
            streamError
              ? channelLimitHit || isSSHChannelLimitError(streamError)
                ? 'text-warning-fg'
                : 'text-danger-fg'
              : reconnectingCount > 0
                ? 'text-warning-fg'
                : 'text-fg-2'
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${
              streamError
                ? channelLimitHit || isSSHChannelLimitError(streamError)
                  ? 'bg-warning dv-pulse'
                  : 'bg-danger'
                : connecting
                  ? 'bg-accent dv-pulse'
                  : reconnectingCount > 0
                    ? 'bg-warning dv-pulse'
                    : activeCount > 0
                      ? paused
                        ? 'bg-warning'
                        : 'bg-success dv-pulse'
                      : 'bg-fg-3'
            }`}
          />
          <span className="truncate">
            {streamError ||
              (connecting
                ? '正在连接实时流…'
                : reconnectingCount > 0
                  ? `已连接 ${activeCount} 条实时流 · ${reconnectingCount} 条正在退避重连…`
                  : activeCount === 0 && endedCount > 0
                    ? `已读取 ${endedCount} 个已退出容器历史日志`
                    : endedCount > 0
                      ? `已连接 ${activeCount} 条实时流 · ${endedCount} 个已退出`
                      : paused && activeCount > 0
                        ? `已暂停 · ${activeCount} 条实时流`
                        : `已连接 ${activeCount} 条实时流`)}
          </span>
        </span>
        <span className="tabular-nums shrink-0 whitespace-nowrap text-fg-3">
          显示 {filtered.length} / {lines.length} 行
        </span>
      </footer>
    </main>
  );
}
