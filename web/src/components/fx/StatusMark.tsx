/** 五态形变状态指示器（待执行 / 运行中含可选进度弧 / 完成 / 失败 / 已取消）。 */
import { m } from 'motion/react';
import type { ReactNode } from 'react';
import { useFxLevel } from './useFxLevel';

export type StatusMarkStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

interface Props {
  status?: StatusMarkStatus;
  /** 兼容旧调用的简化状态映射。 */
  variant?: 'check' | 'error';
  /** 0~1 实测进度；未传则在 running 态展示旋转进度弧。 */
  progress?: number;
  size?: number;
  label?: ReactNode;
  className?: string;
}

const RING_R = 9;
const RING_C = 2 * Math.PI * RING_R;

const STATUS_TONE: Record<StatusMarkStatus, string> = {
  pending: 'text-fg-3',
  running: 'text-accent-fg',
  done: 'text-success-fg',
  failed: 'text-danger-fg',
  cancelled: 'text-fg-3',
};

export default function StatusMark({
  status,
  variant,
  progress,
  size = 18,
  label,
  className = '',
}: Props) {
  const { enabled } = useFxLevel();
  const resolved: StatusMarkStatus =
    status ?? (variant === 'error' ? 'failed' : variant === 'check' ? 'done' : 'pending');

  const clampedProgress =
    typeof progress === 'number' && Number.isFinite(progress)
      ? Math.min(1, Math.max(0, progress))
      : null;

  const isTerminal = resolved === 'done' || resolved === 'failed' || resolved === 'cancelled';

  const glyph = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`shrink-0 ${STATUS_TONE[resolved]} ${label ? '' : className}`}
    >
      {/* 外环基底：pending 为虚线环，running 为轨道环，终态为轻底填充环 */}
      {resolved === 'pending' && (
        <circle
          cx="12"
          cy="12"
          r={RING_R}
          strokeDasharray="3.2 3.2"
          opacity={0.75}
        />
      )}

      {resolved === 'running' && (
        <>
          <circle cx="12" cy="12" r={RING_R} opacity={0.2} />
          {clampedProgress !== null ? (
            <circle
              cx="12"
              cy="12"
              r={RING_R}
              transform="rotate(-90 12 12)"
              strokeDasharray={RING_C}
              strokeDashoffset={RING_C * (1 - clampedProgress)}
              style={{
                transition: enabled ? 'stroke-dashoffset 180ms var(--ease-out)' : undefined,
              }}
            />
          ) : (
            <g className={enabled ? 'origin-center animate-spin' : ''}>
              <circle
                cx="12"
                cy="12"
                r={RING_R}
                strokeDasharray={`${RING_C * 0.34} ${RING_C * 0.66}`}
                strokeDashoffset={0}
              />
            </g>
          )}
        </>
      )}

      {isTerminal && (
        <>
          <circle cx="12" cy="12" r={RING_R} fill="currentColor" fillOpacity={0.12} strokeOpacity={0.35} />
          {resolved === 'done' && (
            <m.path
              key="done"
              d="M8 12.4l2.7 2.8L16.3 9.2"
              strokeWidth={2.2}
              initial={enabled ? { pathLength: 0, opacity: 0 } : false}
              animate={{ pathLength: 1, opacity: 1 }}
              transition={{ duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}
            />
          )}
          {resolved === 'failed' && (
            <g key="failed">
              <m.path
                d="M9 9l6 6"
                strokeWidth={2.2}
                initial={enabled ? { pathLength: 0, opacity: 0 } : false}
                animate={{ pathLength: 1, opacity: 1 }}
                transition={{ duration: 0.2, ease: [0.2, 0.8, 0.2, 1] }}
              />
              <m.path
                d="M15 9l-6 6"
                strokeWidth={2.2}
                initial={enabled ? { pathLength: 0, opacity: 0 } : false}
                animate={{ pathLength: 1, opacity: 1 }}
                transition={{ duration: 0.2, delay: 0.1, ease: [0.2, 0.8, 0.2, 1] }}
              />
            </g>
          )}
          {resolved === 'cancelled' && (
            <m.path
              key="cancelled"
              d="M8.5 12h7"
              strokeWidth={2.2}
              initial={enabled ? { pathLength: 0, opacity: 0 } : false}
              animate={{ pathLength: 1, opacity: 1 }}
              transition={{ duration: 0.2, ease: [0.2, 0.8, 0.2, 1] }}
            />
          )}
        </>
      )}
    </svg>
  );

  if (!label) return glyph;

  return (
    <span className={`inline-flex items-center gap-1.5 ${className}`}>
      {glyph}
      <span className={`text-xs font-medium ${STATUS_TONE[resolved]}`}>{label}</span>
    </span>
  );
}
