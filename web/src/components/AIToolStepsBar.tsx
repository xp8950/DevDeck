/**
 * Adapted from React Bits — Agent Relay + Call Chip (Micro)
 * Source: https://reactbits.dev/micro/agent-relay · https://reactbits.dev/micro/call-chip
 * Visualizes AI tool-calling steps as a Router → Call Chip node flow with live timer progress wash.
 */
import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, GitFork, Loader2, Wrench, XCircle } from 'lucide-react';
import type { AIToolStep } from '../types';
import SignalOrb from './fx/SignalOrb';
import { useFxLevel } from './fx/useFxLevel';

interface Props {
  steps?: AIToolStep[];
  compact?: boolean;
}

function CallChipNode({ step }: { step: AIToolStep }) {
  const { enabled } = useFxLevel();
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (!step.running) return;
    const t0 = performance.now();
    const timer = window.setInterval(() => {
      setElapsedMs(Math.round(performance.now() - t0));
    }, 80);
    return () => window.clearInterval(timer);
  }, [step.running, step.callId]);

  // 预期 2.5s 内渐进推进至 90%，完成后 100% 绿晕收口；失败微抖标红/琥珀
  const fillPct = step.running
    ? Math.min(90, (elapsedMs / 2500) * 90)
    : 100;

  const borderCls = step.running
    ? 'border-accent-border bg-surface'
    : step.ok
      ? 'border-success-border bg-surface'
      : 'border-danger-border bg-surface';

  const washCls = step.running
    ? 'bg-accent-soft'
    : step.ok
      ? 'bg-success-soft'
      : 'bg-danger-soft';

  return (
    <div
      className={`relative flex items-center justify-between gap-2 overflow-hidden rounded-md border px-2.5 py-1.5 shadow-xs ${borderCls} ${
        !step.running && !step.ok && enabled ? 'dv-call-chip-err' : ''
      }`}
    >
      {/* Call Chip 实时进度填色层 */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-y-0 left-0 origin-left transition-transform duration-150 ${washCls}`}
        style={{
          width: '100%',
          opacity: step.running ? 0.9 : 0.45,
          transform: `scaleX(${fillPct / 100})`,
        }}
      />

      <div className="relative z-10 flex min-w-0 items-center gap-1.5">
        {step.running ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent-fg" />
        ) : step.ok ? (
          <CheckCircle2 className="h-3 w-3 shrink-0 text-success-fg" />
        ) : (
          <XCircle className="h-3 w-3 shrink-0 text-danger-fg" />
        )}
        <div className="min-w-0 truncate">
          <span className="font-medium text-fg">{step.label}</span>
          {step.summary && <span className="ml-1.5 text-fg-3">{step.summary}</span>}
        </div>
      </div>

      <span className="font-mono-code relative z-10 shrink-0 text-caption leading-none tabular-nums text-fg-3">
        {step.running
          ? `${elapsedMs}ms`
          : typeof step.durationMs === 'number' && step.durationMs >= 0
            ? `${step.durationMs}ms`
            : ''}
      </span>
    </div>
  );
}

export default function AIToolStepsBar({ steps, compact = false }: Props) {
  const { enabled } = useFxLevel();
  const [expanded, setExpanded] = useState(false);

  if (!steps || steps.length === 0) {
    return null;
  }

  const runningStep = steps.find((s) => s.running);
  const doneCount = steps.filter((s) => !s.running).length;
  const previewLabels = steps
    .slice(0, compact ? 1 : 2)
    .map((s) => s.label.replace(/\s*\([^)]*\)\s*$/, ''))
    .join(' · ');

  return (
    <div className="border-b border-line bg-surface-2 text-xs text-fg-2">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`flex w-full items-center justify-between gap-2 text-left transition hover:bg-surface ${
          compact ? 'px-3 py-1.5' : 'px-4 py-1.5'
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {runningStep ? (
            <SignalOrb tone="accent" size="xs" />
          ) : (
            <Wrench className="h-3 w-3 shrink-0 text-fg-3" />
          )}
          <span className="shrink-0 font-medium text-fg">
            {runningStep
              ? `正在${runningStep.label}…`
              : `已自动核查 ${doneCount} 项实时证据`}
          </span>
          {!runningStep && previewLabels && (
            <span className="truncate text-fg-3">
              （{previewLabels}
              {steps.length > (compact ? 1 : 2) ? ' 等' : ''}）
            </span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-accent-fg">
          <span>{expanded ? '收起' : '链路'}</span>
          {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        </span>
      </button>

      {/* Agent Relay 流程图：Router → SVG 流动贝塞尔连线 → Call Chip 节点 */}
      {expanded && (
        <div
          className={`border-t border-line bg-sunken/70 py-2.5 ${
            compact ? 'px-3' : 'px-4'
          }`}
        >
          <div className="flex items-center gap-0">
            <div className="flex shrink-0 items-center gap-1.5 rounded-md border border-accent-border bg-surface px-2 py-1.5 shadow-xs">
              <GitFork className="h-3 w-3 text-accent-fg" />
              {!compact && <span className="font-mono-code text-caption font-semibold text-fg">Router</span>}
            </div>

            <div className="relative min-w-0 flex-1 pl-6">
              <svg
                aria-hidden="true"
                viewBox={`0 0 24 ${Math.max(1, steps.length) * 38}`}
                preserveAspectRatio="none"
                className="pointer-events-none absolute bottom-0 left-0 top-0 h-full w-6"
              >
                {steps.map((st, idx) => {
                  const total = steps.length;
                  const y0 = (total * 38) / 2;
                  const y1 = idx * 38 + 19;
                  const stroke = st.running
                    ? 'var(--accent)'
                    : st.ok
                      ? 'var(--success)'
                      : 'var(--danger)';
                  return (
                    <path
                      key={st.callId || `${st.tool}-${idx}`}
                      d={`M 0 ${y0} C 12 ${y0}, 12 ${y1}, 24 ${y1}`}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={st.running ? 1.8 : 1.25}
                      strokeOpacity={st.running ? 0.9 : 0.45}
                      className={st.running && enabled ? 'dv-relay-flow' : ''}
                    />
                  );
                })}
              </svg>

              <div className="space-y-1.5">
                {steps.map((st, idx) => (
                  <CallChipNode key={st.callId || `${st.tool}-${idx}`} step={st} />
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
