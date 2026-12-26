import { forwardRef, type ReactNode } from 'react';
import { Search, X } from 'lucide-react';

interface Props {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  className?: string;
  inputClassName?: string;
  compact?: boolean;
  rightSlot?: ReactNode;
}

const SearchInput = forwardRef<HTMLInputElement, Props>(function SearchInput(
  {
    value,
    onChange,
    placeholder,
    ariaLabel,
    className = '',
    inputClassName = '',
    compact = false,
    rightSlot,
  },
  ref,
) {
  const showClear = value.length > 0;
  const hasSlot = Boolean(rightSlot);
  const prCls =
    showClear && hasSlot
      ? 'pr-14'
      : showClear || hasSlot
        ? 'pr-8'
        : compact
          ? 'pr-2.5'
          : 'pr-3';

  return (
    <div className={`relative ${className}`}>
      <Search
        aria-hidden="true"
        className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-fg-3 ${
          compact ? 'left-2.5 h-3.5 w-3.5' : 'left-2.5 h-3.5 w-3.5'
        }`}
      />
      <input
        ref={ref}
        type="text"
        aria-label={ariaLabel ?? placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`dv-input w-full ${
          compact ? `h-7 pl-8 ${prCls} text-xs` : `pl-8 ${prCls}`
        } ${inputClassName}`}
      />
      {(showClear || hasSlot) && (
        <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-1">
          {showClear && (
            <button
              type="button"
              aria-label="清空搜索"
              title="清空"
              onClick={() => onChange('')}
              className="inline-flex h-5 w-5 items-center justify-center rounded-sm text-fg-3 transition hover:bg-surface-2 hover:text-fg"
            >
              <X className="h-3 w-3" />
            </button>
          )}
          {rightSlot}
        </div>
      )}
    </div>
  );
});

export default SearchInput;
