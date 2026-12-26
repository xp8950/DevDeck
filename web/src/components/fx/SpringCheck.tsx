import { forwardRef, type MouseEvent } from 'react';

interface Props {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  className?: string;
  boxClassName?: string;
  onClick?: (e: MouseEvent<HTMLInputElement>) => void;
  onChange?: () => void;
}

/** 保留原生 checkbox 可访问性与 shiftKey，叠加平滑 SVG 描边勾选动效。 */
const SpringCheck = forwardRef<HTMLInputElement, Props>(function SpringCheck(
  {
    checked,
    indeterminate = false,
    disabled = false,
    ariaLabel,
    className = '',
    boxClassName = '',
    onClick,
    onChange,
  },
  ref,
) {
  const active = checked || indeterminate;
  return (
    <label
      className={`relative inline-flex shrink-0 items-center justify-center ${
        disabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'
      } ${className}`}
    >
      <input
        ref={ref}
        type="checkbox"
        aria-label={ariaLabel}
        checked={checked}
        disabled={disabled}
        onClick={onClick}
        onChange={onChange ?? (() => {})}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        className={`flex h-4 w-4 items-center justify-center rounded-sm border transition-[background-color,border-color,transform,box-shadow] duration-150 peer-focus-visible:ring-2 peer-focus-visible:ring-accent-ring peer-focus-visible:ring-offset-1 ${
          active
            ? 'border-accent bg-accent'
            : 'border-line-strong bg-surface hover:border-fg-3'
        } ${boxClassName}`}
      >
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5 fill-none stroke-white stroke-[2]">
          {indeterminate ? (
            <line x1="2.5" y1="6" x2="9.5" y2="6" strokeLinecap="round" />
          ) : (
            <path
              d="M2.2 6.2L4.8 8.8L9.8 3.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{
                strokeDasharray: 14,
                strokeDashoffset: checked ? 0 : 14,
                transition: 'stroke-dashoffset 180ms var(--ease-out)',
              }}
            />
          )}
        </svg>
      </span>
    </label>
  );
});

export default SpringCheck;
