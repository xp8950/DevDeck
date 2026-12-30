/** 三态 3×3 格阵加载指示器（运行 / 完成 / 异常，后台隐藏时停表并在恢复可见时同步真实秒表）。 */
import { useEffect, useState } from 'react';
import { useFxLevel } from './useFxLevel';

export type LatticeStatus = 'working' | 'done' | 'error';

interface Props {
  status?: LatticeStatus;
  pattern?: 'wave' | 'spiral';
  label?: string;
  showTimer?: boolean;
  className?: string;
}

const WAVE_DELAYS = [0, 75, 150, 75, 150, 225, 150, 225, 300];
const SPIRAL_DELAYS = [0, 60, 120, 420, 480, 180, 360, 300, 240];
const DONE_MASK = [false, false, false, false, false, true, true, true, false];
const ERROR_MASK = [true, false, true, false, true, false, true, false, true];

export default function LatticeLoader({
  status = 'working',
  pattern = 'wave',
  label,
  showTimer = false,
  className = '',
}: Props) {
  const { enabled } = useFxLevel();
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (!showTimer || status !== 'working') return;

    const startedAt = Date.now();
    setElapsedMs(0);
    let timerId: number | null = null;

    const stopTimer = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const startTimer = () => {
      if (document.hidden || timerId !== null) return;
      setElapsedMs(Date.now() - startedAt);
      timerId = window.setInterval(() => {
        if (document.hidden) {
          stopTimer();
          return;
        }
        setElapsedMs(Date.now() - startedAt);
      }, 100);
    };

    const onVisibility = () => {
      if (document.hidden) stopTimer();
      else startTimer();
    };

    startTimer();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [showTimer, status]);

  const delays = pattern === 'spiral' ? SPIRAL_DELAYS : WAVE_DELAYS;
  const dotTone =
    status === 'done'
      ? 'bg-success'
      : status === 'error'
        ? 'bg-danger'
        : 'bg-accent';

  const grid = (
    <span
      aria-hidden="true"
      className={`inline-grid h-4 w-4 shrink-0 grid-cols-3 gap-0.5 ${label || showTimer ? '' : className}`}
    >
      {delays.map((delay, idx) => {
        if (status === 'working') {
          return (
            <span
              key={idx}
              style={enabled ? { animationDelay: `${delay}ms` } : undefined}
              className={`rounded-full ${dotTone} ${enabled ? 'dv-lattice-dot' : 'opacity-65'}`}
            />
          );
        }
        const lit = status === 'done' ? DONE_MASK[idx] : ERROR_MASK[idx];
        return (
          <span
            key={idx}
            className={`rounded-full transition-opacity duration-200 ${dotTone} ${
              lit ? 'opacity-100' : 'opacity-20'
            }`}
          />
        );
      })}
    </span>
  );

  if (!label && !showTimer) return grid;

  const timerText = `${(elapsedMs / 1000).toFixed(1)}s`;
  return (
    <span className={`inline-flex items-center gap-2 ${className}`}>
      {grid}
      {label && <span className="text-xs font-medium text-fg-2">{label}</span>}
      {showTimer && (
        <span className="font-mono-code tabular-nums text-xs text-fg-3">{timerText}</span>
      )}
    </span>
  );
}
