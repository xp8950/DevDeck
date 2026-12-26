/**
 * Adapted from React Bits — Rotating Text
 * Source: https://reactbits.dev/text-animations/rotating-text
 * Smooth vertical slot ticker cycling concise product highlights.
 */
import { useEffect, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { useFxLevel } from './useFxLevel';

export default function RotatingText({
  texts,
  intervalMs = 2800,
  className = '',
}: {
  texts: ReadonlyArray<string>;
  intervalMs?: number;
  className?: string;
}) {
  const { enabled } = useFxLevel();
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    if (!enabled || texts.length <= 1) return;
    const id = window.setInterval(() => {
      if (!document.hidden) {
        setIdx((cur) => (cur + 1) % texts.length);
      }
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [enabled, texts.length, intervalMs]);

  if (!enabled || texts.length <= 1) {
    return <span className={className}>{texts[0] ?? ''}</span>;
  }

  return (
    <span className={`relative inline-flex h-[1.45em] overflow-hidden align-bottom ${className}`}>
      <AnimatePresence mode="wait" initial={false}>
        <m.span
          key={texts[idx]}
          initial={{ y: '70%', opacity: 0 }}
          animate={{ y: '0%', opacity: 1 }}
          exit={{ y: '-70%', opacity: 0 }}
          transition={{ duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}
          className="inline-block whitespace-nowrap will-change-transform"
        >
          {texts[idx]}
        </m.span>
      </AnimatePresence>
    </span>
  );
}
