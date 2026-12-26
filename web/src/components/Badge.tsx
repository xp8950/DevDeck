import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

interface Props {
  tone?: BadgeTone;
  dot?: boolean;
  pulse?: boolean;
  mono?: boolean;
  className?: string;
  children: ReactNode;
}

const TONE_CLASS: Record<BadgeTone, string> = {
  neutral: 'bg-sunken text-fg-2 ring-1 ring-inset ring-line',
  accent: 'bg-accent-soft text-accent-fg ring-1 ring-inset ring-accent-border',
  success: 'bg-success-soft text-success-fg ring-1 ring-inset ring-success-border',
  warning: 'bg-warning-soft text-warning-fg ring-1 ring-inset ring-warning-border',
  danger: 'bg-danger-soft text-danger-fg ring-1 ring-inset ring-danger-border',
  info: 'bg-info-soft text-info-fg ring-1 ring-inset ring-info-border',
};

const DOT_CLASS: Record<BadgeTone, string> = {
  neutral: 'bg-fg-3',
  accent: 'bg-accent',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  info: 'bg-info',
};

/** 统一徽标组件：高 22px、居中对齐中英文与数字及圆点（leading-none + shrink-0）。 */
export default function Badge({
  tone = 'neutral',
  dot = false,
  pulse = false,
  mono = false,
  className = '',
  children,
}: Props) {
  return (
    <span
      className={`inline-flex h-[22px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm px-2 text-caption font-medium leading-none align-middle ${TONE_CLASS[tone]} ${
        mono ? 'font-mono-code tabular-nums' : ''
      } ${className}`}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${DOT_CLASS[tone]} ${pulse ? 'dv-pulse' : ''}`}
        />
      )}
      <span className="inline-flex items-center leading-none">{children}</span>
    </span>
  );
}
