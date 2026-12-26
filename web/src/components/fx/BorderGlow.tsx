import { useCallback, useEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';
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
  /** 是否在非 vivid 模式下也保留轻度边缘响应（默认 true） */
  allowInCalm?: boolean;
}

/**
 * React Bits Border Glow（方向性锥形流光边框）：
 * - 通过 rAF 节流直接写 CSS 变量 --bg-angle / --bg-prox，零 React 重渲染
 * - CSS mask-composite: exclude 仅在 1px 边框带上绘制锥形渐变流光
 * - off 模式与 prefers-reduced-motion 自动退化为普通容器
 */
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
  const rafRef = useRef(0);
  const latestRef = useRef<{ x: number; y: number } | null>(null);

  const flush = useCallback(() => {
    rafRef.current = 0;
    const el = wrapRef.current;
    const pt = latestRef.current;
    if (!el || !pt) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = pt.x - cx;
    const dy = pt.y - cy;
    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;

    // 计算指针到矩形四边的归一化接近度（0 = 远离，1 = 贴边或盒内）
    const distX = Math.max(0, Math.abs(dx) - rect.width / 2);
    const distY = Math.max(0, Math.abs(dy) - rect.height / 2);
    const outsideDist = Math.hypot(distX, distY);
    const edgeProximity = Math.max(0, Math.min(1, 1 - outsideDist / 140));

    el.style.setProperty('--bg-angle', `${angleDeg.toFixed(1)}deg`);
    el.style.setProperty('--bg-prox', edgeProximity.toFixed(3));
  }, []);

  useEffect(() => {
    if (!active) return;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      latestRef.current = { x: e.clientX, y: e.clientY };
      if (!rafRef.current) {
        rafRef.current = window.requestAnimationFrame(flush);
      }
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [active, flush]);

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
