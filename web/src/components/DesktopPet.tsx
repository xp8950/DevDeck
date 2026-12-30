import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { AlertTriangle, EyeOff, Footprints, RotateCcw, ShieldCheck, SlidersHorizontal, Sparkles } from 'lucide-react';
import {
  PET_ALL_FRAMES,
  PET_ROSTER,
  PET_SIZE_PX,
  PET_STATE_LABELS,
  PET_WALK_FRAMES,
  clampPetPosition,
  computeDodgeRight,
  computePatrolBounds,
  getPetAvatarUrl,
  getPetMeta,
  getPetSpriteUrl,
  type PetFrame,
  type PetId,
  type PetPrefs,
  type PetSize,
  type PetState,
} from '../petConfig';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useTrayHibernation } from '../hooks/useTrayHibernation';
import { useFxOccluded } from './fx/fxOcclusion';
import { useFxLevel } from './fx/useFxLevel';

interface Particle {
  id: number;
  glyph: string;
  color: string;
  leftPct: number;
}

interface DustPuff {
  id: number;
  rightPx: number;
  bottomPx: number;
}

interface Props {
  prefs: PetPrefs;
  activeAIPetId: PetId;
  abnormalCount: number;
  toastSignal?: { id: number; ok: boolean } | null;
  onChangePrefs: (next: PetPrefs) => void;
  onJumpAbnormal: () => void;
  onHide: () => void;
}

const DEFAULT_DOCK = { right: 18, bottom: 54 };
const IDLE_SLEEP_MS = 3 * 60 * 1000;
const TEMP_STATE_MS = 5000;
const TYPING_ACTIVE_MS = 4500;
const TRAY_HIBERNATION_MS = 15_000;

