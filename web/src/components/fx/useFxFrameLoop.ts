import { useEffect, useRef, type RefObject } from 'react';
import { getSystemPrefersReducedMotion } from '../../fxLevel.ts';
import { getFxOccluded, subscribeFxOccluded } from './fxOcclusion.ts';

export const FX_MAX_DPR = 1.5;

export function getFxDpr(): number {
  if (typeof window === 'undefined') return 1;
  return Math.min(FX_MAX_DPR, Math.max(1, window.devicePixelRatio || 1));
}

export interface FxFrameLoopOptions {
  active: boolean;
  onFrame: (elapsedSec: number, deltaSec: number) => void;
  maxFps?: number;
  /** 是否忽略顶层全屏弹窗或最大化终端的遮挡停帧信号（默认 false） */
  ignoreOcclusion?: boolean;
}

export interface FxFrameControllerOptions {
  el: Pick<HTMLElement, 'getClientRects'> | null;
  onFrame: (elapsedSec: number, deltaSec: number) => void;
  maxFps?: number;
  ignoreOcclusion?: boolean;
}

/**
 * 创建命令式帧循环调度器：支持隐藏容器零抢跑、高刷屏休眠跳帧、步进对齐、全屏遮挡停帧与动态减弱动态响应。
 */
export function createFxFrameController({
  el,
  onFrame,
  maxFps,
  ignoreOcclusion = false,
}: FxFrameControllerOptions): { dispose: () => void } {
  let disposed = false;
  let rafId = 0;
  let timerId: number | null = null;
  let inView = el
    ? typeof el.getClientRects === 'function'
      ? el.getClientRects().length > 0
      : true
    : true;
  let pageVisible = typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true;
  let occluded = !ignoreOcclusion && getFxOccluded();

  const mq =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
  let reducedMotion = mq ? mq.matches : getSystemPrefersReducedMotion();

  let lastTs = 0;
  let startTs = 0;
  let pausedAt = 0;
  let totalPaused = 0;
  let needsImmediateFrame = true;
  const minFrameMs = maxFps && maxFps > 0 ? 1000 / maxFps : 0;

  const canRun = () => !disposed && inView && pageVisible && !occluded && !reducedMotion;

  const stop = () => {
    if (rafId !== 0) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    if (!pausedAt && startTs) {
      pausedAt = performance.now();
    }
    needsImmediateFrame = true;
  };

  const scheduleNext = () => {
    if (!canRun() || rafId !== 0 || timerId !== null) return;
    if (minFrameMs >= 22) {
      const sleepMs = Math.max(0, Math.floor(minFrameMs - 5));
      timerId = window.setTimeout(() => {
        timerId = null;
        if (canRun() && rafId === 0) {
          rafId = window.requestAnimationFrame(tick);
        }
      }, sleepMs);
    } else {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  const tick = (now: number) => {
    rafId = 0;
    if (!canRun()) return;

    let immediate = false;
    if (!startTs) {
      startTs = now;
      lastTs = now;
      immediate = true;
    } else if (pausedAt) {
      totalPaused += Math.max(0, now - pausedAt);
      pausedAt = 0;
      lastTs = now;
      immediate = true;
    } else if (needsImmediateFrame) {
      lastTs = now;
      immediate = true;
    }

    const deltaMs = Math.max(0, now - lastTs);
    if (!immediate && minFrameMs > 0 && deltaMs < minFrameMs) {
      rafId = window.requestAnimationFrame(tick);
      return;
    }

    needsImmediateFrame = false;
    if (immediate || minFrameMs <= 0) {
      lastTs = now;
    } else {
      lastTs = now - (deltaMs % minFrameMs);
    }

    const elapsedSec = Math.max(0, (now - startTs - totalPaused) / 1000);
    const deltaSec = immediate ? 0 : Math.min(0.1, deltaMs / 1000);
    onFrame(elapsedSec, deltaSec);
    scheduleNext();
  };

  const maybeStart = () => {
    if (canRun() && rafId === 0 && timerId === null) {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  let io: IntersectionObserver | null = null;
  if (el && typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        inView = entry ? entry.isIntersecting : true;
        if (inView) maybeStart();
        else stop();
      },
      { threshold: 0.01 },
    );
    io.observe(el as Element);
  }

  const onVisibility = () => {
    pageVisible = document.visibilityState !== 'hidden';
    if (pageVisible) maybeStart();
    else stop();
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  const unsubOccluded = ignoreOcclusion
    ? null
    : subscribeFxOccluded(() => {
        occluded = getFxOccluded();
        if (occluded) stop();
        else maybeStart();
      });

  const onMotionChange = () => {
    reducedMotion = mq ? mq.matches : getSystemPrefersReducedMotion();
    if (reducedMotion) stop();
    else maybeStart();
  };
  mq?.addEventListener('change', onMotionChange);

  maybeStart();

  return {
    dispose() {
      disposed = true;
      stop();
      io?.disconnect();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      unsubOccluded?.();
      mq?.removeEventListener('change', onMotionChange);
    },
  };
}

/** 统一动画帧循环：离屏/隐藏/遮挡自动停帧，尊重动态减弱动态并在高刷屏下按帧率休眠节流。 */
export function useFxFrameLoop(
  targetRef: RefObject<HTMLElement | null>,
  { active, onFrame, maxFps, ignoreOcclusion = false }: FxFrameLoopOptions,
): void {
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const ctrl = createFxFrameController({
      el: targetRef.current,
      onFrame: (elapsedSec, deltaSec) => onFrameRef.current(elapsedSec, deltaSec),
      maxFps,
      ignoreOcclusion,
    });
    return () => ctrl.dispose();
  }, [targetRef, active, maxFps, ignoreOcclusion]);
}
