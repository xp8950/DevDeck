/** 滚动数字计数器（off/减弱动态模式下直接显示终值）。 */
import { useFxLevel } from './useFxLevel';

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

function formatCountValue(value: number, decimals: number, separator: string, compact: boolean): string {
  if (!Number.isFinite(value)) return '—';
  if (compact) {
    const abs = Math.abs(value);
    if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  }
  const fixed = value.toFixed(decimals);
  if (!separator) return fixed;
  const [intPart, fracPart] = fixed.split('.');
  const withSep = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, separator);
  return fracPart !== undefined ? `${withSep}.${fracPart}` : withSep;
}

export function Counter({
  value,
  decimals = 0,
  suffix = '',
  separator = ',',
  compact = false,
  className = '',
}: {
  value: number;
  decimals?: number;
  suffix?: string;
  separator?: string;
  compact?: boolean;
  className?: string;
}) {
  const { enabled } = useFxLevel();
  const text = formatCountValue(value, decimals, separator, compact);

  if (!enabled) {
    return (
      <span className={`inline-flex items-center tabular-nums leading-none ${className}`}>
        <span>{text}</span>
        {suffix && <span className="ml-[0.06em] inline-flex items-center leading-none">{suffix}</span>}
      </span>
    );
  }

  const chars = text.split('');
  const ariaValue = `${text}${suffix}`;
  return (
    <span
      aria-label={ariaValue}
      className={`inline-flex items-center tabular-nums leading-none ${className}`}
    >
      <span aria-hidden="true" className="inline-flex items-center leading-none">
        {chars.map((ch, idx) => {
          const isDigit = ch >= '0' && ch <= '9';
          if (!isDigit) {
            return (
              <span key={`sep-${chars.length - idx}`} className="inline-block leading-[1.06]">
                {ch}
              </span>
            );
          }
          const digit = Number(ch);
          return (
            <span
              key={`pos-${chars.length - idx}`}
              className="relative inline-block h-[1.06em] overflow-hidden align-middle"
            >
              <span
                style={{ transform: `translate3d(0, ${-digit * 10}%, 0)` }}
                className="flex flex-col transition-transform duration-[600ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
              >
                {DIGITS.map((d) => (
                  <span key={d} className="block h-[1.06em] leading-[1.06em]">
                    {d}
                  </span>
                ))}
              </span>
            </span>
          );
        })}
        {suffix && <span className="ml-[0.06em] inline-flex items-center leading-none">{suffix}</span>}
      </span>
    </span>
  );
}
