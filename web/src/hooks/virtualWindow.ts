interface VirtualWindowInput {
  count: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
  threshold?: number;
}

export interface VirtualWindowResult {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topPad: number;
  bottomPad: number;
}

/**
 * 计算固定行高表格的可视行切片与上下占位高度，保证总滚动高度恒等于 count * rowHeight。
 */
export function computeVirtualWindow({
  count,
  rowHeight,
  scrollTop,
  viewportHeight,
  overscan = 12,
  threshold = 80,
}: VirtualWindowInput): VirtualWindowResult {
  const safeCount = Math.max(0, Math.floor(count));
  const safeRowH = Math.max(1, Math.floor(rowHeight));
  if (safeCount === 0) {
    return { virtualized: false, startIndex: 0, endIndex: 0, topPad: 0, bottomPad: 0 };
  }
  if (safeCount <= threshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: safeCount,
      topPad: 0,
      bottomPad: 0,
    };
  }

  const safeViewportH = Math.max(safeRowH, viewportHeight || 480);
  const safeScrollTop = Math.max(0, scrollTop || 0);
  const safeOverscan = Math.max(0, Math.floor(overscan));

  const firstVisible = Math.min(safeCount - 1, Math.floor(safeScrollTop / safeRowH));
  const visibleRows = Math.max(1, Math.ceil(safeViewportH / safeRowH) + 1);
  const startIndex = Math.max(0, firstVisible - safeOverscan);
  const endIndex = Math.min(safeCount, firstVisible + visibleRows + safeOverscan);

  const topPad = startIndex * safeRowH;
  const bottomPad = Math.max(0, (safeCount - endIndex) * safeRowH);

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topPad,
    bottomPad,
  };
}

/**
 * 读取滚动容器实时度量；当容器处于 display: none（宽高均为 0）时标记隐藏并返回 null，
 * 待重新可见且浏览器将 scrollTop 归零时自动还原先前滚动偏移。
 */
export function syncVirtualScrollElement(
  el: { scrollTop: number; clientHeight: number; clientWidth: number },
  lastScrollTopRef: { current: number },
  wasHiddenRef: { current: boolean },
  fallbackViewportHeight = 520,
): { scrollTop: number; viewportHeight: number } | null {
  if (el.clientHeight <= 0 && el.clientWidth <= 0) {
    wasHiddenRef.current = true;
    return null;
  }
  if (el.clientHeight > 0) {
    if (wasHiddenRef.current) {
      wasHiddenRef.current = false;
      if (el.scrollTop === 0 && lastScrollTopRef.current > 0) {
        el.scrollTop = lastScrollTopRef.current;
      }
    }
    const nextTop = el.scrollTop;
    lastScrollTopRef.current = nextTop;
    return { scrollTop: nextTop, viewportHeight: el.clientHeight };
  }
  return {
    scrollTop: el.scrollTop,
    viewportHeight: fallbackViewportHeight,
  };
}
