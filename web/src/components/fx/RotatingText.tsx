/** 垂直槽位轮播短句组件（页面隐藏时彻底停表，恢复可见时按流逝时间同步索引）。 */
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

    let timerId: number | null = null;
    let lastSwitchAt = Date.now();

    const stopTimer = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const startTimer = () => {
      if (document.hidden || timerId !== null) return;
      timerId = window.setInterval(() => {
        if (document.hidden) {
          stopTimer();
          return;
        }
        lastSwitchAt = Date.now();
        setIdx((cur) => (cur + 1) % texts.length);
      }, intervalMs);
    };

    const onVisibility = () => {
      if (document.hidden) {
        stopTimer();
        return;
      }
      const elapsed = Date.now() - lastSwitchAt;
      if (elapsed >= intervalMs) {
        const steps = Math.floor(elapsed / intervalMs);
        lastSwitchAt += steps * intervalMs;
        setIdx((cur) => (cur + steps) % texts.length);
      }
      startTimer();
    };

    startTimer();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, texts.length, intervalMs]);

  if (!enabled || texts.length <= 1) {
    return <span className={className}>{texts[0] ?? ''}</span>;
  }

  const safeIdx = idx % texts.length;

  return (
    <span className={`relative inline-flex h-[1.45em] overflow-hidden align-bottom ${className}`}>
      <AnimatePresence mode="wait" initial={false}>
        <m.span
          key={texts[safeIdx]}
          initial={{ y: '70%', opacity: 0 }}
          animate={{ y: '0%', opacity: 1 }}
          exit={{ y: '-70%', opacity: 0 }}
          transition={{ duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}
          className="inline-block whitespace-nowrap will-change-transform"
        >
          {texts[safeIdx]}
        </m.span>
      </AnimatePresence>
    </span>
  );
}
