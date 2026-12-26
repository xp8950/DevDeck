/**
 * Adapted from React Bits — Status Mark (Micro)
 * Source: https://reactbits.dev/micro/status-mark
 * One-shot SVG stroke-draw indicator for success check or error X.
 */
import { m } from 'motion/react';
import { useFxLevel } from './useFxLevel';

export default function StatusMark({
  variant,
  className = 'h-5 w-5',
}: {
  variant: 'check' | 'error';
  className?: string;
}) {
  const { enabled } = useFxLevel();
  const isError = variant === 'error';

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {isError ? (
        <>
          <m.path
            d="M7 7l10 10"
            initial={enabled ? { pathLength: 0, opacity: 0 } : false}
            animate={{ pathLength: 1, opacity: 1 }}
            transition={{ duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}
          />
          <m.path
            d="M17 7L7 17"
            initial={enabled ? { pathLength: 0, opacity: 0 } : false}
            animate={{ pathLength: 1, opacity: 1 }}
            transition={{ duration: 0.28, delay: 0.14, ease: [0.2, 0.8, 0.2, 1] }}
          />
        </>
      ) : (
        <m.path
          d="M5 12.5l4.5 4.5L19 7.5"
          initial={enabled ? { pathLength: 0, opacity: 0 } : false}
          animate={{ pathLength: 1, opacity: 1 }}
          transition={{ duration: 0.34, ease: [0.2, 0.8, 0.2, 1] }}
        />
      )}
    </svg>
  );
}
