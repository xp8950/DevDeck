import { useMemo, useState } from 'react';

export interface ContextSegment {
  key: string;
  label: string;
  tokens: number;
  tone: 'accent' | 'info' | 'success' | 'warning';
}

interface Props {
  segments: ContextSegment[];
  budget: number;
  className?: string;
}

const SEG_BG: Record<ContextSegment['tone'], string> = {
  accent: 'bg-accent',
  info: 'bg-info',
  success: 'bg-success',
  warning: 'bg-warning',
};

const SEG_DOT: Record<ContextSegment['tone'], string> = {
  accent: 'bg-accent',
  info: 'bg-info',
  success: 'bg-success',
  warning: 'bg-warning',
};

/** 粗略估算中英文混合文本 Token 数（CJK ~1.4 char/tok，ASCII ~4 char/tok）。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) cjk++;
  }
  const ascii = text.length - cjk;
  return Math.max(1, Math.round(cjk / 1.4 + ascii / 4));
}

function fmtTok(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/**
 * React Bits Context Meter（上下文/Token 预算分段指示条）：
 * - 基于真实日志快照与对话长度估算 Token 占比，无假随机数
 * - 悬停分段显示精确标签与占比，超出预算 85% 自动转预警色调
 */
export default function ContextMeter({ segments, budget, className = '' }: Props) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const safeBudget = Math.max(1000, budget);

  const summary = useMemo(() => {
    const used = segments.reduce((sum, s) => sum + Math.max(0, s.tokens), 0);
    const pct = Math.min(100, (used / safeBudget) * 100);
    return { used, pct };
  }, [segments, safeBudget]);

  const hovered = hoveredKey ? segments.find((s) => s.key === hoveredKey) : null;
  const overWarn = summary.pct >= 85;

  return (
    <div
      className={`rounded-md border border-line bg-surface-2/80 px-2.5 py-2 text-caption ${className}`}
      onMouseLeave={() => setHoveredKey(null)}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 leading-none">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-fg-2">
          {hovered ? (
            <>
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${SEG_DOT[hovered.tone]}`} />
              <span className="truncate font-medium text-fg">{hovered.label}</span>
              <span className="font-mono-code tabular-nums text-fg-3">
                ~{fmtTok(hovered.tokens)} tok
              </span>
            </>
          ) : (
            <span className="truncate font-medium">上下文预算估算</span>
          )}
        </span>
        <span
          className={`font-mono-code shrink-0 tabular-nums font-medium ${
            overWarn ? 'text-warning-fg' : 'text-fg-2'
          }`}
        >
          ~{fmtTok(summary.used)} / {fmtTok(safeBudget)}
        </span>
      </div>

      <div
        role="meter"
        aria-label="上下文 Token 占用估算"
        aria-valuemin={0}
        aria-valuemax={safeBudget}
        aria-valuenow={Math.min(safeBudget, summary.used)}
        className="flex h-1.5 w-full gap-[2px] overflow-hidden rounded-full bg-sunken"
      >
        {segments.map((seg) => {
          const widthPct = (Math.max(0, seg.tokens) / safeBudget) * 100;
          if (widthPct <= 0.3) return null;
          const dimmed = hoveredKey !== null && hoveredKey !== seg.key;
          return (
            <span
              key={seg.key}
              onMouseEnter={() => setHoveredKey(seg.key)}
              className={`h-full rounded-full transition-[width,opacity] duration-300 ${SEG_BG[seg.tone]} ${
                dimmed ? 'opacity-40' : 'opacity-100'
              }`}
              style={{ width: `${Math.min(100, widthPct)}%` }}
            />
          );
        })}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption leading-none text-fg-3">
        {segments
          .filter((s) => s.tokens > 0)
          .map((seg) => (
            <button
              key={seg.key}
              type="button"
              onMouseEnter={() => setHoveredKey(seg.key)}
              onFocus={() => setHoveredKey(seg.key)}
              onBlur={() => setHoveredKey(null)}
              className={`inline-flex items-center gap-1 transition-colors ${
                hoveredKey === seg.key ? 'text-fg' : 'hover:text-fg-2'
              }`}
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${SEG_DOT[seg.tone]}`} />
              <span>{seg.label}</span>
              <span className="font-mono-code tabular-nums">{fmtTok(seg.tokens)}</span>
            </button>
          ))}
      </div>
    </div>
  );
}
