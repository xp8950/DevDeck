import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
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
 * 统一设计令牌无障碍自定义下拉框，支持 Portal 视口定位与边缘自动翻转。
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
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const prevOpenRef = useRef(false);

  const close = useCallback(() => setOpen(false), []);
  useEscapeKey(open, close);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setOpen(false);
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const estimatedMenuHeight = Math.min(240, Math.max(40, options.length * 30 + 10));
    const measuredHeight = menuRef.current?.offsetHeight || estimatedMenuHeight;
    const spaceBelow = vh - rect.bottom;
    const spaceAbove = rect.top;
    const flipUp = spaceBelow < measuredHeight + 12 && spaceAbove > spaceBelow;

    const nextStyle: CSSProperties = {
      minWidth: `${Math.round(rect.width)}px`,
      maxWidth: `${Math.max(160, vw - 16)}px`,
      maxHeight: `${Math.min(240, Math.max(88, Math.floor((flipUp ? spaceAbove : spaceBelow) - 12)))}px`,
    };

    if (flipUp) {
      nextStyle.bottom = `${Math.round(vh - rect.top + 4)}px`;
    } else {
      nextStyle.top = `${Math.round(rect.bottom + 4)}px`;
    }

    const menuWidth = Math.max(rect.width, menuRef.current?.offsetWidth ?? 0);
    if (align === 'right') {
      const rightEdge = Math.max(8, Math.min(vw - 8, vw - rect.right));
      nextStyle.right = `${Math.round(rightEdge)}px`;
    } else {
      const maxLeft = Math.max(8, vw - menuWidth - 8);
      nextStyle.left = `${Math.round(Math.max(8, Math.min(rect.left, maxLeft)))}px`;
    }

    setMenuStyle(nextStyle);
  }, [align, options.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onScroll = (e: Event) => {
      if (e.target === menuRef.current) return;
      updatePosition();
    };
    const onResize = () => updatePosition();
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, updatePosition]);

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
  const hCls = size === 'md' ? 'h-9 px-3 text-sm' : size === 'xs' ? 'h-7 px-2.5 text-xs' : 'h-8 px-2.5 text-sm';
  const radiusCls = size === 'xs' ? 'rounded-sm' : 'rounded-md';
  const widthCls = fullWidth ? 'w-full' : size === 'xs' ? 'w-auto' : 'w-auto min-w-[76px]';
  const dark = tone === 'dark';

  const triggerCls = dark
    ? `flex ${fullWidth ? 'w-full' : 'w-auto min-w-[72px]'} items-center justify-between gap-1.5 ${radiusCls} border ${
        open
          ? 'border-accent bg-term-surface-2 text-term-fg ring-[3px] ring-accent-ring'
          : 'border-term-line bg-term-surface text-term-fg hover:border-fg-3 hover:bg-term-surface-2'
      } ${hCls} text-left font-medium whitespace-nowrap transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring ${mono ? 'font-mono-code' : ''}`
    : `flex ${widthCls} items-center justify-between gap-1.5 ${radiusCls} border shadow-xs ${
        open
          ? 'border-accent bg-surface text-fg ring-[3px] ring-accent-ring'
          : 'border-line-strong bg-surface text-fg hover:bg-surface-2'
      } ${hCls} text-left font-medium whitespace-nowrap transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring ${mono ? 'font-mono-code' : ''}`;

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
        ref={triggerRef}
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
        className={`${triggerCls} disabled:cursor-not-allowed disabled:opacity-50`}
      >
        <span className="truncate leading-[1.15]">{current?.label ?? value}</span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${
            dark
              ? open
                ? 'rotate-180 text-accent-fg'
                : 'text-term-muted'
              : open
                ? 'rotate-180 text-fg'
                : 'text-fg-3'
          }`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            style={menuStyle}
            onMouseDown={(e) => e.stopPropagation()}
            className={`dv-rise-in fixed z-[80] overflow-y-auto rounded-lg border p-1 shadow-lg ${
              dark
                ? 'border-term-line bg-term-surface/95 text-term-fg backdrop-blur-xl'
                : 'dv-glass-surface border-line text-fg'
            }`}
          >
            <div className="relative">
              {/* Glide Select: 丝滑滑移的高亮背景指示条 */}
              {optionRefs.current[activeIdx] && (
                <span
                  aria-hidden="true"
                  style={{
                    transform: `translate3d(0, ${activeIdx * 30}px, 0)`,
                  }}
                  className={`pointer-events-none absolute inset-x-0 top-0 h-[30px] rounded-sm transition-transform duration-150 ease-[var(--ease-out)] motion-reduce:transition-none ${
                    dark ? 'bg-term-surface-2' : 'bg-surface-2 ring-1 ring-inset ring-line/60'
                  }`}
                />
              )}
              {options.map((opt, idx) => {
                const selected = opt.value === value;
                const optCls = dark
                  ? selected
                    ? 'font-medium text-term-fg'
                    : 'text-term-fg/85 hover:text-term-fg'
                  : selected
                    ? 'font-medium text-fg'
                    : 'text-fg-2 hover:text-fg';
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
                    className={`relative z-10 flex h-[30px] w-full items-center justify-between gap-3 whitespace-nowrap rounded-sm px-2.5 text-left text-xs transition-colors ${optCls} ${mono ? 'font-mono-code' : ''}`}
                  >
                    <span className="truncate">{opt.label}</span>
                    {selected && <Check className="h-3.5 w-3.5 shrink-0 text-accent-fg" />}
                  </button>
                );
              })}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
