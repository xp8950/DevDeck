import { useEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';
import { useFxLevel } from './useFxLevel';

interface Props extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  /** 发光主色（默认跟随主题 --accent） */
  glowColor?: string;
  /** 副色（形成锥形双色流光过渡，默认跟随 --info） */
  secondaryColor?: string;
  /** 圆角，需与内部卡片一致 */
  radius?: string;
  /** 边缘光晕强度乘数（默认 1） */
  intensity?: number;
  /** 启用挂载时的短暂流光扫过动画 */
  introSweep?: boolean;
  /** 是否在非灵动模式下也保留轻度边缘响应（默认 true） */
  allowInCalm?: boolean;
}

interface GlowInstance {
  el: HTMLElement;
  inView: boolean;
  lastProx: number;
}

interface PendingGlowWrite {
  inst: GlowInstance;
  angleStr: string;
  proxStr: string;
  prox: number;
}

const activeInstances = new Map<HTMLElement, GlowInstance>();
let visibleInstanceCount = 0;
let sharedObserver: IntersectionObserver | null = null;
let pointerListening = false;
let sharedRafId = 0;
let latestPointer: { x: number; y: number } | null = null;

/** 单例帧批处理：第一遍集中读取可见卡片布局，第二遍集中写入变量，彻底消除读写交错回流。 */
function flushBorderGlowBatch(): void {
  sharedRafId = 0;
  const pt = latestPointer;
  if (!pt || visibleInstanceCount <= 0) return;

  const writes: PendingGlowWrite[] = [];

  // 第一遍：仅批量读取所有视口内实例的几何矩形，零样式写入
  for (const inst of activeInstances.values()) {
    if (!inst.inView) continue;
    const rect = inst.el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;

    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const dx = pt.x - cx;
    const dy = pt.y - cy;

    const distX = Math.max(0, Math.abs(dx) - rect.width * 0.5);
    const distY = Math.max(0, Math.abs(dy) - rect.height * 0.5);
    const outsideDist = Math.hypot(distX, distY);
    const edgeProximity = Math.max(0, Math.min(1, 1 - outsideDist / 140));

    // 上次与本次接近度均为 0 时跳过样式写入，避免远离卡片时的无效锥形渐变重算
    if (edgeProximity === 0 && inst.lastProx === 0) continue;

    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
    writes.push({
      inst,
      angleStr: `${angleDeg.toFixed(1)}deg`,
      proxStr: edgeProximity.toFixed(3),
      prox: edgeProximity,
    });
  }

  // 第二遍：统一批量写入样式属性，零布局读取
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i];
    w.inst.lastProx = w.prox;
    w.inst.el.style.setProperty('--bg-angle', w.angleStr);
    w.inst.el.style.setProperty('--bg-prox', w.proxStr);
  }
}

function onGlobalPointerMove(e: PointerEvent): void {
  if (e.pointerType === 'touch') return;
  latestPointer = { x: e.clientX, y: e.clientY };
  if (sharedRafId === 0 && visibleInstanceCount > 0) {
    sharedRafId = window.requestAnimationFrame(flushBorderGlowBatch);
  }
}

function syncGlobalPointerListener(): void {
  if (typeof window === 'undefined') return;
  if (visibleInstanceCount > 0 && !pointerListening) {
    window.addEventListener('pointermove', onGlobalPointerMove, { passive: true });
    pointerListening = true;
  } else if (visibleInstanceCount <= 0 && pointerListening) {
    window.removeEventListener('pointermove', onGlobalPointerMove);
    pointerListening = false;
    if (sharedRafId !== 0) {
      window.cancelAnimationFrame(sharedRafId);
      sharedRafId = 0;
    }
  }
}

function ensureSharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const inst = activeInstances.get(entry.target as HTMLElement);
          if (!inst) continue;
          const nextInView = entry.isIntersecting;
          if (inst.inView !== nextInView) {
            inst.inView = nextInView;
            visibleInstanceCount += nextInView ? 1 : -1;
          }
        }
        syncGlobalPointerListener();
      },
      { threshold: 0.01 },
    );
  }
  return sharedObserver;
}

function registerBorderGlowInstance(el: HTMLElement): () => void {
  const observer = ensureSharedObserver();
  const initialInView = observer
    ? typeof el.getClientRects === 'function'
      ? el.getClientRects().length > 0
      : true
    : true;

  const inst: GlowInstance = {
    el,
    inView: initialInView,
    lastProx: 0,
  };
  activeInstances.set(el, inst);
  if (initialInView) {
    visibleInstanceCount++;
  }
  observer?.observe(el);
  syncGlobalPointerListener();

  return () => {
    const existing = activeInstances.get(el);
    if (!existing) return;
    activeInstances.delete(el);
    if (existing.inView) {
      visibleInstanceCount = Math.max(0, visibleInstanceCount - 1);
    }
    observer?.unobserve(el);
    if (activeInstances.size === 0 && sharedObserver) {
      sharedObserver.disconnect();
      sharedObserver = null;
    }
    if (existing.lastProx !== 0) {
      el.style.setProperty('--bg-prox', '0');
    }
    syncGlobalPointerListener();
  };
}

/** 指针跟随的锥形流光边框容器（模块级单例批处理，关闭特效或减弱动态下退化为普通容器）。 */
export default function BorderGlow({
  children,
  className = '',
  glowColor = 'var(--accent)',
  secondaryColor = 'var(--info)',
  radius = 'var(--r-lg)',
  intensity = 1,
  introSweep = false,
  allowInCalm = true,
  style,
  ...rest
}: Props) {
  const { enabled, isVivid, reducedMotion } = useFxLevel();
  const active = enabled && !reducedMotion && (isVivid || allowInCalm);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!active || !el) return;
    return registerBorderGlowInstance(el);
  }, [active]);

  const effectiveOpacity = (isVivid ? 0.92 : 0.48) * intensity;

  return (
    <div
      ref={wrapRef}
      data-border-glow={active ? 'on' : 'off'}
      data-intro={active && introSweep ? 'on' : undefined}
      className={`dv-border-glow relative ${className}`}
      style={{
        borderRadius: radius,
        ['--bg-glow-1' as string]: glowColor,
        ['--bg-glow-2' as string]: secondaryColor,
        ['--bg-max-alpha' as string]: String(effectiveOpacity),
        ['--bg-radius' as string]: radius,
        ...style,
      }}
      {...rest}
    >
      {active && <span aria-hidden="true" className="dv-border-glow-ring pointer-events-none" />}
      {children}
    </div>
  );
}
