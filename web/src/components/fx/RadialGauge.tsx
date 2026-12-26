/**
 * Adapted from React Bits — Radial Gauge (Micro)
 * Hairline SVG radial ring gauge with monochrome neutral default and subtle bloom on active state.
 */
import type { ReactNode } from 'react';
import { useId } from 'react';
import { useFxLevel } from './useFxLevel';

export type GaugeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

const TONE_VAR: Record<GaugeTone, string> = {
  neutral: 'var(--fg)',
  accent: 'var(--accent)',
  success: 'var(--success)',
  warning: 'var(--warning)',
  danger: 'var(--danger)',
  info: 'var(--info)',
};

export default function RadialGauge({
  percent,
  size = 64,
  strokeWidth = 5,
  tone = 'neutral',
  children,
  className = '',
}: {
  percent: number;
  size?: number;
  strokeWidth?: number;
  tone?: GaugeTone;
  children?: ReactNode;
  className?: string;
}) {
  const { enabled } = useFxLevel();
  const glowId = useId();
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const r = (size - strokeWidth * 2) / 2;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - clamped / 100);
  const stroke = TONE_VAR[tone];
  const isNeutral = tone === 'neutral';

  return (
    <div
      style={{ width: size, height: size }}
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="-rotate-90 overflow-visible"
        aria-hidden="true"
      >
        <defs>
          <filter id={glowId} x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="2.0" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--fg)"
          strokeOpacity={0.1}
          strokeWidth={strokeWidth}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={stroke}
          strokeOpacity={isNeutral ? 0.88 : 1}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={offset}
          filter={enabled && clamped > 0 ? `url(#${glowId})` : undefined}
          style={{
            transition: enabled
              ? 'stroke-dashoffset 600ms var(--ease-out), stroke 240ms var(--ease-out)'
              : 'none',
          }}
        />
      </svg>
      {children && (
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          {children}
        </div>
      )}
    </div>
  );
}
