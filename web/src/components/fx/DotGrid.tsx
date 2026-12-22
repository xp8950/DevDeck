import { useEffect, useRef } from 'react';
import { prefersReducedMotion } from '../../utils';

interface Props {
  className?: string;
  gap?: number;
  baseColor?: string;
  activeRGB?: [number, number, number];
  proximity?: number;
}

interface Ripple {
  x: number;
  y: number;
  radius: number;
  strength: number;
}

const MAX_RIPPLES = 4;
const SPRING_K = 0.085;
const DAMPING = 0.78;
const SETTLE_EPS = 0.03;
const DEFAULT_ACTIVE_RGB: [number, number, number] = [37, 99, 235];

/**
 * 借鉴 React Bits 的交互式蓝图 DotGrid（纯 Canvas 2D + TypedArray）。
 * 当所有弹簧静止且无活跃波纹时，自动休眠动画循环。
 */
export default function DotGrid({
  className = '',
  gap = 28,
  baseColor = 'rgba(37, 99, 235, 0.16)',
  activeRGB = DEFAULT_ACTIVE_RGB,
  proximity = 148,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    const reduced = prefersReducedMotion();
    let width = 0;
    let height = 0;
    let activeDpr = 1;
    let left = 0;
    let top = 0;
    let cols = 0;
    let rows = 0;
    let count = 0;
    let ox = new Float32Array(0);
    let oy = new Float32Array(0);
    let px = new Float32Array(0);
    let py = new Float32Array(0);
    let vx = new Float32Array(0);
    let vy = new Float32Array(0);
    let isMajor = new Uint8Array(0);

    let mouseX = -9999;
    let mouseY = -9999;
    let ripples: Ripple[] = [];
    let raf = 0;
    let hidden = document.hidden;
    const proxSq = proximity * proximity;
    const [ar, ag, ab] = activeRGB;

    const rebuildGrid = () => {
      const rect = canvas.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      left = rect.left;
      top = rect.top;
      if (width <= 0 || height <= 0) {
        count = 0;
        return;
      }
      activeDpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(width * activeDpr));
      canvas.height = Math.max(1, Math.round(height * activeDpr));
      ctx.setTransform(activeDpr, 0, 0, activeDpr, 0, 0);

      // 将外圈点阵严格内缩在画布边界内，避免分数 DPR 下边缘点被裁切或残留。
      const pad = 12;
      const innerW = Math.max(0, width - pad * 2);
      const innerH = Math.max(0, height - pad * 2);
      cols = Math.max(1, Math.floor(innerW / gap) + 1);
      rows = Math.max(1, Math.floor(innerH / gap) + 1);
      count = cols * rows;
      ox = new Float32Array(count);
      oy = new Float32Array(count);
      px = new Float32Array(count);
      py = new Float32Array(count);
      vx = new Float32Array(count);
      vy = new Float32Array(count);
      isMajor = new Uint8Array(count);

      const startX = (width - (cols - 1) * gap) * 0.5;
      const startY = (height - (rows - 1) * gap) * 0.5;
      let i = 0;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = startX + c * gap;
          const y = startY + r * gap;
          ox[i] = x;
          oy[i] = y;
          px[i] = x;
          py[i] = y;
          isMajor[i] = r % 4 === 0 && c % 4 === 0 ? 1 : 0;
          i++;
        }
      }
    };

    const ensureSynced = () => {
      const rect = canvas.getBoundingClientRect();
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      const needW = Math.max(1, Math.round(rect.width * nextDpr));
      const needH = Math.max(1, Math.round(rect.height * nextDpr));
      if (
        Math.abs(rect.width - width) > 0.5 ||
        Math.abs(rect.height - height) > 0.5 ||
        Math.abs(nextDpr - activeDpr) > 0.01 ||
        canvas.width !== needW ||
        canvas.height !== needH
      ) {
        rebuildGrid();
      } else {
        left = rect.left;
        top = rect.top;
      }
    };

    const drawFrame = (): boolean => {
      ensureSynced();
      if (width <= 0 || height <= 0) return false;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(activeDpr, 0, 0, activeDpr, 0, 0);
      let activeMotion = false;

      // 推进点击波纹扩散
      if (ripples.length > 0) {
        activeMotion = true;
        const nextRipples: Ripple[] = [];
        for (const rp of ripples) {
          rp.radius += 11;
          rp.strength *= 0.945;
          if (rp.strength > 0.04 && rp.radius < Math.max(width, height) * 1.15) {
            nextRipples.push(rp);
            ctx.beginPath();
            ctx.arc(rp.x, rp.y, rp.radius, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(${ar},${ag},${ab},${(rp.strength * 0.24).toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        }
        ripples = nextRipples;
      }

      // 先推进所有节点的物理状态，再按填充/描边分批绘制
      for (let i = 0; i < count; i++) {
        let fx = (ox[i] - px[i]) * SPRING_K;
        let fy = (oy[i] - py[i]) * SPRING_K;

        if (!reduced) {
          const mdx = px[i] - mouseX;
          const mdy = py[i] - mouseY;
          const dSq = mdx * mdx + mdy * mdy;
          if (dSq > 1 && dSq < proxSq) {
            const dist = Math.sqrt(dSq);
            const push = (1 - dist / proximity) * 2.1;
            fx += (mdx / dist) * push;
            fy += (mdy / dist) * push;
          }
          for (const rp of ripples) {
            const rdx = px[i] - rp.x;
            const rdy = py[i] - rp.y;
            const rDist = Math.sqrt(rdx * rdx + rdy * rdy);
            const band = Math.abs(rDist - rp.radius);
            if (band < 34 && rDist > 1) {
              const wave = (1 - band / 34) * rp.strength * 4.2;
              fx += (rdx / rDist) * wave;
              fy += (rdy / rDist) * wave;
            }
          }
        }

        vx[i] = (vx[i] + fx) * DAMPING;
        vy[i] = (vy[i] + fy) * DAMPING;
        px[i] += vx[i];
        py[i] += vy[i];

        const disp = Math.abs(px[i] - ox[i]) + Math.abs(py[i] - oy[i]);
        const spd = Math.abs(vx[i]) + Math.abs(vy[i]);
        if (disp > SETTLE_EPS || spd > SETTLE_EPS) {
          activeMotion = true;
        } else {
          px[i] = ox[i];
          py[i] = oy[i];
          vx[i] = 0;
          vy[i] = 0;
        }
      }

      // 第一遍：绘制基础圆点（仅填充，无冗余描边）
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        if (isMajor[i]) continue;
        ctx.moveTo(px[i] + 1.35, py[i]);
        ctx.arc(px[i], py[i], 1.35, 0, Math.PI * 2);
      }
      ctx.fillStyle = baseColor;
      ctx.fill();

      // 第二遍：绘制主坐标「+」对位刻度（仅描边）
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        if (!isMajor[i]) continue;
        const cx = px[i];
        const cy = py[i];
        ctx.moveTo(cx - 3.5, cy);
        ctx.lineTo(cx + 3.5, cy);
        ctx.moveTo(cx, cy - 3.5);
        ctx.lineTo(cx, cy + 3.5);
      }
      ctx.strokeStyle = 'rgba(37, 99, 235, 0.2)';
      ctx.lineWidth = 1;
      ctx.stroke();

      // 高亮遍：绘制指针附近或受波纹偏移的激活圆点
      if (!reduced) {
        for (let i = 0; i < count; i++) {
          const mdx = px[i] - mouseX;
          const mdy = py[i] - mouseY;
          const dSq = mdx * mdx + mdy * mdy;
          const disp = Math.hypot(px[i] - ox[i], py[i] - oy[i]);
          let heat = 0;
          if (dSq < proxSq) {
            heat = 1 - Math.sqrt(dSq) / proximity;
          }
          if (disp > 0.6) {
            heat = Math.max(heat, Math.min(1, disp / 14));
          }
          if (heat > 0.08) {
            const alpha = Math.min(0.88, heat * 0.85);
            const r = 1.4 + heat * 1.45;
            ctx.fillStyle = `rgba(${ar},${ag},${ab},${alpha.toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(px[i], py[i], r, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      return activeMotion;
    };

    const tick = () => {
      if (hidden) {
        raf = 0;
        return;
      }
      const keepGoing = drawFrame();
      if (keepGoing) {
        raf = requestAnimationFrame(tick);
      } else {
        raf = 0;
      }
    };

    const wake = () => {
      if (!reduced && !hidden && !raf) {
        raf = requestAnimationFrame(tick);
      }
    };

    rebuildGrid();
    drawFrame();

    const ro = new ResizeObserver(() => {
      rebuildGrid();
      drawFrame();
      wake();
    });
    ro.observe(canvas);

    if (reduced) {
      return () => ro.disconnect();
    }

    let syncRaf = 0;
    const updateOffset = () => {
      if (syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        ensureSynced();
        drawFrame();
      });
    };
    const onMove = (e: MouseEvent) => {
      mouseX = e.clientX - left;
      mouseY = e.clientY - top;
      wake();
    };
    const onLeave = () => {
      mouseX = -9999;
      mouseY = -9999;
      wake();
    };
    const onDown = (e: MouseEvent) => {
      ensureSynced();
      const x = e.clientX - left;
      const y = e.clientY - top;
      if (x < 0 || y < 0 || x > width || y > height) return;
      ripples.push({ x, y, radius: 4, strength: 1 });
      if (ripples.length > MAX_RIPPLES) ripples.shift();
      wake();
    };
    const onVis = () => {
      hidden = document.hidden;
      if (!hidden) wake();
    };

    window.addEventListener('mousemove', onMove, { passive: true });
    window.addEventListener('mouseleave', onLeave);
    window.addEventListener('mousedown', onDown, { passive: true });
    window.addEventListener('scroll', updateOffset, { passive: true, capture: true });
    window.addEventListener('resize', updateOffset, { passive: true });
    document.addEventListener('visibilitychange', onVis);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (syncRaf) cancelAnimationFrame(syncRaf);
      ro.disconnect();
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseleave', onLeave);
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('scroll', updateOffset, true);
      window.removeEventListener('resize', updateOffset);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [gap, baseColor, activeRGB, proximity]);

  return (
    <canvas
      ref={canvasRef}
      className={`pointer-events-none block h-full w-full ${className}`}
      aria-hidden="true"
    />
  );
}
