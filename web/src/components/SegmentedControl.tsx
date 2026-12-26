import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useFxLevel } from './fx/useFxLevel';

interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  activeClass?: string;
}

interface Props<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  size?: 'xs' | 'sm';
  fullWidth?: boolean;
  className?: string;
}

/**
 * React Bits Pill Nav 风格分段控件：
 * - bg-sunken 凹槽容器 + 物理弹性滑动滑块（GPU translate3d + 切换冲量微拉伸）
 * - 严格保持等高居中与暗色/浅色双高对比度文本
 */
export default function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  size = 'sm',
  fullWidth = false,
  className = '',
}: Props<T>) {
  const { enabled } = useFxLevel();
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });
  const [sliding, setSliding] = useState(false);
  const prevIdxRef = useRef(-1);
  const slideTimerRef = useRef<number | null>(null);

  const activeIdx = Math.max(0, options.findIndex((o) => o.value === value));
  const activeOption = options[activeIdx];
  const hasCustomActive = Boolean(activeOption?.activeClass);
  const activeBgClass =
    activeOption?.activeClass ??
    'bg-surface shadow-xs ring-1 ring-inset ring-line-strong/70';

  const measure = () => {
    const btn = btnRefs.current[activeIdx];
    if (!btn) return;
    setThumb((prev) =>
      prev.ready && prev.left === btn.offsetLeft && prev.width === btn.offsetWidth
        ? prev
        : { left: btn.offsetLeft, width: btn.offsetWidth, ready: true },
    );
  };

  useLayoutEffect(() => {
    if (prevIdxRef.current !== -1 && prevIdxRef.current !== activeIdx && enabled) {
      setSliding(true);
      if (slideTimerRef.current) window.clearTimeout(slideTimerRef.current);
      slideTimerRef.current = window.setTimeout(() => setSliding(false), 240);
    }
    prevIdxRef.current = activeIdx;
    measure();
  }, [activeIdx, options.length, size, enabled]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const btn of btnRefs.current) {
      if (btn) ro.observe(btn);
    }
    return () => {
      ro.disconnect();
      if (slideTimerRef.current) window.clearTimeout(slideTimerRef.current);
    };
  }, [activeIdx, options.length, size]);

  const heightCls = size === 'xs' ? 'h-7' : 'h-8';
  const itemPadCls = size === 'xs' ? 'px-2.5' : 'px-3';

  return (
    <div
      ref={wrapRef}
      role="group"
      aria-label={ariaLabel}
      className={`relative inline-flex ${heightCls} shrink-0 items-stretch overflow-hidden rounded-md bg-sunken p-0.5 text-xs font-medium ring-1 ring-inset ring-line/70 ${
        fullWidth ? 'w-full' : ''
      } ${className}`}
    >
      {thumb.ready && (
        <span
          aria-hidden="true"
          data-pill-sliding={sliding ? 'on' : undefined}
          style={{
            width: `${thumb.width}px`,
            transform: `translate3d(${thumb.left - 2}px, 0, 0)${sliding ? ' scaleX(1.04) scaleY(0.95)' : ''}`,
          }}
          className={`pointer-events-none absolute bottom-0.5 left-0.5 top-0.5 rounded-sm transition-[transform,width,background-color] duration-[280ms] ease-[var(--ease-spring)] motion-reduce:transition-none ${activeBgClass}`}
        />
      )}
      {options.map((opt, idx) => {
        const active = value === opt.value;
        const activeTextCls = hasCustomActive ? 'font-semibold text-white' : 'font-semibold text-fg';
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el;
            }}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={`relative z-10 inline-flex items-center justify-center whitespace-nowrap rounded-sm leading-none ${itemPadCls} transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-ring ${
              fullWidth ? 'flex-1' : ''
            } ${active ? activeTextCls : 'text-fg-2 hover:text-fg'}`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
