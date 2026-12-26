/**
 * Adapted from React Bits — Count Up / Counter
 * Source: https://reactbits.dev/text-animations/count-up
 *         https://reactbits.dev/components/counter
 * Smooth rolling odometer digits with optional comma separators and unit abbreviation.
 * Instantly renders final value when fx level is "off" or reduced-motion is active.
 */
import { useFxLevel } from './useFxLevel';

export function RiseText({ text, className = '' }: { text: string; className?: string }) {
  return (
    <span key={text} className={`dv-rise-in inline-block ${className}`}>
      {text}
    </span>
  );
}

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
  return (
    <span className={`inline-flex items-center tabular-nums leading-none ${className}`}>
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
  );
}
