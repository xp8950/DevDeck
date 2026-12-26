import { useEffect, useRef, type RefObject } from 'react';
import { getSystemPrefersReducedMotion } from '../../fxLevel';

export const FX_MAX_DPR = 1.5;

export function getFxDpr(): number {
  if (typeof window === 'undefined') return 1;
  return Math.min(FX_MAX_DPR, Math.max(1, window.devicePixelRatio || 1));
}

export interface FxFrameLoopOptions {
  active: boolean;
  onFrame: (elapsedSec: number, deltaSec: number) => void;
  maxFps?: number;
}

/**
 * 统一封装 requestAnimationFrame 循环：
 * - IntersectionObserver 离屏暂停
 * - document.visibilityState 隐藏暂停
 * - prefers-reduced-motion 直接不启动
 * - 支持 maxFps 节流以控制长驻运维工作台 CPU/GPU 占用
 */
export function useFxFrameLoop(
  targetRef: RefObject<HTMLElement | null>,
  { active, onFrame, maxFps }: FxFrameLoopOptions,
): void {
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    if (getSystemPrefersReducedMotion()) return;

    const el = targetRef.current;
    let rafId = 0;
    let inView = true;
    let pageVisible = document.visibilityState !== 'hidden';
    let lastTs = 0;
    let startTs = 0;
    let pausedAt = 0;
    let totalPaused = 0;
    const minFrameMs = maxFps && maxFps > 0 ? 1000 / maxFps : 0;

    const stop = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (!pausedAt && startTs) {
        pausedAt = performance.now();
      }
    };

    const tick = (now: number) => {
      rafId = 0;
      if (!inView || !pageVisible || getSystemPrefersReducedMotion()) return;
      if (!startTs) {
        startTs = now;
        lastTs = now;
      } else if (pausedAt) {
        totalPaused += now - pausedAt;
        pausedAt = 0;
        lastTs = now;
      }
      const deltaMs = now - lastTs;
      if (minFrameMs > 0 && deltaMs < minFrameMs) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      lastTs = now;
      const elapsedSec = (now - startTs - totalPaused) / 1000;
      const deltaSec = Math.min(0.1, Math.max(0, deltaMs / 1000));
      onFrameRef.current(elapsedSec, deltaSec);
      rafId = window.requestAnimationFrame(tick);
    };

    const maybeStart = () => {
      if (inView && pageVisible && !getSystemPrefersReducedMotion() && !rafId) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    let io: IntersectionObserver | null = null;
    if (el && typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          inView = entry ? entry.isIntersecting : true;
          if (inView) maybeStart();
          else stop();
        },
        { threshold: 0.01 },
      );
      io.observe(el);
    }

    const onVisibility = () => {
      pageVisible = document.visibilityState !== 'hidden';
      if (pageVisible) maybeStart();
      else stop();
    };
    document.addEventListener('visibilitychange', onVisibility);

    maybeStart();

    return () => {
      stop();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [targetRef, active, maxFps]);
}
