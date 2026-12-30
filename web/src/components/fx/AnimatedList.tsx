import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useFxLevel } from './useFxLevel';

interface AnimatedListProps {
  /** 当前激活项索引（用于渲染平滑滑动的背景高亮条） */
  activeIndex?: number;
  /** 高亮条样式（默认跟随表面微发光 + 细蓝边） */
  indicatorClassName?: string;
  className?: string;
  children: ReactNode;
}

/** 带滑动选中态与弹簧入场的列表容器。 */
export function AnimatedList({
  activeIndex = -1,
  indicatorClassName = 'rounded-md bg-surface shadow-xs ring-1 ring-inset ring-accent-border',
  className = '',
  children,
}: AnimatedListProps) {
  const { enabled } = useFxLevel();
  const wrapRef = useRef<HTMLDivElement>(null);
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;

  const [rect, setRect] = useState<{ top: number; height: number; ready: boolean }>({
    top: 0,
    height: 0,
    ready: false,
  });

  const measure = useCallback(() => {
    const container = wrapRef.current;
    const idx = activeIndexRef.current;
    if (!container || idx < 0) {
      setRect((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const items = container.querySelectorAll<HTMLElement>(':scope > [data-animated-item]');
    const target = items[idx];
    if (!target) {
      setRect((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const top = target.offsetTop;
    const height = target.offsetHeight;
    setRect((prev) =>
      prev.ready && prev.top === top && prev.height === height ? prev : { top, height, ready: true },
    );
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [activeIndex, measure]);

  // 仅在容器挂载时创建一次尺寸观察器，避免切换选中项时反复销毁重建
  useEffect(() => {
    const container = wrapRef.current;
    if (!container) return;
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    return () => ro.disconnect();
  }, [measure]);

  return (
    <div ref={wrapRef} className={`relative ${className}`}>
      {enabled && rect.ready && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 top-0 transition-[transform,height] duration-[260ms] ease-[var(--ease-spring)] motion-reduce:transition-none ${indicatorClassName}`}
          style={{
            height: `${rect.height}px`,
            transform: `translate3d(0, ${rect.top}px, 0)`,
          }}
        />
      )}
      {children}
    </div>
  );
}

interface AnimatedListItemProps {
  index?: number;
  className?: string;
  children: ReactNode;
}

export function AnimatedListItem({ index = 0, className = '', children }: AnimatedListItemProps) {
  const { enabled, isVivid } = useFxLevel();
  const cappedDelay = Math.min(index, 12) * (isVivid ? 26 : 16);

  return (
    <div
      data-animated-item=""
      className={`relative z-10 ${enabled ? 'dv-list-item-in' : ''} ${className}`}
      style={enabled ? { animationDelay: `${cappedDelay}ms` } : undefined}
    >
      {children}
    </div>
  );
}
