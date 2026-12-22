import { useEffect, useRef } from 'react';
import { prefersReducedMotion } from '../../utils';

interface Spark {
  x: number;
  y: number;
  angle: number;
  start: number;
}

export default function ClickSpark() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (prefersReducedMotion()) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let sparks: Spark[] = [];
    let raf = 0;
    const duration = 380;
    const maxRadius = 26;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.max(1, Math.floor(window.innerWidth * dpr));
      canvas.height = Math.max(1, Math.floor(window.innerHeight * dpr));
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);

    const draw = (now: number) => {
      if (document.hidden) {
        sparks = [];
        raf = 0;
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
        return;
      }
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      sparks = sparks.filter((s, i) => {
        const p = (now - s.start) / duration;
        if (p >= 1) return false;
        const eased = 1 - Math.pow(1 - p, 3);
        const r1 = eased * maxRadius;
        const r2 = r1 + (1 - eased) * 10;
        const x1 = s.x + Math.cos(s.angle) * r1;
        const y1 = s.y + Math.sin(s.angle) * r1;
        const x2 = s.x + Math.cos(s.angle) * r2;
        const y2 = s.y + Math.sin(s.angle) * r2;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.strokeStyle = i % 2 === 0 ? `rgba(37, 99, 235, ${(1 - p) * 0.72})` : `rgba(14, 165, 233, ${(1 - p) * 0.6})`;
        ctx.lineWidth = 1.6 * (1 - p * 0.45);
        ctx.lineCap = 'square';
        ctx.stroke();
        return true;
      });
      if (sparks.length > 0) {
        raf = requestAnimationFrame(draw);
      } else {
        raf = 0;
      }
    };

    const onClick = (e: MouseEvent) => {
      if (e.detail === 0) return;
      const now = performance.now();
      const count = 8;
      for (let i = 0; i < count; i++) {
        sparks.push({
          x: e.clientX,
          y: e.clientY,
          angle: (Math.PI * 2 * i) / count,
          start: now,
        });
      }
      if (sparks.length > 48) sparks = sparks.slice(-48);
      if (!raf) raf = requestAnimationFrame(draw);
    };
    window.addEventListener('click', onClick, true);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      window.removeEventListener('click', onClick, true);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-[9999]"
      aria-hidden="true"
    />
  );
}
