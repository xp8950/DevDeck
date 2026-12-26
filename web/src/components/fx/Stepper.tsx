import { Check } from 'lucide-react';
import { useFxLevel } from './useFxLevel';

export interface StepItem {
  id: string;
  label: string;
}

interface Props {
  steps: readonly StepItem[];
  activeIndex: number;
  onSelect?: (index: number) => void;
  className?: string;
}

/**
 * React Bits Stepper（弹性进度条步骤指示器）：
 * - 平滑填充连接轨道，支持点击任意步骤快速跳转分区
 */
export default function Stepper({ steps, activeIndex, onSelect, className = '' }: Props) {
  const { enabled } = useFxLevel();
  const maxIdx = Math.max(1, steps.length - 1);
  const pct = Math.min(100, Math.max(0, (activeIndex / maxIdx) * 100));

  return (
    <div className={`relative flex items-center justify-between gap-2 ${className}`} role="tablist">
      {/* 轨道背景与进度填充 */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-4 right-4 top-3.5 h-[2px] overflow-hidden rounded-full bg-line"
      >
        <div
          className={`h-full origin-left rounded-full bg-accent ${
            enabled ? 'transition-transform duration-300 ease-[var(--ease-spring)]' : ''
          }`}
          style={{ transform: `scaleX(${pct / 100})` }}
        />
      </div>

      {steps.map((step, idx) => {
        const done = idx < activeIndex;
        const active = idx === activeIndex;
        return (
          <button
            key={step.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onSelect?.(idx)}
            className="group relative z-10 flex flex-col items-center gap-1.5 px-1 text-center focus-visible:outline-none"
          >
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-full border text-caption font-semibold leading-none transition-all duration-200 ${
                active
                  ? 'border-accent-solid bg-accent-solid text-white shadow-xs ring-4 ring-accent-soft'
                  : done
                    ? 'border-accent-border bg-accent-soft text-accent-fg'
                    : 'border-line-strong bg-surface text-fg-3 group-hover:border-accent-border group-hover:text-fg'
              }`}
            >
              {done ? <Check className="h-3.5 w-3.5" /> : idx + 1}
            </span>
            <span
              className={`whitespace-nowrap text-caption font-medium leading-none transition-colors ${
                active ? 'text-fg' : done ? 'text-fg-2' : 'text-fg-3 group-hover:text-fg-2'
              }`}
            >
              {step.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}
