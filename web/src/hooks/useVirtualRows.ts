import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  computeVirtualWindow,
  syncVirtualScrollElement,
  type VirtualWindowResult,
} from './virtualWindow.ts';

interface UseVirtualRowsOptions {
  count: number;
  rowHeight: number;
  overscan?: number;
  threshold?: number;
  resetKey?: unknown;
}

/**
 * 为原生 HTML <table> 滚动容器提供基于上下占位行的轻量虚拟滚动，保留粘性表头与列宽同步。
 */
export function useVirtualRows(
  scrollRef: RefObject<HTMLElement | null>,
  { count, rowHeight, overscan = 12, threshold = 80, resetKey }: UseVirtualRowsOptions,
): VirtualWindowResult {
  const [metrics, setMetrics] = useState({ scrollTop: 0, viewportHeight: 520 });
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const rafRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const wasHiddenRef = useRef(false);
  const active = count > threshold;

  if (!Object.is(prevResetKey, resetKey)) {
    setPrevResetKey(resetKey);
    if (metrics.scrollTop !== 0) {
      setMetrics((prev) => ({ ...prev, scrollTop: 0 }));
    }
  }

  useLayoutEffect(() => {
    lastScrollTopRef.current = 0;
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [resetKey, scrollRef]);

  useEffect(() => {
    if (!active) {
      wasHiddenRef.current = false;
      setMetrics((prev) => (prev.scrollTop === 0 ? prev : { ...prev, scrollTop: 0 }));
      return;
    }
    const el = scrollRef.current;
    if (!el) return;

    const sync = () => {
      rafRef.current = 0;
      const next = syncVirtualScrollElement(el, lastScrollTopRef, wasHiddenRef);
      if (!next) return;
      setMetrics((prev) =>
        (next.scrollTop === 0
          ? prev.scrollTop === 0
          : Math.abs(prev.scrollTop - next.scrollTop) < 4) &&
        Math.abs(prev.viewportHeight - next.viewportHeight) < 4
          ? prev
          : next,
      );
    };

    sync();

    const onScroll = () => {
      if (!rafRef.current) {
        rafRef.current = window.requestAnimationFrame(sync);
      }
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onScroll);
      ro.observe(el);
    }

    return () => {
      el.removeEventListener('scroll', onScroll);
      ro?.disconnect();
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [scrollRef, active]);

  // 行数变化（如过滤收敛）时立即重读被浏览器裁剪后的真实 scrollTop。
  useEffect(() => {
    if (!active) return;
    const el = scrollRef.current;
    if (!el) return;
    const next = syncVirtualScrollElement(el, lastScrollTopRef, wasHiddenRef);
    if (!next) return;
    setMetrics((prev) =>
      prev.scrollTop === next.scrollTop && prev.viewportHeight === next.viewportHeight
        ? prev
        : next,
    );
  }, [active, count, scrollRef]);

  return useMemo(
    () =>
      computeVirtualWindow({
        count,
        rowHeight,
        scrollTop: metrics.scrollTop,
        viewportHeight: metrics.viewportHeight,
        overscan,
        threshold,
      }),
    [count, rowHeight, metrics.scrollTop, metrics.viewportHeight, overscan, threshold],
  );
}
