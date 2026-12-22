import { useEffect, useLayoutEffect, useRef, useState } from 'react';

interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  activeClass?: string;
}

interface Props<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  fullWidth?: boolean;
  className?: string;
}

/**
 * 借鉴 React Bits PillNav 的平滑滑块分段控件：
 * 使用单枚 GPU transform (translate3d) 指示滑块在选项间流畅滑动，无布局抖动。
 */
export default function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  fullWidth = false,
  className = '',
}: Props<T>) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const activeIdx = Math.max(0, options.findIndex((o) => o.value === value));
  const activeOption = options[activeIdx];
  const activeBgClass = activeOption?.activeClass ?? 'bg-[#2563EB] text-white';

  const measure = () => {
    const btn = btnRefs.current[activeIdx];
    if (!btn) return;
    setThumb({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true });
  };

  useLayoutEffect(() => {
    measure();
  }, [activeIdx, options.length]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeIdx, options.length]);

  return (
    <div
      ref={wrapRef}
      role="group"
      aria-label={ariaLabel}
      className={`relative inline-flex h-8 shrink-0 items-stretch overflow-hidden rounded-[6px] border border-[#DCE5F2] bg-white p-0.5 text-xs font-semibold ${
        fullWidth ? 'w-full' : ''
      } ${className}`}
    >
      {thumb.ready && (
        <span
          aria-hidden="true"
          style={{
            width: `${thumb.width}px`,
            transform: `translate3d(${thumb.left - 2}px, 0, 0)`,
          }}
          className={`pointer-events-none absolute bottom-0.5 left-0.5 top-0.5 rounded-[4px] transition-[transform,width,background-color] duration-[220ms] ease-[cubic-bezier(0.34,1.28,0.64,1)] motion-reduce:transition-none ${activeBgClass}`}
        />
      )}
      {options.map((opt, idx) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el;
            }}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={`relative z-10 whitespace-nowrap rounded-[4px] px-2.5 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#2563EB]/50 ${
              fullWidth ? 'flex-1' : ''
            } ${active ? 'text-white' : 'text-slate-600 hover:text-slate-900'}`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
