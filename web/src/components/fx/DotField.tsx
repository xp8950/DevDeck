/**
 * Adapted from React Bits — Dot Field (Micro / Empty State Halo)
 * Source: https://reactbits.dev/backgrounds/dot-grid
 * Static subtle dot cluster around empty-state icons that gently drifts toward cursor on hover.
 */
import { useRef, useState, type ReactNode } from 'react';
import { useFxLevel } from './useFxLevel';

const DOTS: ReadonlyArray<{ x: number; y: number; r: number; o: number }> = [
  { x: 18, y: 12, r: 1.5, o: 0.35 },
  { x: 48, y: 6, r: 1.5, o: 0.45 },
  { x: 78, y: 14, r: 1.5, o: 0.35 },
  { x: 8, y: 40, r: 1.4, o: 0.3 },
  { x: 88, y: 42, r: 1.4, o: 0.3 },
  { x: 14, y: 70, r: 1.5, o: 0.35 },
  { x: 48, y: 80, r: 1.5, o: 0.45 },
  { x: 82, y: 68, r: 1.5, o: 0.35 },
  { x: 28, y: 24, r: 1.1, o: 0.22 },
  { x: 68, y: 24, r: 1.1, o: 0.22 },
  { x: 28, y: 62, r: 1.1, o: 0.22 },
  { x: 68, y: 62, r: 1.1, o: 0.22 },
];

export default function DotField({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  const { enabled } = useFxLevel();
  const ref = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

  return (
    <div
      ref={ref}
      onPointerMove={
        enabled
          ? (e) => {
              if (e.pointerType !== 'mouse' || !ref.current) return;
              const rect = ref.current.getBoundingClientRect();
              const dx = ((e.clientX - (rect.left + rect.width / 2)) / rect.width) * 8;
              const dy = ((e.clientY - (rect.top + rect.height / 2)) / rect.height) * 8;
              setOffset({ x: dx, y: dy });
            }
          : undefined
      }
      onPointerLeave={enabled ? () => setOffset({ x: 0, y: 0 }) : undefined}
      className={`relative inline-flex h-[88px] w-[96px] items-center justify-center ${className}`}
    >
      <svg
        viewBox="0 0 96 88"
        aria-hidden="true"
        style={
          enabled
            ? {
                transform: `translate3d(${offset.x.toFixed(1)}px, ${offset.y.toFixed(1)}px, 0)`,
                transition: 'transform 220ms var(--ease-out)',
              }
            : undefined
        }
        className="pointer-events-none absolute inset-0 h-full w-full text-accent-fg"
      >
        {DOTS.map((d, i) => (
          <circle key={i} cx={d.x} cy={d.y} r={d.r} fill="currentColor" opacity={d.o} />
        ))}
      </svg>
      <div className="relative z-10">{children}</div>
    </div>
  );
}
