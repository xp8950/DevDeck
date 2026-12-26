/**
 * Adapted from React Bits — Gradient Text
 * Source: https://reactbits.dev/text-animations/gradient-text
 * Token-driven static gradient (for hero hostname) or slow flowing gradient (for AI CTA).
 */
import type { ReactNode } from 'react';

export default function GradientText({
  children,
  variant = 'ai',
  className = '',
}: {
  children: ReactNode;
  variant?: 'ai' | 'subtle';
  className?: string;
}) {
  return (
    <span
      className={`${
        variant === 'ai' ? 'dv-gradient-text-ai' : 'dv-gradient-text-static'
      } ${className}`}
    >
      {children}
    </span>
  );
}