/** 悬浮智能桌宠：10 帧多动作（真眨眼、4 帧骨骼交替迈步、拎起晃脚）、按需弹簧物理、托盘休眠显存回收与防打扰避让。 */
export default function DesktopPet({
  prefs,
  activeAIPetId,
  abnormalCount,
  toastSignal,
  onChangePrefs,
  onJumpAbnormal,
  onHide,
}: Props) {
  const { enabled: fxEnabled, reducedMotion } = useFxLevel();
  const hibernated = useTrayHibernation(TRAY_HIBERNATION_MS);
  const occluded = useFxOccluded();
  const animate = fxEnabled && !reducedMotion;
  const canAnimateNow = animate && !hibernated && !occluded;

  const petId: PetId = prefs.selection === 'auto' ? activeAIPetId : prefs.selection;
  const meta = useMemo(() => getPetMeta(petId), [petId]);
  const sizePx = PET_SIZE_PX[prefs.size];

  const [petState, setPetState] = useState<PetState>('idle');
  const [activeFrame, setActiveFrame] = useState<PetFrame>('idle');
  const [lockedState, setLockedState] = useState<PetState | null>(null);
  const [bubble, setBubble] = useState<string>('');
  const [bubbleOpen, setBubbleOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [particles, setParticles] = useState<Particle[]>([]);
  const [dusts, setDusts] = useState<DustPuff[]>([]);
  const [viewport, setViewport] = useState<{ w: number; h: number }>(() => ({
    w: typeof window === 'undefined' ? 1280 : window.innerWidth,
    h: typeof window === 'undefined' ? 800 : window.innerHeight,
  }));
  const [dragging, setDragging] = useState(false);
  const [yielding, setYielding] = useState(false);

  // 高频物理位置直接驱动原生节点，避免每帧触发组件重渲染
  const rootRef = useRef<HTMLDivElement>(null);
  const rigRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<HTMLSpanElement>(null);

  const initialPos = clampPetPosition(
    (prefs.pos ?? DEFAULT_DOCK).right,
    (prefs.pos ?? DEFAULT_DOCK).bottom,
    sizePx,
    viewport.w,
    viewport.h,
  );
  const posRef = useRef<{ right: number; bottom: number }>(initialPos);
  // 1 代表向右走（原图朝右），-1 代表向左走（水平镜像）
  const facingRef = useRef<1 | -1>(1);
  const targetRightRef = useRef<number | null>(null);
  const targetBottomRef = useRef<number | null>(null);
  const isYieldTrotRef = useRef(false);

  // 弹簧物理：缩放回弹与旋转倾角
  const springRef = useRef({ sx: 1, sy: 1, vsx: 0, vsy: 0, rot: 0, vrot: 0 });
  const dragVelXRef = useRef(0);
  const lastPointerXRef = useRef(0);

  // 状态与定时器引用
  const stateRef = useRef<PetState>('idle');
  const frameRef = useRef<PetFrame>('idle');
  const lockedStateRef = useRef<PetState | null>(null);
  const draggingRef = useRef(false);
  const menuOpenRef = useRef(false);
  const prefsRef = useRef(prefs);
  const metaRef = useRef(meta);
  const sizePxRef = useRef(sizePx);
  const viewportRef = useRef(viewport);
  const animateRef = useRef(animate);
  const canAnimateNowRef = useRef(canAnimateNow);
  const wakeMotionLoopRef = useRef<() => void>(() => {});

  const bubbleTimerRef = useRef<number | null>(null);
  const revertTimerRef = useRef<number | null>(null);
  const yieldResetTimerRef = useRef<number | null>(null);
  const particleTimersRef = useRef<Set<number>>(new Set());
  const seqRef = useRef(0);
  const lastToastIdRef = useRef<number | null>(toastSignal?.id ?? null);

  // 自主行为与防打扰遥测
  const walkAccumPxRef = useRef(0);
  const walkStepIdxRef = useRef(0);
  const preloadCacheRef = useRef<HTMLImageElement[]>([]);
  const lastDustAtRef = useRef(0);
  const lastTypingAtRef = useRef(0);
  const lastActivityAtRef = useRef(performance.now());
  const lastMouseRef = useRef({ x: -999, y: -999, t: 0, speed: 0 });
  const lastYieldBubbleAtRef = useRef(0);

  const dragMetaRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startRight: number;
    startBottom: number;
    moved: boolean;
  } | null>(null);

  // 同步最新引用
  stateRef.current = petState;
  lockedStateRef.current = lockedState;
  draggingRef.current = dragging;
  menuOpenRef.current = menuOpen;
  prefsRef.current = prefs;
  metaRef.current = meta;
  sizePxRef.current = sizePx;
  viewportRef.current = viewport;
  animateRef.current = animate;
  canAnimateNowRef.current = canAnimateNow;

  const closeMenu = useCallback(() => setMenuOpen(false), []);
  useEscapeKey(menuOpen, closeMenu);
  useClickOutside(rootRef, menuOpen, closeMenu);

  const setFrameSafe = useCallback((next: PetFrame) => {
    if (frameRef.current !== next) {
      frameRef.current = next;
      setActiveFrame(next);
    }
  }, []);

  const impulseSquash = useCallback((dvx: number, dvy: number) => {
    springRef.current.vsx += dvx;
    springRef.current.vsy += dvy;
    wakeMotionLoopRef.current();
  }, []);

  const syncDomPosition = useCallback((right: number, bottom: number) => {
    if (!rootRef.current) return;
    rootRef.current.style.right = `${right.toFixed(1)}px`;
    rootRef.current.style.bottom = `${bottom.toFixed(1)}px`;
  }, []);

  const cancelWalkToIdle = useCallback(
    (clearLock = false) => {
      targetRightRef.current = null;
      targetBottomRef.current = null;
      isYieldTrotRef.current = false;
      setYielding(false);
      if (clearLock || lockedStateRef.current === 'walk') {
        setLockedState(null);
        lockedStateRef.current = null;
      }
      if (stateRef.current === 'walk') {
        setPetState('idle');
        stateRef.current = 'idle';
        setFrameSafe('idle');
      }
    },
    [setFrameSafe],
  );

  // 窗口尺寸变化时夹紧停靠边界与在途巡逻目标，不中断正常行走
  useEffect(() => {
    const onResize = () => {
      const nextVp = { w: window.innerWidth, h: window.innerHeight };
      setViewport(nextVp);
      const sz = sizePxRef.current;
      const clamped = clampPetPosition(
        posRef.current.right,
        posRef.current.bottom,
        sz,
        nextVp.w,
        nextVp.h,
      );
      posRef.current = clamped;
      syncDomPosition(clamped.right, clamped.bottom);
      if (targetRightRef.current !== null) {
        const bounds = computePatrolBounds(sz, nextVp.w);
        targetRightRef.current = Math.round(
          Math.min(bounds.maxRight, Math.max(bounds.minRight, targetRightRef.current)),
        );
      }
      if (targetBottomRef.current !== null) {
        targetBottomRef.current = clampPetPosition(
          clamped.right,
          targetBottomRef.current,
          sz,
          nextVp.w,
          nextVp.h,
        ).bottom;
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [syncDomPosition]);

  // 外部点击「归位」、偏好位置或体型尺寸变化时同步位置并安全复位行走帧
  useEffect(() => {
    const vp = viewportRef.current;
    const base = prefs.pos ?? DEFAULT_DOCK;
    const clamped = clampPetPosition(base.right, base.bottom, sizePx, vp.w, vp.h);
    posRef.current = clamped;
    cancelWalkToIdle(false);
    syncDomPosition(clamped.right, clamped.bottom);
  }, [prefs.pos, sizePx, cancelWalkToIdle, syncDomPosition]);

  const showBubble = useCallback((text: string, ms = 2500) => {
    if (!text) return;
    if (bubbleTimerRef.current !== null) {
      window.clearTimeout(bubbleTimerRef.current);
    }
    setBubble(text);
    setBubbleOpen(true);
    bubbleTimerRef.current = window.setTimeout(() => {
      setBubbleOpen(false);
      bubbleTimerRef.current = null;
    }, ms);
  }, []);

  const spawnParticle = useCallback((glyph: string, color: string) => {
    if (!canAnimateNowRef.current || (typeof document !== 'undefined' && document.hidden)) return;
    const id = ++seqRef.current;
    const leftPct = 34 + Math.random() * 32;
    setParticles((prev) => [...prev.slice(-8), { id, glyph, color, leftPct }]);
    const timerId = window.setTimeout(() => {
      particleTimersRef.current.delete(timerId);
      setParticles((prev) => prev.filter((p) => p.id !== id));
    }, 1250);
    particleTimersRef.current.add(timerId);
  }, []);

  const spawnDust = useCallback((rightPx: number, bottomPx: number) => {
    if (!canAnimateNowRef.current || (typeof document !== 'undefined' && document.hidden)) return;
    const id = ++seqRef.current;
    setDusts((prev) => [...prev.slice(-5), { id, rightPx, bottomPx }]);
    const timerId = window.setTimeout(() => {
      particleTimersRef.current.delete(timerId);
      setDusts((prev) => prev.filter((d) => d.id !== id));
    }, 560);
    particleTimersRef.current.add(timerId);
  }, []);

  const triggerState = useCallback(
    (next: PetState, options?: { lock?: boolean; customBubble?: string; silent?: boolean; destRight?: number }) => {
      if (revertTimerRef.current !== null) {
        window.clearTimeout(revertTimerRef.current);
        revertTimerRef.current = null;
      }
      if (yieldResetTimerRef.current !== null) {
        window.clearTimeout(yieldResetTimerRef.current);
        yieldResetTimerRef.current = null;
      }
      setPetState(next);
      stateRef.current = next;
      const lockVal = options?.lock ? next : null;
      setLockedState(lockVal);
      lockedStateRef.current = lockVal;
      isYieldTrotRef.current = false;
      setYielding(false);

      if (next === 'walk') {
        if (!canAnimateNowRef.current) {
          targetRightRef.current = null;
          targetBottomRef.current = null;
          setPetState('idle');
          stateRef.current = 'idle';
          setLockedState(null);
          lockedStateRef.current = null;
          setFrameSafe('idle');
        } else {
          const bounds = computePatrolBounds(sizePxRef.current, viewportRef.current.w);
          let dest = options?.destRight;
          if (typeof dest !== 'number') {
            dest = bounds.minRight + Math.random() * Math.max(1, bounds.maxRight - bounds.minRight);
            if (Math.abs(dest - posRef.current.right) < 120) {
              dest =
                posRef.current.right > (bounds.minRight + bounds.maxRight) / 2
                  ? bounds.minRight + 24
                  : Math.min(bounds.maxRight, bounds.minRight + 280);
            }
          }
          targetRightRef.current = Math.round(Math.min(bounds.maxRight, Math.max(bounds.minRight, dest)));
          targetBottomRef.current = null;
          // 右边距变小代表在屏幕中向右移动，反之向左移动并水平镜像
          facingRef.current = targetRightRef.current < posRef.current.right ? 1 : -1;
          walkAccumPxRef.current = 0;
          walkStepIdxRef.current = 0;
          setFrameSafe('walk1');
          wakeMotionLoopRef.current();
        }
      } else {
        targetRightRef.current = null;
        targetBottomRef.current = null;
        setFrameSafe(next);
      }

      if (!options?.silent) {
        showBubble(options?.customBubble ?? metaRef.current.lines[next], next === 'idle' ? 1900 : 2600);
      }

      if (next === 'eat') {
        impulseSquash(0.12, -0.12);
        spawnParticle('✦', 'var(--warning-fg)');
        spawnParticle('🍙', '#ffffff');
      } else if (next === 'cute') {
        impulseSquash(0.16, -0.16);
        spawnParticle('♡', metaRef.current.color);
        spawnParticle('✦', metaRef.current.color);
      }

      if ((next === 'eat' || next === 'cute') && !options?.lock) {
        revertTimerRef.current = window.setTimeout(() => {
          revertTimerRef.current = null;
          setPetState('idle');
          stateRef.current = 'idle';
          setFrameSafe('idle');
        }, TEMP_STATE_MS);
      }
    },
    [impulseSquash, setFrameSafe, showBubble, spawnParticle],
  );

  // 卸载清理所有定时器
  useEffect(() => {
    return () => {
      if (bubbleTimerRef.current !== null) window.clearTimeout(bubbleTimerRef.current);
      if (revertTimerRef.current !== null) window.clearTimeout(revertTimerRef.current);
      if (yieldResetTimerRef.current !== null) window.clearTimeout(yieldResetTimerRef.current);
      particleTimersRef.current.forEach((id) => window.clearTimeout(id));
      particleTimersRef.current.clear();
    };
  }, []);

  // 进入托盘休眠或全屏遮挡时立即清空在途瞬态粒子定时器
  useEffect(() => {
    if (!hibernated && !occluded) return;
    if (particleTimersRef.current.size > 0) {
      particleTimersRef.current.forEach((id) => window.clearTimeout(id));
      particleTimersRef.current.clear();
      setParticles([]);
      setDusts([]);
    }
  }, [hibernated, occluded]);

  // 预加载当前角色全部 10 帧贴图；进入托盘休眠 15 秒时清空 src 释放约 10.5 MB 位图缓存，恢复可见时异步重新预热
  useEffect(() => {
    if (hibernated) {
      for (const img of preloadCacheRef.current) {
        img.src = '';
        img.removeAttribute('src');
      }
      preloadCacheRef.current = [];
      return;
    }

    const imgs = PET_ALL_FRAMES.map((frame) => {
      const img = new Image();
      img.decoding = 'async';
      img.src = getPetSpriteUrl(petId, frame);
      if (typeof img.decode === 'function') {
        img.decode().catch(() => {});
      }
      return img;
    });
    preloadCacheRef.current = imgs;

    return () => {
      for (const img of imgs) {
        img.src = '';
        img.removeAttribute('src');
      }
      if (preloadCacheRef.current === imgs) {
        preloadCacheRef.current = [];
      }
    };
  }, [petId, hibernated]);

  // 干饭与卖萌态的短期氛围粒子定时器（睡眠态改由纯样式循环渲染，隐藏或遮挡时彻底销毁定时器）
  useEffect(() => {
    if (!canAnimateNow || (petState !== 'eat' && petState !== 'cute')) return;

    const intervalMs = petState === 'eat' ? 1350 : 1200;
    let timerId: number | null = null;

    const stopTimer = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const startTimer = () => {
      if (document.hidden || timerId !== null) return;
      timerId = window.setInterval(() => {
        if (document.hidden) {
          stopTimer();
          return;
        }
        if (draggingRef.current) return;
        if (petState === 'eat') {
          const glyphs = ['✦', '🍙', '🍰'];
          spawnParticle(glyphs[Math.floor(Math.random() * glyphs.length)], 'var(--warning-fg)');
        } else if (petState === 'cute') {
          const glyphs = ['♡', '✦', '♪'];
          spawnParticle(glyphs[Math.floor(Math.random() * glyphs.length)], meta.color);
        }
      }, intervalMs);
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
  }, [canAnimateNow, petState, meta.color, spawnParticle]);

  // 联动全局操作成功提示
  useEffect(() => {
    if (!toastSignal || toastSignal.id === lastToastIdRef.current) return;
    lastToastIdRef.current = toastSignal.id;
    if (!toastSignal.ok || lockedState === 'sleep' || menuOpen || hibernated || occluded) return;
    spawnParticle('✦', meta.color);
    impulseSquash(0.1, -0.1);
    if (petState === 'idle') {
      showBubble('搞定啦 ✦', 1800);
    }
  }, [toastSignal, lockedState, menuOpen, hibernated, occluded, meta.color, petState, impulseSquash, spawnParticle, showBubble]);

  // 全局键鼠活跃度监听：仅在动效开启、未休眠、未遮挡且开启自主散步或操作避让时按需挂载
  useEffect(() => {
    if (!animate || hibernated || occluded || (!prefs.autoWalk && !prefs.smartYield)) return;

    const scheduleYieldReset = () => {
      if (yieldResetTimerRef.current !== null) {
        window.clearTimeout(yieldResetTimerRef.current);
      }
      yieldResetTimerRef.current = window.setTimeout(() => {
        yieldResetTimerRef.current = null;
        if (targetRightRef.current === null && targetBottomRef.current === null) {
          isYieldTrotRef.current = false;
          setYielding(false);
        }
      }, TYPING_ACTIVE_MS);
    };

    const onTyping = (e: Event) => {
      if (
        e instanceof KeyboardEvent &&
        (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta')
      ) {
        return;
      }
      const now = performance.now();
      lastTypingAtRef.current = now;
      lastActivityAtRef.current = now;

      if (stateRef.current === 'sleep' && !lockedStateRef.current) {
        setPetState('idle');
        stateRef.current = 'idle';
        setFrameSafe('idle');
      }

      const p = prefsRef.current;
      if (p.smartYield && !draggingRef.current && !menuOpenRef.current) {
        const sz = sizePxRef.current;
        const vp = viewportRef.current;
        const dock = clampPetPosition(
          (p.pos ?? DEFAULT_DOCK).right <= 80 ? (p.pos ?? DEFAULT_DOCK).right : DEFAULT_DOCK.right,
          (p.pos ?? DEFAULT_DOCK).bottom <= 90 ? (p.pos ?? DEFAULT_DOCK).bottom : DEFAULT_DOCK.bottom,
          sz,
          vp.w,
          vp.h,
        );
        const awayFromDock =
          Math.abs(posRef.current.right - dock.right) > 26 || Math.abs(posRef.current.bottom - dock.bottom) > 20;
        if (awayFromDock && !isYieldTrotRef.current) {
          isYieldTrotRef.current = true;
          setYielding(true);
          targetRightRef.current = dock.right;
          targetBottomRef.current = dock.bottom;
          facingRef.current = dock.right < posRef.current.right ? 1 : -1;
          walkAccumPxRef.current = 0;
          walkStepIdxRef.current = 0;
          if (stateRef.current !== 'sleep') {
            setPetState('idle');
            stateRef.current = 'idle';
          }
          if (lockedStateRef.current === 'walk') {
            setLockedState(null);
            lockedStateRef.current = null;
          }
          if (now - lastYieldBubbleAtRef.current > 28000) {
            showBubble(metaRef.current.lines.yield, 2400);
            lastYieldBubbleAtRef.current = now;
          }
          wakeMotionLoopRef.current();
        }
        scheduleYieldReset();
      }
    };

    const onMouseMove = (e: PointerEvent) => {
      const now = performance.now();
      const prev = lastMouseRef.current;
      const dt = Math.max(8, now - prev.t);
      const speed = prev.x > -500 ? Math.hypot(e.clientX - prev.x, e.clientY - prev.y) / dt : 0;
      lastMouseRef.current = { x: e.clientX, y: e.clientY, t: now, speed };
      if (speed > 0.22) {
        lastActivityAtRef.current = now;
        if (stateRef.current === 'sleep' && !lockedStateRef.current) {
          setPetState('idle');
          stateRef.current = 'idle';
          setFrameSafe('idle');
        }
      }

      // 鼠标高速扫近桌宠时礼貌往反方向闪避
      if (
        !canAnimateNowRef.current ||
        !prefsRef.current.smartYield ||
        !prefsRef.current.autoWalk ||
        draggingRef.current ||
        menuOpenRef.current ||
        lockedStateRef.current === 'sleep' ||
        stateRef.current === 'sleep'
      ) {
        return;
      }
      const sz = sizePxRef.current;
      const vp = viewportRef.current;
      const petCenterX = vp.w - posRef.current.right - sz / 2;
      const petCenterY = vp.h - posRef.current.bottom - sz * 0.48;
      const dist = Math.hypot(e.clientX - petCenterX, e.clientY - petCenterY);
      if (dist < sz * 0.68 && speed > 0.58 && !isYieldTrotRef.current) {
        const nextRight = computeDodgeRight(posRef.current.right, e.clientX, sz, vp.w, Math.max(150, sz * 1.4));
        if (Math.abs(nextRight - posRef.current.right) > 40) {
          triggerState('walk', { destRight: nextRight, silent: true });
          impulseSquash(-0.1, 0.12);
          if (now - lastYieldBubbleAtRef.current > 9000) {
            showBubble(metaRef.current.lines.dodge, 1600);
            lastYieldBubbleAtRef.current = now;
          }
        }
      }
    };

    window.addEventListener('keydown', onTyping, { passive: true });
    window.addEventListener('input', onTyping, { passive: true });
    window.addEventListener('pointermove', onMouseMove, { passive: true });
    return () => {
      window.removeEventListener('keydown', onTyping);
      window.removeEventListener('input', onTyping);
      window.removeEventListener('pointermove', onMouseMove);
    };
  }, [
    animate,
    hibernated,
    occluded,
    prefs.autoWalk,
    prefs.smartYield,
    impulseSquash,
    setFrameSafe,
    showBubble,
    triggerState,
  ]);

  // 待机态自然眨眼：使用低频按需 setTimeout 替代高频每帧判断，隐藏或遮挡时零定时器
  useEffect(() => {
    if (!canAnimateNow || petState !== 'idle' || dragging) return;

    let blinkTimer: number | null = null;
    let openEyeTimer: number | null = null;

    const clearBlinkTimers = () => {
      if (blinkTimer !== null) {
        window.clearTimeout(blinkTimer);
        blinkTimer = null;
      }
      if (openEyeTimer !== null) {
        window.clearTimeout(openEyeTimer);
        openEyeTimer = null;
      }
    };

    const scheduleNextBlink = () => {
      clearBlinkTimers();
      if (document.hidden || stateRef.current !== 'idle' || draggingRef.current) return;
      const delay = Math.random() < 0.2 ? 310 : 2800 + Math.random() * 2400;
      blinkTimer = window.setTimeout(() => {
        blinkTimer = null;
        if (document.hidden || stateRef.current !== 'idle' || draggingRef.current || targetRightRef.current !== null) {
          return;
        }
        setFrameSafe('blink');
        openEyeTimer = window.setTimeout(() => {
          openEyeTimer = null;
          if (stateRef.current === 'idle' && !draggingRef.current && targetRightRef.current === null) {
            setFrameSafe('idle');
          }
          scheduleNextBlink();
        }, 140);
      }, delay);
    };

    const onVisibility = () => {
      if (document.hidden) {
        clearBlinkTimers();
        if (stateRef.current === 'idle' && targetRightRef.current === null) {
          setFrameSafe('idle');
        }
      } else {
        scheduleNextBlink();
      }
    };

    scheduleNextBlink();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearBlinkTimers();
      if (frameRef.current === 'blink' && stateRef.current === 'idle') {
        setFrameSafe('idle');
      }
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [canAnimateNow, petState, dragging, setFrameSafe]);

  // 自主散步与闲置入睡决策：低频按需 setTimeout 驱动，进入睡眠或页面隐藏后彻底停表
  useEffect(() => {
    if (
      !canAnimateNow ||
      !prefs.autoWalk ||
      dragging ||
      menuOpen ||
      lockedState !== null ||
      petState !== 'idle'
    ) {
      return;
    }

    let decisionTimer: number | null = null;

    const clearDecision = () => {
      if (decisionTimer !== null) {
        window.clearTimeout(decisionTimer);
        decisionTimer = null;
      }
    };

    const scheduleDecision = (customDelayMs?: number) => {
      clearDecision();
      if (document.hidden) return;
      const delay = customDelayMs ?? 4800 + Math.random() * 4200;
      decisionTimer = window.setTimeout(() => {
        decisionTimer = null;
        if (
          document.hidden ||
          !canAnimateNowRef.current ||
          !prefsRef.current.autoWalk ||
          draggingRef.current ||
          menuOpenRef.current ||
          lockedStateRef.current !== null ||
          stateRef.current !== 'idle'
        ) {
          return;
        }

        const now = performance.now();
        const isTyping = now - lastTypingAtRef.current < TYPING_ACTIVE_MS;
        if (isTyping || isYieldTrotRef.current || targetRightRef.current !== null) {
          scheduleDecision(4500);
          return;
        }

        const idleDur = now - lastActivityAtRef.current;
        if (idleDur > IDLE_SLEEP_MS) {
          triggerState('sleep', { silent: true });
          return;
        }

        const roll = Math.random();
        if (roll < 0.46) {
          triggerState('walk', { silent: Math.random() > 0.22 });
        } else if (roll < 0.78) {
          scheduleDecision();
        } else if (roll < 0.9) {
          triggerState('eat', { silent: true });
        } else {
          triggerState('cute', { silent: true });
        }
      }, delay);
    };

    const onVisibility = () => {
      if (document.hidden) clearDecision();
      else scheduleDecision();
    };

    scheduleDecision();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearDecision();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [canAnimateNow, prefs.autoWalk, dragging, menuOpen, lockedState, petState, triggerState]);

  // 按需唤醒的运动物理循环：仅在行走、拖拽或弹簧冲击期间激活 rAF，运动收敛静止后彻底停止（静止态 0 rAF）
  useEffect(() => {
    const resetRigStyles = () => {
      const sp = springRef.current;
      sp.sx = 1;
      sp.sy = 1;
      sp.vsx = 0;
      sp.vsy = 0;
      sp.rot = 0;
      sp.vrot = 0;
      if (rigRef.current) {
        rigRef.current.style.transform = '';
      }
      if (shadowRef.current) {
        shadowRef.current.style.transform = 'translateX(-50%) scale(1)';
        shadowRef.current.style.opacity = '1';
      }
    };

    if (!canAnimateNow) {
      wakeMotionLoopRef.current = () => {};
      setFrameSafe(stateRef.current === 'walk' ? 'idle' : stateRef.current);
      resetRigStyles();
      return;
    }

    let rafId = 0;
    let lastT = performance.now();

    const hasSpringEnergy = () => {
      const sp = springRef.current;
      return (
        Math.abs(sp.vsx) > 0.008 ||
        Math.abs(sp.vsy) > 0.008 ||
        Math.abs(sp.vrot) > 0.04 ||
        Math.abs(sp.sx - 1) > 0.002 ||
        Math.abs(sp.sy - 1) > 0.002 ||
        Math.abs(sp.rot) > 0.04
      );
    };

    const hasActiveMotion = () =>
      draggingRef.current ||
      targetRightRef.current !== null ||
      targetBottomRef.current !== null ||
      hasSpringEnergy();

    const stopLoop = () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const step = (now: number) => {
      rafId = 0;
      if (document.hidden || !canAnimateNowRef.current) {
        return;
      }

      const dt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
      lastT = now;

      const sz = sizePxRef.current;
      const vp = viewportRef.current;

      let walkBob = 0;
      let targetRot = 0;
      let movingHoriz = false;

      if (draggingRef.current) {
        targetRot = Math.max(-22, Math.min(22, -dragVelXRef.current * 1.45));
        dragVelXRef.current *= 0.85;
        setFrameSafe('drag');
      } else if (targetRightRef.current !== null || targetBottomRef.current !== null) {
        const speed = isYieldTrotRef.current ? 150 : 78;
        const dr = targetRightRef.current !== null ? targetRightRef.current - posRef.current.right : 0;
        const db = targetBottomRef.current !== null ? targetBottomRef.current - posRef.current.bottom : 0;
        const dist = Math.hypot(dr, db);
        if (dist > 4) {
          movingHoriz = true;
          if (Math.abs(dr) > 2) {
            facingRef.current = dr < 0 ? 1 : -1;
          }
          const stepDist = Math.min(dist, speed * dt);
          posRef.current = clampPetPosition(
            posRef.current.right + (dr / dist) * stepDist,
            posRef.current.bottom + (db / dist) * stepDist,
            sz,
            vp.w,
            vp.h,
          );
          syncDomPosition(posRef.current.right, posRef.current.bottom);

          // 按真实位移步距推进 4 帧交替迈步，彻底消除滑步
          const frameStridePx = Math.max(6.5, sz * 0.082);
          walkAccumPxRef.current += stepDist;
          while (walkAccumPxRef.current >= frameStridePx) {
            walkAccumPxRef.current -= frameStridePx;
            walkStepIdxRef.current = (walkStepIdxRef.current + 1) % PET_WALK_FRAMES.length;
            if ((walkStepIdxRef.current === 0 || walkStepIdxRef.current === 2) && now - lastDustAtRef.current > 340) {
              spawnDust(posRef.current.right + sz * 0.45, posRef.current.bottom + 4);
              lastDustAtRef.current = now;
            }
          }
          setFrameSafe(PET_WALK_FRAMES[walkStepIdxRef.current]);
          walkBob = walkStepIdxRef.current % 2 === 1 ? 1.4 : 0;
          targetRot = walkStepIdxRef.current === 0 ? 1.6 : walkStepIdxRef.current === 2 ? -1.6 : 0;
        } else {
          // 抵达目的地
          targetRightRef.current = null;
          targetBottomRef.current = null;
          if (isYieldTrotRef.current) {
            setFrameSafe('idle');
            if (now - lastTypingAtRef.current >= TYPING_ACTIVE_MS) {
              isYieldTrotRef.current = false;
              setYielding(false);
            }
          } else if (lockedStateRef.current === 'walk') {
            // 手动锁定散步模式：自动来回巡逻
            const bounds = computePatrolBounds(sz, vp.w);
            const mid = (bounds.minRight + bounds.maxRight) / 2;
            targetRightRef.current =
              posRef.current.right > mid ? bounds.minRight + 16 : Math.min(bounds.maxRight, bounds.minRight + 320);
            facingRef.current = targetRightRef.current < posRef.current.right ? 1 : -1;
            movingHoriz = true;
          } else {
            setPetState('idle');
            stateRef.current = 'idle';
            setFrameSafe('idle');
          }
        }
      }

      // 弹簧阻尼求解
      const sp = springRef.current;
      const k = 180;
      const d = 14;
      sp.vsx += ((1 - sp.sx) * k - sp.vsx * d) * dt;
      sp.vsy += ((1 - sp.sy) * k - sp.vsy * d) * dt;
      sp.sx += sp.vsx * dt;
      sp.sy += sp.vsy * dt;
      sp.vrot += ((targetRot - sp.rot) * 120 - sp.vrot * 13) * dt;
      sp.rot += sp.vrot * dt;

      if (!hasActiveMotion()) {
        // 运动与弹簧形变均已收敛静止：清空内联变换并彻底停止帧循环，交由合成器样式呈现呼吸动画
        resetRigStyles();
        return;
      }

      if (rigRef.current) {
        const flipX = movingHoriz ? facingRef.current : 1;
        const fx = flipX * sp.sx;
        const fy = sp.sy;
        rigRef.current.style.transform = `translateY(${(-walkBob).toFixed(2)}px) scaleX(${fx.toFixed(4)}) scaleY(${fy.toFixed(4)}) rotate(${sp.rot.toFixed(2)}deg)`;
      }
      if (shadowRef.current) {
        const shadowScale = draggingRef.current ? 0.52 : Math.max(0.68, 1 - walkBob / 32);
        shadowRef.current.style.transform = `translateX(-50%) scale(${shadowScale.toFixed(3)})`;
        shadowRef.current.style.opacity = draggingRef.current ? '0.35' : '1';
      }

      rafId = window.requestAnimationFrame(step);
    };

    const wakeLoop = () => {
      if (document.hidden || !canAnimateNowRef.current || rafId !== 0) return;
      lastT = performance.now();
      rafId = window.requestAnimationFrame(step);
    };

    wakeMotionLoopRef.current = wakeLoop;

    // 若从遮挡或隐藏恢复时仍处于锁定散步态，恢复巡逻目标并唤醒循环；静止待机态保持零帧请求
    if (lockedStateRef.current === 'walk' && targetRightRef.current === null) {
      const bounds = computePatrolBounds(sizePxRef.current, viewportRef.current.w);
      const mid = (bounds.minRight + bounds.maxRight) / 2;
      targetRightRef.current =
        posRef.current.right > mid ? bounds.minRight + 16 : Math.min(bounds.maxRight, bounds.minRight + 320);
      facingRef.current = targetRightRef.current < posRef.current.right ? 1 : -1;
    }
    if (hasActiveMotion()) {
      wakeLoop();
    }

    const onVisibility = () => {
      if (document.hidden) {
        stopLoop();
      } else if (hasActiveMotion()) {
        wakeLoop();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      wakeMotionLoopRef.current = () => {};
      stopLoop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [canAnimateNow, setFrameSafe, spawnDust, syncDomPosition]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    lastPointerXRef.current = e.clientX;
    dragVelXRef.current = 0;
    dragMetaRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startRight: posRef.current.right,
      startBottom: posRef.current.bottom,
      moved: false,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragMetaRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(true);
      draggingRef.current = true;
      targetRightRef.current = null;
      targetBottomRef.current = null;
      isYieldTrotRef.current = false;
      setYielding(false);
      setFrameSafe('drag');
      showBubble(metaRef.current.lines.drag, 1800);
    }
    const vxSample = e.clientX - lastPointerXRef.current;
    dragVelXRef.current = vxSample * 0.75 + dragVelXRef.current * 0.25;
    lastPointerXRef.current = e.clientX;

    const clamped = clampPetPosition(
      d.startRight - dx,
      d.startBottom - dy,
      sizePxRef.current,
      viewportRef.current.w,
      viewportRef.current.h,
    );
    posRef.current = clamped;
    syncDomPosition(clamped.right, clamped.bottom);
    wakeMotionLoopRef.current();
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragMetaRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragMetaRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (d.moved) {
      setDragging(false);
      draggingRef.current = false;
      const clamped = clampPetPosition(
        posRef.current.right,
        posRef.current.bottom,
        sizePxRef.current,
        viewportRef.current.w,
        viewportRef.current.h,
      );
      posRef.current = clamped;
      syncDomPosition(clamped.right, clamped.bottom);
      impulseSquash(0.22, -0.24);
      spawnDust(clamped.right + sizePxRef.current * 0.45, clamped.bottom + 4);
      setFrameSafe(stateRef.current === 'walk' ? 'idle' : stateRef.current);
      if (stateRef.current === 'walk') {
        setPetState('idle');
        stateRef.current = 'idle';
      }
      if (lockedStateRef.current === 'walk') {
        setLockedState(null);
        lockedStateRef.current = null;
      }
      onChangePrefs({ ...prefsRef.current, pos: clamped });
      return;
    }
    setDragging(false);
    draggingRef.current = false;
    // 单击摸头互动
    if (abnormalCount > 0 && stateRef.current === 'idle') {
      triggerState('cute', { customBubble: `发现 ${abnormalCount} 个异常容器，点上方徽标排查` });
    } else if (stateRef.current === 'sleep') {
      triggerState('idle', { customBubble: `${metaRef.current.alias} 醒来啦！` });
    } else {
      triggerState('cute');
    }
  };

  const menuAlignCls = posRef.current.right < 190 ? 'right-0' : 'left-1/2 -translate-x-1/2';
  const bubbleAlignCls = posRef.current.right < 150 ? 'right-0' : 'left-1/2 -translate-x-1/2';

  // 静止待机/睡眠/干饭/卖萌态直接复用合成器动画类，零主线程帧回调
  const isWalkingOrDragging = dragging || petState === 'walk' || yielding;
  const poseAnimCls =
    canAnimateNow && !isWalkingOrDragging
      ? petState === 'sleep'
        ? 'dv-pet-sleep'
        : petState === 'eat'
          ? 'dv-pet-eat'
          : petState === 'cute'
            ? 'dv-pet-cute'
            : 'dv-pet-idle'
      : '';

  return (
    <>
      {/* 落地与脚步轻尘烟 */}
      {dusts.map((d) => (
        <span
          key={d.id}
          aria-hidden="true"
          style={{ right: `${d.rightPx}px`, bottom: `${d.bottomPx}px` }}
          className="dv-pet-dust pointer-events-none fixed z-30 h-2.5 w-2.5 rounded-full bg-fg/25"
        />
      ))}

      <div
        ref={rootRef}
        style={{ right: `${posRef.current.right}px`, bottom: `${posRef.current.bottom}px` }}
        className="group/pet pointer-events-auto fixed z-40 select-none"
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuOpen((v) => !v);
        }}
      >
        {/* 互动气泡 */}
        {bubbleOpen && bubble && !menuOpen && (
          <div
            role="status"
            className={`pointer-events-none absolute -top-2 ${bubbleAlignCls} z-20 -translate-y-full whitespace-nowrap rounded-lg border border-line bg-surface/95 px-2.5 py-1 text-caption font-medium text-fg shadow-md backdrop-blur-md ${
              animate ? 'dv-rise-in' : ''
            }`}
          >
            {bubble}
          </div>
        )}

        {/* 异常容器轻提醒徽标（点击直达异常容器列表） */}
        {abnormalCount > 0 && !menuOpen && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onJumpAbnormal();
            }}
            title={`查看 ${abnormalCount} 个异常容器`}
            aria-label={`查看 ${abnormalCount} 个异常容器`}
            className="absolute -left-1 top-1 z-20 inline-flex h-[22px] items-center gap-1 rounded-full border border-danger-border bg-surface/95 px-2 text-[11px] font-semibold leading-none text-danger-fg shadow-sm backdrop-blur-md transition hover:bg-danger-soft"
          >
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span className="tabular-nums">{abnormalCount}</span>
          </button>
        )}

        {/* 悬停设置入口（无需记住右键操作） */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setMenuOpen((v) => !v);
          }}
          title="桌宠设置（也可右键桌宠打开）"
          aria-label="打开桌宠菜单"
          aria-expanded={menuOpen}
          className={`absolute -right-1 top-1 z-20 inline-flex h-6 w-6 items-center justify-center rounded-full border border-line bg-surface/95 text-fg-2 shadow-sm backdrop-blur-md transition hover:border-accent-border hover:text-accent-fg ${
            menuOpen ? 'opacity-100' : 'opacity-0 group-hover/pet:opacity-100 hover:opacity-100 focus-visible:opacity-100'
          }`}
        >
          <SlidersHorizontal className="h-3 w-3" />
        </button>

        {/* 控制菜单浮层 */}
        {menuOpen && (
          <div
            role="dialog"
            aria-label="桌宠控制面板"
            className={`dv-glass-surface dv-rise-in absolute bottom-[calc(100%+10px)] ${menuAlignCls} z-50 w-[280px] rounded-xl border border-line p-3 text-xs shadow-lg`}
          >
            <div className="mb-2.5 flex items-center justify-between gap-2 border-b border-line pb-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
                <span className="truncate font-semibold text-fg">
                  {meta.id} · {meta.alias}
                </span>
              </div>
              <span className="shrink-0 rounded-sm bg-sunken px-1.5 py-0.5 text-[11px] text-fg-3 ring-1 ring-inset ring-line">
                {yielding ? '避让中' : prefs.selection === 'auto' ? '跟随 AI' : '已固定'}
              </span>
            </div>

            {/* 角色选择（使用高清标志缩略图） */}
            <div className="mb-2.5">
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-fg-3">
                <span>切换角色（10 帧活桌宠）</span>
                <button
                  type="button"
                  onClick={() => onChangePrefs({ ...prefs, selection: 'auto' })}
                  className={`rounded px-1.5 py-0.5 transition ${
                    prefs.selection === 'auto'
                      ? 'bg-accent-soft font-semibold text-accent-fg ring-1 ring-inset ring-accent-border'
                      : 'text-fg-2 hover:bg-surface-2 hover:text-fg'
                  }`}
                >
                  跟随 AI
                </button>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {PET_ROSTER.map((ch) => {
                  const active = prefs.selection === ch.id;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      title={`${ch.id}（${ch.alias}）`}
                      onClick={() => {
                        onChangePrefs({ ...prefs, selection: ch.id });
                        showBubble(ch.lines.idle, 2200);
                      }}
                      className={`flex flex-col items-center gap-0.5 rounded-md border p-1 transition ${
                        active
                          ? 'border-accent-border bg-accent-soft text-accent-fg'
                          : 'border-line bg-surface/60 text-fg-2 hover:border-line-strong hover:bg-surface-2'
                      }`}
                    >
                      <img
                        src={getPetAvatarUrl(ch.id)}
                        alt={ch.id}
                        decoding="async"
                        className="h-8 w-8 object-contain"
                        draggable={false}
                      />
                      <span className="w-full truncate text-center text-[10px] font-medium leading-tight">
                        {ch.id}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 五态动作触发 */}
            <div className="mb-2 grid grid-cols-5 gap-1">
              {(['idle', 'walk', 'eat', 'sleep', 'cute'] as const).map((st) => {
                const active = petState === st;
                return (
                  <button
                    key={st}
                    type="button"
                    onClick={() => triggerState(st, { lock: st === 'sleep' || st === 'walk' })}
                    className={`h-7 rounded-sm border text-[11px] font-medium transition ${
                      active
                        ? 'border-accent-border bg-accent-soft text-accent-fg'
                        : 'border-line bg-surface/60 text-fg-2 hover:bg-surface-2 hover:text-fg'
                    }`}
                  >
                    {PET_STATE_LABELS[st]}
                  </button>
                );
              })}
            </div>

            {/* 自主散步与操作防打扰开关 */}
            <div className="mb-2.5 grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => {
                  const next = !prefs.autoWalk;
                  onChangePrefs({ ...prefs, autoWalk: next });
                  if (!next && stateRef.current === 'walk') {
                    triggerState('idle', { silent: true });
                  }
                  showBubble(next ? '开启自主散步巡逻 ♪' : '已暂停走动，乖乖原地陪你', 1800);
                }}
                className={`inline-flex h-7 items-center justify-center gap-1 rounded-sm border text-[11px] font-medium transition ${
                  prefs.autoWalk
                    ? 'border-accent-border bg-accent-soft text-accent-fg'
                    : 'border-line bg-surface/60 text-fg-3 hover:bg-surface-2 hover:text-fg'
                }`}
              >
                <Footprints className="h-3 w-3 shrink-0" />
                <span>自主散步:{prefs.autoWalk ? '开' : '关'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = !prefs.smartYield;
                  onChangePrefs({ ...prefs, smartYield: next });
                  showBubble(next ? '打字或移鼠标时会自动避让～' : '已关闭操作避让', 1800);
                }}
                className={`inline-flex h-7 items-center justify-center gap-1 rounded-sm border text-[11px] font-medium transition ${
                  prefs.smartYield
                    ? 'border-success-border bg-success-soft text-success-fg'
                    : 'border-line bg-surface/60 text-fg-3 hover:bg-surface-2 hover:text-fg'
                }`}
              >
                <ShieldCheck className="h-3 w-3 shrink-0" />
                <span>操作避让:{prefs.smartYield ? '开' : '关'}</span>
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-line pt-2">
              <div className="flex items-center gap-1">
                {([
                  ['sm', '小'],
                  ['md', '中'],
                  ['lg', '大'],
                ] as ReadonlyArray<[PetSize, string]>).map(([sz, label]) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => onChangePrefs({ ...prefs, size: sz })}
                    className={`h-6 w-6 rounded-sm border text-[11px] font-medium transition ${
                      prefs.size === sz
                        ? 'border-accent-border bg-accent-soft text-accent-fg'
                        : 'border-line bg-surface/60 text-fg-2 hover:bg-surface-2'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  title="复位到右下角安全停靠区"
                  onClick={() => {
                    cancelWalkToIdle(true);
                    onChangePrefs({ ...prefs, pos: null });
                    posRef.current = { ...DEFAULT_DOCK };
                    syncDomPosition(DEFAULT_DOCK.right, DEFAULT_DOCK.bottom);
                    impulseSquash(0.14, -0.14);
                  }}
                  className="dv-btn-ghost h-6 px-1.5 text-[11px] text-fg-3 hover:text-fg"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>归位</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onHide();
                  }}
                  className="dv-btn-ghost h-6 px-2 text-[11px] text-fg-3 hover:text-danger-fg"
                >
                  <EyeOff className="h-3 w-3" />
                  <span>隐藏</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 桌宠主体 */}
        <div
          role="button"
          tabIndex={0}
          aria-label={`${meta.id}（${meta.alias}）桌宠，点击互动，拖动拎起，右键设置`}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              triggerState('cute');
            }
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onLostPointerCapture={onPointerUp}
          className={`relative touch-none ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
          style={{ width: `${sizePx}px`, height: `${sizePx}px` }}
        >
          {/* 动态底部接触阴影 */}
          <span
            ref={shadowRef}
            aria-hidden="true"
            className="pointer-events-none absolute bottom-1 left-1/2 h-3 w-[54%] -translate-x-1/2 rounded-full bg-black/14 blur-[6px] transition-opacity"
          />
          {/* 持续睡眠态采用纯样式无限循环气泡，彻底消除周期性状态重渲染 */}
          {canAnimateNow && petState === 'sleep' && (
            <span
              aria-hidden="true"
              className="dv-pet-zzz pointer-events-none absolute left-[54%] top-2 z-20 text-sm font-semibold text-accent-fg"
            >
              zZ
            </span>
          )}
          {particles.map((p) => (
            <span
              key={p.id}
              aria-hidden="true"
              style={{ left: `${p.leftPct}%`, color: p.color }}
              className="dv-pet-particle pointer-events-none absolute top-2 z-20 text-sm font-semibold"
            >
              {p.glyph}
            </span>
          ))}
          <div
            ref={rigRef}
            className={`relative z-10 h-full w-full origin-[50%_92%] ${
              isWalkingOrDragging ? 'will-change-transform' : ''
            }`}
          >
            <img
              src={getPetSpriteUrl(petId, activeFrame)}
              alt={`${meta.id}（${meta.alias}）`}
              decoding="async"
              draggable={false}
              className={`h-full w-full origin-[50%_92%] object-contain drop-shadow-[0_4px_10px_rgba(15,23,42,0.12)] ${poseAnimCls}`}
            />
          </div>
        </div>
      </div>
    </>
  );
}
