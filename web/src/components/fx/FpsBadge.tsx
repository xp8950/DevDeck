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
      if (!hidden && !raf) {
        frames = 0;
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    raf = requestAnimationFrame(tick);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  return (
    <span
      ref={ref}
      title="实时前端渲染帧率"
      className="font-mono-code hidden shrink-0 items-center rounded-[6px] border border-[#D4E2F4] bg-[#F4F8FF] px-1.5 py-0.5 text-[11px] font-semibold tracking-tight text-slate-600 sm:inline-flex"
    >
      -- FPS
    </span>
  );
}
