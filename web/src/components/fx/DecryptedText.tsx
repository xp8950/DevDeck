import { useCallback, useEffect, useRef, useState } from 'react';
import { useFxLevel } from './useFxLevel';

const GLYPHS = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ#/_';

interface Props {
  text: string;
  className?: string;
  durationMs?: number;
  animateOnHover?: boolean;
}

/** 挂载或悬停时播放一次的字符解码动画（遵循特效开关，~32ms 步进节流，页面隐藏时立即中止）。 */
export default function DecryptedText({
  text,
  className = '',
  durationMs = 260,
  animateOnHover = false,
}: Props) {
  const { enabled } = useFxLevel();
  const [display, setDisplay] = useState(text);
  const rafRef = useRef(0);

  const cancelDecode = useCallback(() => {
    if (rafRef.current !== 0) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  }, []);

  const runDecode = useCallback(() => {
    cancelDecode();
    if (!enabled || (typeof document !== 'undefined' && document.hidden)) {
      setDisplay(text);
      return;
    }

    const start = performance.now();
    const len = text.length;
    let lastStepTs = 0;

    const tick = (now: number) => {
      if (typeof document !== 'undefined' && document.hidden) {
        rafRef.current = 0;
        setDisplay(text);
        return;
      }

      const p = Math.min(1, (now - start) / Math.max(1, durationMs));
      if (p >= 1) {
        rafRef.current = 0;
        setDisplay(text);
        return;
      }

      if (lastStepTs > 0 && now - lastStepTs < 32) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }
      lastStepTs = now;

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
  }, [cancelDecode, durationMs, enabled, text]);

  useEffect(() => {
    if (!enabled) {
      cancelDecode();
      setDisplay(text);
      return;
    }

    runDecode();

    const onVisibility = () => {
      if (document.hidden && rafRef.current !== 0) {
        cancelDecode();
        setDisplay(text);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelDecode();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [cancelDecode, enabled, runDecode, text]);

  if (!enabled) {
    return <span className={className}>{text}</span>;
  }

  return (
    <span
      className={className}
      onMouseEnter={animateOnHover ? runDecode : undefined}
    >
      {display}
    </span>
  );
}
