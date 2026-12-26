import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useFxLevel } from './useFxLevel';

interface Props<T extends number> {
  options: readonly T[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
  barCount?: number;
  unit?: string;
}

/**
 * React Bits Wake Slider（细竖条速度尾浪滑块）：
 * - 无传统圆点滑块，由细竖条阵列构成
 * - 拖拽或点击切换档位时，根据指针速度在当前档周围抬起柔性尾浪
 */
export default function WakeSlider<T extends number>({
  options,
  value,
  onChange,
  ariaLabel,
  barCount = 9,
  unit = '',
}: Props<T>) {
  const { enabled } = useFxLevel();
  const trackRef = useRef<HTMLDivElement>(null);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const lastMoveRef = useRef<{ x: number; t: number } | null>(null);
  const [wakeBoost, setWakeBoost] = useState(0);

  const activeIdx = Math.max(0, options.indexOf(value));
  const activeRatio = options.length > 1 ? activeIdx / (options.length - 1) : 0;

  const pickByClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el || options.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (options.length - 1));
    const next = options[Math.max(0, Math.min(options.length - 1, idx))];
    setHoverRatio(ratio);
    if (next !== value) onChange(next);
  };

  const bars = useMemo(() => {
    const focus = hoverRatio ?? activeRatio;
    return Array.from({ length: barCount }, (_, i) => {
      const r = barCount > 1 ? i / (barCount - 1) : 0;
      const dist = Math.abs(r - focus);
      const passed = r <= activeRatio + 0.001;
      const proximity = enabled ? Math.max(0, 1 - dist / 0.42) : r === activeRatio ? 1 : 0;
      const h = 8 + proximity * (dragging ? 11 + wakeBoost * 3 : 8);
      return { i, h: Math.min(20, Math.round(h)), passed, isExact: Math.abs(r - activeRatio) < 0.08 };
    });
  }, [barCount, activeRatio, hoverRatio, dragging, wakeBoost, enabled]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    lastMoveRef.current = { x: e.clientX, t: performance.now() };
    pickByClientX(e.clientX);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0) {
      setHoverRatio(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)));
    }
    if (!dragging) return;
    const now = performance.now();
    const prev = lastMoveRef.current;
    if (prev) {
      const speed = Math.abs(e.clientX - prev.x) / Math.max(8, now - prev.t);
      setWakeBoost(Math.min(1, speed * 1.4));
    }
    lastMoveRef.current = { x: e.clientX, t: now };
    pickByClientX(e.clientX);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
    setWakeBoost(0);
    lastMoveRef.current = null;
  };

  return (
    <div
      className="inline-flex h-8 shrink-0 items-center gap-2 rounded-md bg-sunken px-2 ring-1 ring-inset ring-line/70"
      title={`${ariaLabel}：当前 ${value}${unit}（可拖拽竖条或点击数字切换）`}
    >
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={ariaLabel}
        aria-valuemin={options[0]}
        aria-valuemax={options[options.length - 1]}
        aria-valuenow={value}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => {
          if (!dragging) setHoverRatio(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault();
            onChange(options[Math.min(options.length - 1, activeIdx + 1)]);
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault();
            onChange(options[Math.max(0, activeIdx - 1)]);
          }
        }}
        className="flex h-6 cursor-ew-resize select-none items-center gap-[3px] px-0.5 focus-visible:outline-none"
      >
        {bars.map((bar) => (
          <span
            key={bar.i}
            aria-hidden="true"
            style={{ height: `${bar.h}px` }}
            className={`w-[2.5px] rounded-full transition-[height,background-color] duration-150 ${
              bar.isExact
                ? 'bg-accent'
                : bar.passed
                  ? 'bg-accent-fg/75'
                  : 'bg-line-strong'
            }`}
          />
        ))}
      </div>
      <span className="font-mono-code tabular-nums min-w-[26px] text-center text-xs font-semibold leading-none text-fg">
        {value}
        {unit}
      </span>
    </div>
  );
}
