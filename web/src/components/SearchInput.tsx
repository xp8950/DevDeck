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
  const showClear = !rightSlot && value.length > 0;
  return (
    <div className={`relative ${className}`}>
      <Search
        aria-hidden="true"
        className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-slate-400 ${
          compact ? 'left-2.5 h-3 w-3' : 'left-2.5 h-3.5 w-3.5'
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
          compact
            ? `pl-7 ${showClear ? 'pr-7' : 'pr-2.5'} text-xs`
            : `pl-8 ${showClear ? 'pr-7' : 'pr-3'}`
        } ${inputClassName}`}
      />
      {rightSlot}
      {showClear && (
        <button
          type="button"
          aria-label="清空搜索"
          title="清空"
          onClick={() => onChange('')}
          className="absolute right-1.5 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );
});

export default SearchInput;
