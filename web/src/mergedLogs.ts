import type { LogEntry, LogLevel } from './types.ts';

export interface SortableMergedLog extends LogEntry {
  id: number;
  containerId: string;
  containerName: string;
  level: LogLevel;
  stackTrace: boolean;
  tsMs: number;
  sortTsMs: number;
  dateKey: string;
}

const CONTINUATION_LINE_RE = /^(?:\s+|Caused by:|Suppressed:|\.{3}\s+\d+\s+more)/;

/**
 * 将新到达的容器日志批次合并入时间轴缓冲区：
 * - 多行异常堆栈或缩进续行（tsMs === 0）紧跟同容器上一条日志的 sortTsMs，绝不与报错首行拆散；
 * - 无时间戳的独立实时日志行采用当前最新时间水位，避免缓冲区满 maxLines 后被旧时间戳钉在头部遭裁剪丢弃。
 */
export function mergeChronologicalLogBatch(
  prev: readonly SortableMergedLog[],
  take: SortableMergedLog[],
  lastTsByContainer: Map<string, number>,
  maxLines: number,
  fallbackNowMs = Date.now(),
): SortableMergedLog[] {
  if (take.length === 0) return prev as SortableMergedLog[];

  let lastGlobalSortTs = prev.length > 0 ? prev[prev.length - 1].sortTsMs : 0;
  let needsSort = false;
  let cursorSortTs = lastGlobalSortTs;

  for (const item of take) {
    if (item.tsMs > 0) {
      item.sortTsMs = item.tsMs;
      lastTsByContainer.set(item.containerId, item.tsMs);
      lastGlobalSortTs = Math.max(lastGlobalSortTs, item.tsMs);
    } else {
      const prevCtrTs = lastTsByContainer.get(item.containerId);
      const isContinuation = item.stackTrace || CONTINUATION_LINE_RE.test(item.line);
      const inherited =
        isContinuation && prevCtrTs !== undefined
          ? prevCtrTs
          : Math.max(lastGlobalSortTs, prevCtrTs ?? 0, fallbackNowMs);
      item.sortTsMs = inherited;
      lastTsByContainer.set(item.containerId, inherited);
      lastGlobalSortTs = Math.max(lastGlobalSortTs, inherited);
    }
    if (cursorSortTs > 0 && item.sortTsMs < cursorSortTs) {
      needsSort = true;
    }
    cursorSortTs = item.sortTsMs;
  }

  const merged = prev.concat(take);
  if (needsSort) {
    merged.sort((a, b) => {
      if (a.sortTsMs !== b.sortTsMs) return a.sortTsMs - b.sortTsMs;
      if (a.containerId !== b.containerId) return a.containerId.localeCompare(b.containerId);
      return a.id - b.id;
    });
  }
  return merged.length > maxLines ? merged.slice(-maxLines) : merged;
}

export function formatMergedLogsExport(items: readonly SortableMergedLog[]): string {
  return items
    .map((item) => `[${item.ts || '-'}] [${item.containerName}] [${item.level}] ${item.line}`)
    .join('\n');
}
