/**
 * Adapted from React Bits — Particles / Particle Rays (Canvas 2D lightweight)
 * Source: https://reactbits.dev/backgrounds/particles
 *         https://reactbits.dev/backgrounds/particle-rays
 * Floating luminous motes drifting over the Hero Aurora card.
 */
import { useEffect, useRef } from 'react';
import { getFxDpr, useFxFrameLoop } from './useFxFrameLoop';
import { useFxLevel } from './useFxLevel';
import { useThemeColors } from './useThemeColors';

interface Particle {
  x: number;
  y: number;
  r: number;
  vx: number;
  vy: number;
  alpha: number;
  useInfo: boolean;
}

export default function ParticlesField({
  count = 28,
  className = '',
}: {
  count?: number;
  className?: string;
}) {
  const { enabled, isVivid } = useFxLevel();
  const colors = useThemeColors();
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const itemsRef = useRef<Particle[]>([]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas || !enabled) return;

    const resize = () => {
      const dpr = getFxDpr();
      const w = Math.max(1, wrap.clientWidth);
      const h = Math.max(1, wrap.clientHeight);
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;

      if (itemsRef.current.length === 0) {
        itemsRef.current = Array.from({ length: count }, (_, i) => ({
          x: Math.random() * w,
          y: Math.random() * h,
          r: Math.random() * 1.9 + 0.9,
          vx: (Math.random() - 0.5) * 14,
          vy: -(Math.random() * 12 + 4),
          alpha: Math.random() * 0.45 + 0.25,
          useInfo: i % 2 === 1,
        }));
      }
    };

    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();
    return () => ro.disconnect();
  }, [enabled, count]);

  useFxFrameLoop(wrapRef, {
    active: enabled,
    maxFps: 30,
    onFrame: (_, dt) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = getFxDpr();
      const w = canvas.width / dpr;
      const h = canvas.height / dpr;
      const aRgb = colors.accentRgb;
      const iRgb = colors.infoRgb;
      const scale = colors.isDark ? (isVivid ? 1 : 0.65) : isVivid ? 0.72 : 0.45;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      for (const p of itemsRef.current) {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.y < -8) {
          p.y = h + 6;
          p.x = Math.random() * w;
        }
        if (p.x < -8) p.x = w + 6;
        if (p.x > w + 8) p.x = -6;
        const rgb = p.useInfo ? iRgb : aRgb;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${(p.alpha * scale).toFixed(3)})`;
        ctx.fill();
      }
      ctx.restore();
    },
  });

  if (!enabled) return null;

  return (
    <div ref={wrapRef} aria-hidden="true" className={`pointer-events-none absolute inset-0 overflow-hidden ${className}`}>
      <canvas ref={canvasRef} className="block h-full w-full" />
    </div>
  );
}
