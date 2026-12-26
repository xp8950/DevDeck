/**
 * Adapted from React Bits — Hold Button (Micro)
 * Source: https://reactbits.dev/micro/hold-button
 * Press-and-hold confirmation with progress ring and fill bar.
 */
import { useEffect, useRef, useState } from 'react';
import { useFxLevel } from './useFxLevel';

interface Props {
  label: string;
  duration?: number;
  className?: string;
  disabled?: boolean;
  onComplete: () => void;
}

const RING_R = 6;
const RING_C = 2 * Math.PI * RING_R;

export default function HoldButton({
  label,
  duration = 800,
  className = '',
  disabled = false,
  onComplete,
}: Props) {
  const { enabled } = useFxLevel();
  const [holding, setHolding] = useState(false);
  const timerRef = useRef<number>(0);
  const firedRef = useRef(false);

  const cancel = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
    setHolding(false);
  };

  useEffect(() => {
    firedRef.current = false;
    return cancel;
  }, []);

  const start = () => {
    if (disabled || firedRef.current || timerRef.current) return;
    if (!enabled) {
      onComplete();
      return;
    }
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = 0;
      firedRef.current = true;
      setHolding(false);
      onComplete();
    }, duration);
  };

  return (
    <button
      type="button"
      disabled={disabled}
      title={enabled ? `按住 ${(duration / 1000).toFixed(1)} 秒确认` : label}
      onPointerDown={(e) => {
        if (e.button !== 0 || disabled) return;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // 忽略合成事件异常
        }
        start();
      }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onPointerLeave={cancel}
      onKeyDown={(e) => {
        if (e.repeat || e.nativeEvent.isComposing || disabled) return;
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          start();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') cancel();
      }}
      onBlur={cancel}
      className={`dv-btn-danger-solid relative select-none overflow-hidden ${className}`}
    >
      <span
        aria-hidden="true"
        style={{
          transform: holding ? 'scaleX(1)' : 'scaleX(0)',
          transition: holding
            ? `transform ${duration}ms linear`
            : 'transform 160ms var(--ease-out)',
        }}
        className="pointer-events-none absolute inset-0 origin-left bg-black/25"
      />
      <span className="relative z-10 inline-flex items-center gap-1.5 whitespace-nowrap">
        {enabled && (
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 -rotate-90 shrink-0" aria-hidden="true">
            <circle
              cx="8"
              cy="8"
              r={RING_R}
              fill="none"
              stroke="rgba(255,255,255,0.3)"
              strokeWidth="2"
            />
            <circle
              cx="8"
              cy="8"
              r={RING_R}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={RING_C}
              style={{
                strokeDashoffset: holding ? 0 : RING_C,
                transition: holding
                  ? `stroke-dashoffset ${duration}ms linear`
                  : 'stroke-dashoffset 160ms var(--ease-out)',
              }}
            />
          </svg>
        )}
        <span>{holding ? '继续按住…' : enabled ? `按住 · ${label}` : label}</span>
      </span>
    </button>
  );
}
