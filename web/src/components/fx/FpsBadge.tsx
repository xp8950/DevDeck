import { useEffect, useRef } from 'react';

export default function FpsBadge() {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let raf = 0;
    let frames = 0;
    let last = performance.now();
    let hidden = document.hidden;

    const tick = (now: number) => {
      if (hidden) {
        raf = 0;
        return;
      }
      frames++;
      const elapsed = now - last;
      if (elapsed >= 600) {
        const fps = Math.round((frames * 1000) / elapsed);
        if (ref.current) {
          ref.current.textContent = `${fps} FPS`;
        }
        frames = 0;
        last = now;
      }
      raf = requestAnimationFrame(tick);
    };

    const onVis = () => {
      hidden = document.hidden;
      if (hidden) {
        // 页面隐藏瞬间立即取消挂起的动画帧请求
        if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
        return;
      }
      if (!raf) {
        frames = 0;
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };

    document.addEventListener('visibilitychange', onVis);
    if (!hidden) {
      raf = requestAnimationFrame(tick);
    }

    return () => {
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  return (
    <span
      ref={ref}
      title="实时前端渲染帧率"
      className="font-mono-code inline-flex h-8 shrink-0 items-center rounded-md border border-line bg-surface-2 px-2.5 text-xs font-medium leading-none tracking-tight text-fg-2"
    >
      -- FPS
    </span>
  );
}
