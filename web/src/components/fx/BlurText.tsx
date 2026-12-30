/** 挂载时播放一次的模糊渐显文字（入场完成后收敛为单节点普通文本，释放逐字滤镜与合成层）。 */
import { useEffect, useMemo, useState } from 'react';
import { m } from 'motion/react';
import { useFxLevel } from './useFxLevel';

interface Props {
  text: string;
  className?: string;
  delayMs?: number;
  byChar?: boolean;
}

export default function BlurText({
  text,
  className = '',
  delayMs = 0,
  byChar = false,
}: Props) {
  const { enabled } = useFxLevel();
  const [settledText, setSettledText] = useState<string | null>(null);

  const tokens = useMemo(() => (byChar ? Array.from(text) : text.split(/(\s+)/)), [byChar, text]);
  const lastAnimIdx = useMemo(() => {
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (!/^\s+$/.test(tokens[i])) return i;
    }
    return -1;
  }, [tokens]);

  const settled = settledText === text;

  useEffect(() => {
    if (!enabled || settled || lastAnimIdx < 0) return;
    if (typeof document !== 'undefined' && document.hidden) {
      setSettledText(text);
      return;
    }
    const totalMs = delayMs + Math.min(lastAnimIdx, 10) * 45 + 480;
    const timer = window.setTimeout(() => {
      setSettledText(text);
    }, totalMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, enabled, lastAnimIdx, settled, text]);

  if (!enabled || settled || lastAnimIdx < 0) {
    return <span className={className}>{text}</span>;
  }

  return (
    <span className={`inline-flex flex-wrap items-baseline ${className}`}>
      {tokens.map((tok, idx) => {
        if (/^\s+$/.test(tok)) {
          return (
            <span key={idx} aria-hidden="true">
              &nbsp;
            </span>
          );
        }
        return (
          <m.span
            key={`${tok}-${idx}`}
            initial={{ opacity: 0, filter: 'blur(6px)', y: 6 }}
            animate={{ opacity: 1, filter: 'blur(0px)', y: 0 }}
            transition={{
              duration: 0.42,
              delay: delayMs / 1000 + Math.min(idx, 10) * 0.045,
              ease: [0.2, 0.8, 0.2, 1],
            }}
            onAnimationComplete={idx === lastAnimIdx ? () => setSettledText(text) : undefined}
            className="inline-block will-change-transform"
          >
            {tok}
          </m.span>
        );
      })}
    </span>
  );
}
