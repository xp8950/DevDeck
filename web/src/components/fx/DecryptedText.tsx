import { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '../../utils';

const GLYPHS = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ#/_';

interface Props {
  text: string;
  className?: string;
  durationMs?: number;
  animateOnHover?: boolean;
}

/**
 * 借鉴 React Bits 的 DecryptedText：挂载（或悬停）时播放一次短促解码定格动画，
 * 完成后立即停止 rAF 循环（零常驻 CPU 开销，尊重系统减弱动态效果偏好）。
 */
export default function DecryptedText({
  text,
  className = '',
  durationMs = 260,
  animateOnHover = false,
}: Props) {
  const [display, setDisplay] = useState(text);
  const rafRef = useRef(0);

  const runDecode = () => {
    if (prefersReducedMotion()) {
      setDisplay(text);
      return;
    }
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    const start = performance.now();
    const len = text.length;
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / durationMs);
      if (p >= 1) {
        rafRef.current = 0;
        setDisplay(text);
        return;
      }
      const locked = Math.floor(p * len);
      let next = '';
      for (let i = 0; i < len; i++) {
        const ch = text[i];
        if (i < locked || ch === ' ' || ch === '.' || ch === '-' || ch === ':') {
          next += ch;
        } else {
          next += GLYPHS[(i * 7 + Math.floor(now / 32)) % GLYPHS.length];
        }
      }
      setDisplay(next);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  useEffect(() => {
    runDecode();
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [text]);

  return (
    <span
      className={className}
      onMouseEnter={animateOnHover ? runDecode : undefined}
    >
      {display}
    </span>
  );
}
