import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';

export interface SelectOption {
  value: string;
  label: string;
}

interface Props {
  id?: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  title?: string;
  size?: 'xs' | 'sm' | 'md';
  tone?: 'light' | 'dark';
  mono?: boolean;
  fullWidth?: boolean;
  align?: 'left' | 'right';
  disabled?: boolean;
  className?: string;
}

/**
 * 蓝图仪器风格自定义无障碍下拉框，替代原生 <select> 以消除 Windows Chromium 基线偏移。
 */
export default function Select({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  title,
  size = 'sm',
  tone = 'light',
  mono = false,
  fullWidth = false,
  align = 'left',
  disabled = false,
  className = '',
}: Props) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const prevOpenRef = useRef(false);

  const close = useCallback(() => setOpen(false), []);
  useEscapeKey(open, close);
  useClickOutside(rootRef, open, close);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      const idx = options.findIndex((o) => o.value === value);
      setActiveIdx(idx >= 0 ? idx : 0);
    }
    prevOpenRef.current = open;
  }, [open, options, value]);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[activeIdx]?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIdx]);

  const current = options.find((o) => o.value === value);
  const hCls = size === 'md' ? 'h-9 px-3' : size === 'xs' ? 'h-7 px-2.5' : 'h-8 px-2.5';
  const widthCls = fullWidth ? 'w-full' : size === 'xs' ? 'w-auto' : 'w-auto min-w-[76px]';
  const dark = tone === 'dark';

  const triggerCls = dark
    ? `flex ${fullWidth ? 'w-full' : 'w-auto min-w-[72px]'} items-center justify-between gap-1.5 rounded-[6px] border ${
        open
          ? 'border-[#3B82F6] bg-[#252B37] text-slate-100 ring-2 ring-[#3B82F6]/25'
          : 'border-[#323A49] bg-[#252B37] text-slate-200 hover:border-[#4B5870] hover:text-white'
      } ${hCls} text-left text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3B82F6]/50 ${mono ? 'font-mono-code' : ''}`
    : `flex ${widthCls} items-center justify-between gap-1.5 rounded-[6px] border ${
        open
          ? 'border-[#2563EB] bg-[#EFF6FF] text-[#2563EB] shadow-[0_0_0_2px_rgba(37,99,235,0.14)]'
          : 'border-[#D4E2F4] bg-white text-slate-700 hover:border-[#2563EB] hover:bg-[#EFF6FF] hover:text-[#2563EB]'
      } ${hCls} text-left text-xs font-medium whitespace-nowrap transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/45 ${mono ? 'font-mono-code' : ''}`;

  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % Math.max(1, options.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + options.length) % Math.max(1, options.length));
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const opt = options[activeIdx];
      if (opt) onChange(opt.value);
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className={`relative ${fullWidth ? 'w-full' : 'inline-flex shrink-0'} ${className}`}>
      <button
        id={id}
        type="button"
        role="combobox"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && options[activeIdx] ? `${listboxId}-opt-${activeIdx}` : undefined}
        aria-label={ariaLabel}
        title={title}
        onClick={() => {
          if (!disabled) setOpen((v) => !v);
        }}
        onKeyDown={onKeyDown}
        className={`${triggerCls} disabled:cursor-not-allowed disabled:opacity-55`}
      >
        <span className="truncate">{current?.label ?? value}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 transition-transform ${
            dark
              ? open
                ? 'rotate-180 text-[#60A5FA]'
                : 'text-slate-400'
              : open
                ? 'rotate-180 text-[#2563EB]'
                : 'text-slate-400'
          }`}
        />
      </button>

      {open && (
        <div
          id={listboxId}
          role="listbox"
          className={`dv-rise-in absolute ${align === 'right' ? 'right-0' : 'left-0'} z-[65] mt-1 max-h-60 min-w-full overflow-y-auto rounded-[8px] border p-1 shadow-xl ${
            dark
              ? 'border-[#323A49] bg-[#1E232E] shadow-black/40'
              : 'border-[#D4E2F4] bg-white shadow-blue-500/10'
          }`}
        >
          {options.map((opt, idx) => {
            const selected = opt.value === value;
            const focused = idx === activeIdx;
            const optCls = dark
              ? selected
                ? 'bg-[#2563EB]/25 font-semibold text-[#93C5FD]'
                : focused
                  ? 'bg-white/10 text-white'
                  : 'text-slate-300 hover:bg-white/10'
              : selected
                ? 'bg-blue-50 font-semibold text-[#2563EB]'
                : focused
                  ? 'bg-[#F7FAFE] text-slate-900'
                  : 'text-slate-700 hover:bg-[#F7FAFE]';
            return (
              <button
                key={opt.value}
                id={`${listboxId}-opt-${idx}`}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={selected}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
                className={`flex w-full items-center justify-between gap-3 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-left text-xs transition ${optCls} ${mono ? 'font-mono-code' : ''}`}
              >
                <span className="truncate">{opt.label}</span>
                {selected && <Check className={`h-3.5 w-3.5 shrink-0 ${dark ? 'text-[#60A5FA]' : 'text-[#2563EB]'}`} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
