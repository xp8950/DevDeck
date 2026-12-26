/**
 * Adapted from React Bits — Blur Text
 * Source: https://reactbits.dev/text-animations/blur-text
 * Word/segment blur-to-sharp entrance played once on mount.
 */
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
  if (!enabled) {
    return <span className={className}>{text}</span>;
  }

  const tokens = byChar ? Array.from(text) : text.split(/(\s+)/);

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
            className="inline-block will-change-transform"
          >
            {tok}
          </m.span>
        );
      })}
    </span>
  );
}
