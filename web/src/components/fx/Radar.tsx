/**
 * Adapted from React Bits — Radar (Canvas 2D lightweight version)
 * Source: https://reactbits.dev/backgrounds/radar
 * Sweeping radar ring while connecting; static danger rings when disconnected/error.
 */
import { useEffect, useRef } from 'react';
import { getFxDpr, useFxFrameLoop } from './useFxFrameLoop';
import { useFxLevel } from './useFxLevel';
import { useThemeColors } from './useThemeColors';

export default function Radar({
  state = 'scanning',
  size = 320,
  className = '',
}: {
  state?: 'scanning' | 'error';
  size?: number;
  className?: string;
}) {
  const { enabled } = useFxLevel();
  const colors = useThemeColors();
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const drawFrame = (angle: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = getFxDpr();
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    const cx = w / 2;
    const cy = h / 2;
    const maxR = Math.min(cx, cy) - 8;
    const rgb = state === 'error' ? colors.dangerRgb : colors.accentRgb;
    const cStr = (a: number) => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Concentric rings
    for (let i = 1; i <= 4; i++) {
      ctx.beginPath();
      ctx.arc(cx, cy, (maxR / 4) * i, 0, Math.PI * 2);
      ctx.strokeStyle = cStr(state === 'error' ? 0.18 - i * 0.025 : 0.2 - i * 0.03);
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // Subtle crosshairs
    ctx.beginPath();
    ctx.moveTo(cx - maxR, cy);
    ctx.lineTo(cx + maxR, cy);
    ctx.moveTo(cx, cy - maxR);
    ctx.lineTo(cx, cy + maxR);
    ctx.strokeStyle = cStr(0.08);
    ctx.stroke();

    // Sweeping arc only while scanning
    if (state === 'scanning' && enabled) {
      const wedge = Math.PI * 0.42;
      const steps = 14;
      for (let i = 0; i < steps; i++) {
        const a0 = angle - wedge * ((i + 1) / steps);
        const a1 = angle - wedge * (i / steps);
        const alpha = (1 - i / steps) * 0.2;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, maxR, a0, a1);
        ctx.closePath();
        ctx.fillStyle = cStr(alpha);
        ctx.fill();
      }
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(angle) * maxR, cy + Math.sin(angle) * maxR);
      ctx.strokeStyle = cStr(0.55);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    ctx.restore();
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = getFxDpr();
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    drawFrame(-Math.PI / 2);
  }, [size, state, enabled, colors.accentRgb, colors.dangerRgb]);

  useFxFrameLoop(wrapRef, {
    active: enabled && state === 'scanning',
    maxFps: 40,
    onFrame: (elapsed) => {
      drawFrame(elapsed * 1.45 - Math.PI / 2);
    },
  });

  if (!enabled && state === 'scanning') return null;

  return (
    <div
      ref={wrapRef}
      style={{ width: size, height: size }}
      aria-hidden="true"
      className={`pointer-events-none flex items-center justify-center ${className}`}
    >
      <canvas ref={canvasRef} style={{ width: size, height: size }} />
    </div>
  );
}
