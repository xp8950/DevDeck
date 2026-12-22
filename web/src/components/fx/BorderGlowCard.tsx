import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { prefersReducedMotion } from '../../utils';

interface Props {
  children: ReactNode;
  className?: string;
  corners?: boolean;
  glare?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
}

const BORDER_SPOT_SIZE = 280;
const GLARE_SPOT_SIZE = 320;

/**
 * 借鉴 React Bits 的 BorderGlow + GlareHover 卡片组件。
 * 使用固定尺寸 GPU 合成光斑 + translate3d 位移（替代逐帧重绘 radial-gradient background），
 * 在核显/高分屏下依然保持零 paint 的 60-144 FPS 流畅体验。
 */
export default function BorderGlowCard({
  children,
  className = '',
  corners = true,
  glare = true,
  ariaLabel,
  onClick,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const borderSpotRef = useRef<HTMLDivElement>(null);
  const glareSpotRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const handleMove = (e: MouseEvent<HTMLDivElement>) => {
    if (prefersReducedMotion()) return;
    const wrap = wrapRef.current;
    const bSpot = borderSpotRef.current;
    if (!wrap || !bSpot || rafRef.current) return;
    const { clientX, clientY } = e;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const rect = wrap.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      bSpot.style.opacity = '1';
      bSpot.style.transform = `translate3d(${(x - BORDER_SPOT_SIZE / 2).toFixed(1)}px, ${(y - BORDER_SPOT_SIZE / 2).toFixed(1)}px, 0)`;
      if (glare && glareSpotRef.current) {
        glareSpotRef.current.style.opacity = '1';
        glareSpotRef.current.style.transform = `translate3d(${(x - GLARE_SPOT_SIZE / 2).toFixed(1)}px, ${(y - GLARE_SPOT_SIZE / 2).toFixed(1)}px, 0)`;
      }
    });
  };

  const handleLeave = () => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    if (borderSpotRef.current) borderSpotRef.current.style.opacity = '0';
    if (glareSpotRef.current) glareSpotRef.current.style.opacity = '0';
  };

  return (
    <div
      ref={wrapRef}
      onMouseMove={handleMove}
      onMouseLeave={handleLeave}
      style={{ contain: 'layout paint style' }}
      className="dv-blueprint-frame group relative h-full overflow-hidden rounded-[8px] p-[1px]"
    >
      {/* 仅做 transform/opacity 合成的固定尺寸电光蓝边框光斑 */}
      <div
        ref={borderSpotRef}
        aria-hidden="true"
        style={{
          width: BORDER_SPOT_SIZE,
          height: BORDER_SPOT_SIZE,
          background:
            'radial-gradient(circle closest-side, rgba(37, 99, 235, 0.88), rgba(56, 189, 248, 0.42) 48%, transparent 100%)',
        }}
        className="pointer-events-none absolute left-0 top-0 opacity-0 transition-opacity duration-200 will-change-transform"
      />
      <div
        className={`relative z-10 h-full overflow-hidden rounded-[7px] bg-white ${
          corners ? 'dv-blueprint-corners' : ''
        }`}
      >
        {glare && (
          <div
            ref={glareSpotRef}
            aria-hidden="true"
            style={{
              width: GLARE_SPOT_SIZE,
              height: GLARE_SPOT_SIZE,
              background:
                'radial-gradient(circle closest-side, rgba(37, 99, 235, 0.065), rgba(56, 189, 248, 0.025) 52%, transparent 100%)',
            }}
            className="pointer-events-none absolute left-0 top-0 opacity-0 transition-opacity duration-200 will-change-transform"
          />
        )}
        {onClick && (
          <button
            type="button"
            aria-label={ariaLabel}
            onClick={onClick}
            className="absolute inset-0 z-10 cursor-pointer rounded-[7px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#2563EB]"
          />
        )}
        <div className={`relative z-20 h-full ${onClick ? 'pointer-events-none' : ''} ${className}`}>
          {children}
        </div>
      </div>
    </div>
  );
}
