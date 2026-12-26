/**
 * Adapted from React Bits — Fuse Button (Micro)
 * Source: https://reactbits.dev/micro/fuse-button
 * Click once to start a burning fuse countdown; click again to cancel before executing.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useFxLevel } from './useFxLevel';

interface Props {
  children: ReactNode;
  durationMs?: number;
  disabled?: boolean;
  title?: string;
  className?: string;
  onComplete: () => void;
}

export default function FuseButton({
  children,
  durationMs = 1200,
  disabled = false,
  title,
  className = '',
  onComplete,
}: Props) {
  const { enabled } = useFxLevel();
  const [armed, setArmed] = useState(false);
  const timerRef = useRef<number>(0);

  const cancel = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
    setArmed(false);
  };

  useEffect(() => cancel, []);

  useEffect(() => {
    if (disabled && armed) cancel();
  }, [disabled, armed]);

  const handleClick = () => {
    if (disabled) return;
    if (!enabled) {
      onComplete();
      return;
    }
    if (armed) {
      cancel();
      return;
    }
    setArmed(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = 0;
      setArmed(false);
      onComplete();
    }, durationMs);
  };

  return (
    <button
      type="button"
      disabled={disabled}
      title={armed ? '再次点击取消执行' : title}
      onClick={handleClick}
      className={`relative overflow-hidden ${armed ? 'border-warning/50 bg-warning-soft text-warning-fg' : ''} ${className}`}
    >
      {armed && (
        <span
          aria-hidden="true"
          style={{
            animation: `dv-fuse ${durationMs}ms linear forwards`,
          }}
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] origin-left bg-warning"
        />
      )}
      <span className="relative z-10 inline-flex items-center gap-1.5">
        {armed ? '取消' : children}
      </span>
    </button>
  );
}
