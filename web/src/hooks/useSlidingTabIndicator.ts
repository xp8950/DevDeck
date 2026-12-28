import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useFxLevel } from '../components/fx/useFxLevel';

export interface SlidingTabIndicatorState {
  left: number;
  width: number;
  ready: boolean;
}

/**
 * 共享底边滑动标签指示条 Hook：基于 ResizeObserver 与 window.resize 实时追踪激活标签位置。
 */
export function useSlidingTabIndicator<K extends string>(
  activeKey: K,
  deps: ReadonlyArray<unknown> = [],
) {
  const { enabled, reducedMotion } = useFxLevel();
  const containerRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Partial<Record<K, HTMLButtonElement | null>>>({});
  const [indicator, setIndicator] = useState<SlidingTabIndicatorState>({
    left: 0,
    width: 0,
    ready: false,
  });

  const setTabRef = useCallback(
    (key: K) => (el: HTMLButtonElement | null) => {
      tabRefs.current[key] = el;
    },
    [],
  );

  const measure = useCallback(() => {
    const el = tabRefs.current[activeKey];
    if (!el) {
      setIndicator((cur) => (cur.ready ? { left: 0, width: 0, ready: false } : cur));
      return;
    }
    const left = el.offsetLeft;
    const width = el.offsetWidth;
    setIndicator((cur) =>
      cur.ready && cur.left === left && cur.width === width
        ? cur
        : { left, width, ready: width > 0 },
    );
  }, [activeKey]);

  useLayoutEffect(() => {
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measure, ...deps]);

  useEffect(() => {
    const onResize = () => measure();
    window.addEventListener('resize', onResize);

    if (typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', onResize);
    }

    const ro = new ResizeObserver(() => measure());
    if (containerRef.current) ro.observe(containerRef.current);
    const activeEl = tabRefs.current[activeKey];
    if (activeEl) ro.observe(activeEl);

    return () => {
      window.removeEventListener('resize', onResize);
      ro.disconnect();
    };
  }, [activeKey, measure]);

  return {
    containerRef,
    setTabRef,
    indicator,
    animate: enabled && !reducedMotion,
  };
}
