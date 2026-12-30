/** 按住确认按钮：帧动画驱动液面波纹上升填充与松手阻尼回弹（禁用态立即中止帧循环）。 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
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
  const clipId = useId();
  const [progress, setProgress] = useState(0);
  const [holding, setHolding] = useState(false);

  const rafRef = useRef<number>(0);
  const progressRef = useRef(0);
  const holdingRef = useRef(false);
  const firedRef = useRef(false);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const stopLoop = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  }, []);

  const stepAnimation = useCallback(() => {
    let lastTs = performance.now();
    const tick = (now: number) => {
      if (disabledRef.current) {
        rafRef.current = 0;
        holdingRef.current = false;
        progressRef.current = 0;
        setHolding(false);
        setProgress(0);
        return;
      }

      const dt = Math.min(48, Math.max(0, now - lastTs));
      lastTs = now;

      if (holdingRef.current) {
        const next = Math.min(1, progressRef.current + dt / Math.max(120, duration));
        progressRef.current = next;
        setProgress(next);
        if (next >= 1) {
          holdingRef.current = false;
          firedRef.current = true;
          rafRef.current = 0;
          setHolding(false);
          onCompleteRef.current();
          return;
        }
        rafRef.current = requestAnimationFrame(tick);
      } else {
        // 未满松手时按阻尼快速平滑退回
        const next = Math.max(0, progressRef.current - dt / 220);
        progressRef.current = next;
        setProgress(next);
        if (next <= 0.001) {
          progressRef.current = 0;
          setProgress(0);
          rafRef.current = 0;
          return;
        }
        rafRef.current = requestAnimationFrame(tick);
      }
    };
    stopLoop();
    rafRef.current = requestAnimationFrame(tick);
  }, [duration, stopLoop]);

  const cancelHold = useCallback(() => {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    setHolding(false);
    if (progressRef.current > 0 && !firedRef.current && !disabledRef.current) {
      stepAnimation();
    }
  }, [stepAnimation]);

  const startHold = useCallback(() => {
    if (disabled || firedRef.current || holdingRef.current) return;
    if (!enabled) {
      firedRef.current = true;
      onCompleteRef.current();
      return;
    }
    holdingRef.current = true;
    setHolding(true);
    stepAnimation();
  }, [disabled, enabled, stepAnimation]);

  // 禁用态变为 true 时立即中止动画循环并归零进度
  useEffect(() => {
    if (!disabled) return;
    stopLoop();
    holdingRef.current = false;
    progressRef.current = 0;
    setHolding(false);
    setProgress(0);
  }, [disabled, stopLoop]);

  useEffect(() => {
    firedRef.current = false;
    progressRef.current = 0;
    setProgress(0);
    return () => {
      holdingRef.current = false;
      stopLoop();
    };
  }, [stopLoop]);

  // 液面从底部平滑上升，带微幅波浪起伏
  const fillTopPct = (1 - progress) * 100;
  const waveAmp = holding && progress > 0.02 && progress < 0.98 ? 3.5 : 0;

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
        startHold();
      }}
      onPointerUp={cancelHold}
      onPointerCancel={cancelHold}
      onPointerLeave={cancelHold}
      onKeyDown={(e) => {
        if (e.repeat || e.nativeEvent.isComposing || disabled) return;
        if (e.key === 'Escape') {
          cancelHold();
          return;
        }
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          startHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') cancelHold();
      }}
      onBlur={cancelHold}
      style={
        enabled
          ? {
              transform: holding ? 'scale(0.97)' : 'scale(1)',
              transition: 'transform 140ms var(--ease-spring)',
            }
          : undefined
      }
      className={`dv-btn-danger-solid relative select-none overflow-hidden ${className}`}
    >
      {/* 帧动画驱动液面上升填充层 */}
      {enabled && progress > 0 && (
        <svg
          aria-hidden="true"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 h-full w-full"
        >
          <defs>
            <clipPath id={clipId}>
              <path
                d={`M 0 ${fillTopPct} Q 25 ${fillTopPct - waveAmp} 50 ${fillTopPct} T 100 ${fillTopPct} L 100 100 L 0 100 Z`}
              />
            </clipPath>
          </defs>
          <rect width="100" height="100" fill="rgba(0,0,0,0.28)" clipPath={`url(#${clipId})`} />
        </svg>
      )}
      <span className="relative z-10 inline-flex items-center gap-1.5 whitespace-nowrap">
        {enabled && (
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 -rotate-90" aria-hidden="true">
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
              strokeDashoffset={RING_C * (1 - progress)}
            />
          </svg>
        )}
        <span>{holding ? '按住确认中…' : label}</span>
      </span>
    </button>
  );
}
