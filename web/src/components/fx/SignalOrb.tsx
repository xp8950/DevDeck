/**
 * Adapted from React Bits — Signal Orb (Micro)
 * Source: https://reactbits.dev/micro/signal-orb
 * Live pulsing dot with concentric expanding ripple ring.
 */
import { useFxLevel } from './useFxLevel';

export type SignalTone = 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'neutral';

const CORE_CLASS: Record<SignalTone, string> = {
  accent: 'bg-accent',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  info: 'bg-info',
  neutral: 'bg-fg-3',
};

const RING_CLASS: Record<SignalTone, string> = {
  accent: 'bg-accent',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  info: 'bg-info',
  neutral: 'bg-fg-3',
};

export default function SignalOrb({
  tone = 'success',
  active = true,
  size = 'sm',
  className = '',
}: {
  tone?: SignalTone;
  active?: boolean;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}) {
  const { enabled } = useFxLevel();
  const dim = size === 'md' ? 'h-2.5 w-2.5' : size === 'xs' ? 'h-1.5 w-1.5' : 'h-2 w-2';
  return (
    <span
      aria-hidden="true"
      className={`relative inline-flex shrink-0 items-center justify-center ${dim} ${className}`}
    >
      {active && enabled && tone !== 'neutral' && (
        <span
          className={`dv-signal-ring absolute inset-0 rounded-full ${RING_CLASS[tone]}`}
        />
      )}
      <span className={`relative h-full w-full rounded-full ${CORE_CLASS[tone]}`} />
    </span>
  );
}
