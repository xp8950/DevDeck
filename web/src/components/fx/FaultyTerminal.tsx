/**
 * Adapted from React Bits — Faulty Terminal / Letter Glitch (Canvas 2D lightweight)
 * Source: https://reactbits.dev/backgrounds/faulty-terminal
 *         https://reactbits.dev/backgrounds/letter-glitch
 * Ultra-subtle monospace matrix backdrop for the empty SSH terminal drawer state.
 */
import { useEffect, useRef } from 'react';
import { getFxDpr, useFxFrameLoop } from './useFxFrameLoop';
import { useFxLevel } from './useFxLevel';
import { useThemeColors } from './useThemeColors';

const GLYPHS = '0123456789abcdef:/$_->#%';

export default function FaultyTerminal({ className = '' }: { className?: string }) {
  const { enabled } = useFxLevel();
  const colors = useThemeColors();
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cellsRef = useRef<Array<{ ch: string; a: number; targetA: number }>>([]);
  const gridRef = useRef<{ cols: number; rows: number; cellW: number; cellH: number }>({
    cols: 0,
    rows: 0,
    cellW: 24,
    cellH: 22,
  });

  const paint = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = getFxDpr();
    const { cols, rows, cellW, cellH } = gridRef.current;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    const g = colors.termGreenRgb;
    const m = colors.termMutedRgb;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = '12px "JetBrains Mono", "Cascadia Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const cells = cellsRef.current;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const cell = cells[idx];
        if (!cell) continue;
        const rgb = cell.a > 0.52 ? g : m;
        ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${cell.a.toFixed(3)})`;
        ctx.fillText(cell.ch, c * cellW + cellW / 2, r * cellH + cellH / 2);
      }
    }
    ctx.restore();
  };

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas || !enabled) return;

    const setup = () => {
      const dpr = getFxDpr();
      const w = Math.max(1, wrap.clientWidth);
      const h = Math.max(1, wrap.clientHeight);
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;

      const cellW = 26;
      const cellH = 22;
      const cols = Math.ceil(w / cellW);
      const rows = Math.ceil(h / cellH);
      gridRef.current = { cols, rows, cellW, cellH };
      const total = cols * rows;
      cellsRef.current = Array.from({ length: total }, () => {
        const base = Math.random() * 0.45 + 0.08;
        return {
          ch: GLYPHS[Math.floor(Math.random() * GLYPHS.length)],
          a: base,
          targetA: base,
        };
      });
      paint();
    };

    const ro = new ResizeObserver(setup);
    ro.observe(wrap);
    setup();
    return () => ro.disconnect();
  }, [enabled, colors.termGreenRgb, colors.termMutedRgb]);

  useFxFrameLoop(wrapRef, {
    active: enabled,
    maxFps: 10,
    onFrame: () => {
      const cells = cellsRef.current;
      if (cells.length === 0) return;
      const flips = Math.max(4, Math.floor(cells.length * 0.04));
      for (let i = 0; i < flips; i++) {
        const idx = Math.floor(Math.random() * cells.length);
        const c = cells[idx];
        c.ch = GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
        c.targetA = Math.random() > 0.88 ? 0.72 : Math.random() * 0.36 + 0.06;
      }
      for (let i = 0; i < cells.length; i++) {
        cells[i].a += (cells[i].targetA - cells[i].a) * 0.25;
      }
      paint();
    },
  });

  if (!enabled) return null;

  return (
    <div
      ref={wrapRef}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 overflow-hidden opacity-[0.18] ${className}`}
    >
      <canvas ref={canvasRef} className="block h-full w-full" />
    </div>
  );
}
