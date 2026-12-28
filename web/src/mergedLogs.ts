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

function compareMergedLog(a: SortableMergedLog, b: SortableMergedLog): number {
  if (a.sortTsMs !== b.sortTsMs) return a.sortTsMs - b.sortTsMs;
  if (a.containerId !== b.containerId) return a.containerId < b.containerId ? -1 : 1;
  return a.id - b.id;
}

/**
 * 将新到达的容器日志批次合并入时间轴缓冲区：
 * - 多行异常堆栈或缩进续行（tsMs === 0）紧跟同容器上一条日志的 sortTsMs，绝不与报错首行拆散；
 * - 无时间戳的独立实时日志行采用当前最新时间水位，避免缓冲区满 maxLines 后被旧时间戳钉在头部遭裁剪丢弃；
 * - 有交错时间戳时仅对小批次排序后与已有有序缓冲做 O(N+M) 双指针归并，避免全量 O(N log N) 重排。
 */
export function mergeChronologicalLogBatch(
  prev: readonly SortableMergedLog[],
  take: SortableMergedLog[],
  lastTsByContainer: Map<string, number>,
  maxLines: number,
  fallbackNowMs = Date.now(),
): SortableMergedLog[] {
  if (take.length === 0) return prev as SortableMergedLog[];

  let lastItem: SortableMergedLog | null = prev.length > 0 ? prev[prev.length - 1] : null;
  let lastGlobalSortTs = lastItem ? lastItem.sortTsMs : 0;
  let needsMerge = false;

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
    if (lastItem && compareMergedLog(item, lastItem) < 0) {
      needsMerge = true;
    }
    lastItem = item;
  }

  if (!needsMerge) {
    const appended = prev.concat(take);
    return appended.length > maxLines ? appended.slice(-maxLines) : appended;
  }

  if (take.length > 1) {
    take.sort(compareMergedLog);
  }

  // prev 与 take 均已按 compareMergedLog 升序，双指针 O(N+M) 归并并保留尾部 maxLines 条。
  const total = prev.length + take.length;
  const skip = total > maxLines ? total - maxLines : 0;
  const out = new Array<SortableMergedLog>(total - skip);
  let i = 0;
  let j = 0;
  let seen = 0;
  let outIdx = 0;
  while (i < prev.length && j < take.length) {
    const next = compareMergedLog(prev[i], take[j]) <= 0 ? prev[i++] : take[j++];
    if (seen >= skip) out[outIdx++] = next;
    seen++;
  }
  while (i < prev.length) {
    const next = prev[i++];
    if (seen >= skip) out[outIdx++] = next;
    seen++;
  }
  while (j < take.length) {
    const next = take[j++];
    if (seen >= skip) out[outIdx++] = next;
    seen++;
  }
  return out;
}

export function formatMergedLogsExport(items: readonly SortableMergedLog[]): string {
  return items
    .map((item) => `[${item.ts || '-'}] [${item.containerName}] [${item.level}] ${item.line}`)
    .join('\n');
}
