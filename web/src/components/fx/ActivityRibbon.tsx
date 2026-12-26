/**
 * Adapted from React Bits — Activity Ribbon (Micro)
 * Source: https://reactbits.dev/micro/activity-ribbon
 * Monochrome-first SVG scrubbable area chart with Y-axis guide ticks, dashed gridlines,
 * real single-sample baseline (no blank void), and honest sample-to-sample delta tooltip.
 */
import { useId, useMemo, useRef, useState } from 'react';
import { useFxLevel } from './useFxLevel';

export type RibbonTone = 'neutral' | 'accent' | 'warning' | 'danger' | 'success';

interface Props {
  values: number[];
  tone?: RibbonTone;
  height?: number;
  maxValue?: number;
  autoScale?: boolean;
  unit?: string;
  interactive?: boolean;
  showAxisTicks?: boolean;
  className?: string;
}

const TONE_COLOR: Record<RibbonTone, string> = {
  neutral: 'var(--fg)',
  accent: 'var(--accent)',
  warning: 'var(--warning)',
  danger: 'var(--danger)',
  success: 'var(--success)',
};

function fmtTick(v: number, unit: string): string {
  const rounded = v >= 10 || Number.isInteger(v) ? Math.round(v) : Number(v.toFixed(1));
  return `${rounded}${unit}`;
}

export default function ActivityRibbon({
  values,
  tone = 'neutral',
  height = 92,
  maxValue = 100,
  autoScale = false,
  unit = '%',
  interactive = true,
  showAxisTicks = true,
  className = '',
}: Props) {
  const { enabled } = useFxLevel();
  const gradId = useId();
  const glowId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const viewW = 320;
  const padY = 12;
  const stroke = TONE_COLOR[tone];

  const geom = useMemo(() => {
    if (values.length === 0) {
      return {
        points: [],
        lineD: '',
        areaD: '',
        lo: 0,
        hi: maxValue,
        singleY: height * 0.55,
      };
    }

    let lo = 0;
    let hi = Math.max(1, maxValue);

    if (values.length === 1) {
      const v = Math.max(0, Math.min(100, values[0]));
      if (autoScale) {
        const half = Math.max(4, v * 0.35);
        lo = Math.max(0, Math.floor((v - half) / 2) * 2);
        hi = Math.min(100, Math.ceil((v + half) / 2) * 2);
        if (hi - lo < 8) hi = Math.min(100, lo + 8);
      }
      const range = Math.max(1, hi - lo);
      const y = height - padY - ((v - lo) / range) * (height - padY * 2);
      const singleY = Math.max(padY, Math.min(height - padY, y));
      const lineD = `M 0,${singleY.toFixed(1)} L ${viewW},${singleY.toFixed(1)}`;
      const areaD = `${lineD} L ${viewW},${height} L 0,${height} Z`;
      return { points: [{ x: viewW - 6, y: singleY, val: v }], lineD, areaD, lo, hi, singleY };
    }

    if (autoScale) {
      const dataMin = Math.min(...values);
      const dataMax = Math.max(...values);
      const span = Math.max(4, dataMax - dataMin);
      lo = Math.max(0, Math.floor((dataMin - span * 0.35) / 1) * 1);
      hi = Math.min(100, Math.ceil((dataMax + span * 0.35) / 1) * 1);
      if (hi - lo < 6) {
        lo = Math.max(0, Math.floor(dataMin - 2));
        hi = Math.min(100, lo + 8);
      }
    }

    const range = Math.max(1, hi - lo);
    const step = viewW / (values.length - 1);
    const points = values.map((v, i) => {
      const clamped = Math.max(lo, Math.min(hi, v));
      const x = i * step;
      const y = height - padY - ((clamped - lo) / range) * (height - padY * 2);
      return { x, y, val: v };
    });

    const lineD = points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)},${p.y.toFixed(1)}`)
      .join(' ');
    const areaD = `${lineD} L ${viewW},${height} L 0,${height} Z`;
    return { points, lineD, areaD, lo, hi, singleY: points[points.length - 1].y };
  }, [values, height, maxValue, autoScale]);

  const canScrub = interactive && values.length >= 2;
  const activeIdx =
    canScrub && hoverIdx !== null ? Math.max(0, Math.min(values.length - 1, hoverIdx)) : null;
  const activePoint = activeIdx !== null ? geom.points[activeIdx] : null;
  const prevVal = activeIdx !== null && activeIdx > 0 ? values[activeIdx - 1] : null;
  const delta = activePoint !== null && prevVal !== null ? activePoint.val - prevVal : null;

  const handleMove = (clientX: number) => {
    const el = wrapRef.current;
    if (!el || values.length < 2) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    setHoverIdx(Math.round(ratio * (values.length - 1)));
  };

  const midTick = (geom.lo + geom.hi) / 2;
  const lastPt = geom.points[geom.points.length - 1];
  const tipLeftPct = activePoint ? Math.max(14, Math.min(82, (activePoint.x / viewW) * 100)) : 50;
  const isNeutral = tone === 'neutral';
  const strokeOpacity = isNeutral ? 0.85 : 1;
  const fillTopOpacity = isNeutral ? 0.14 : 0.30;

  return (
    <div
      ref={wrapRef}
      onPointerMove={canScrub ? (e) => handleMove(e.clientX) : undefined}
      onPointerLeave={canScrub ? () => setHoverIdx(null) : undefined}
      className={`relative w-full select-none overflow-hidden ${canScrub ? 'cursor-crosshair' : ''} ${className}`}
      style={{ height }}
    >
      <svg
        viewBox={`0 0 ${viewW} ${height}`}
        preserveAspectRatio="none"
        className="block h-full w-full"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity={fillTopOpacity} />
            <stop offset="72%" stopColor={stroke} stopOpacity={fillTopOpacity * 0.22} />
            <stop offset="100%" stopColor={stroke} stopOpacity={0} />
          </linearGradient>
          <filter id={glowId} x="-10%" y="-30%" width="120%" height="160%">
            <feGaussianBlur stdDeviation="2.4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* 水平虚线参考网格 */}
        {[padY, height * 0.5, height - padY].map((yPos, idx) => (
          <line
            key={idx}
            x1={0}
            x2={viewW}
            y1={yPos}
            y2={yPos}
            stroke="var(--fg)"
            strokeOpacity={idx === 1 ? 0.08 : 0.06}
            strokeDasharray="3 4"
            vectorEffect="non-scaling-stroke"
          />
        ))}

        {geom.areaD && <path d={geom.areaD} fill={`url(#${gradId})`} />}
        {geom.lineD && (
          <path
            d={geom.lineD}
            fill="none"
            stroke={stroke}
            strokeOpacity={values.length === 1 ? strokeOpacity * 0.55 : strokeOpacity}
            strokeWidth={values.length === 1 ? 1.5 : 2}
            strokeDasharray={values.length === 1 ? '4 4' : undefined}
            vectorEffect="non-scaling-stroke"
            strokeLinecap="round"
            strokeLinejoin="round"
            filter={enabled && values.length >= 2 && !isNeutral ? `url(#${glowId})` : undefined}
          />
        )}

        {activePoint && (
          <line
            x1={activePoint.x}
            x2={activePoint.x}
            y1={0}
            y2={height}
            stroke="var(--fg)"
            strokeOpacity={0.22}
            strokeWidth={1}
            strokeDasharray="2 3"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>

      {/* Y 轴刻度标签（跟随自动缩放后的实际范围，轻垫底避免与曲线重叠） */}
      {showAxisTicks && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-2 right-2 flex flex-col justify-between text-right font-mono-code text-[10px] leading-none tabular-nums text-fg-3"
        >
          <span className="rounded bg-surface-sunken/75 px-1 py-0.5 backdrop-blur-[2px]">
            {fmtTick(geom.hi, unit)}
          </span>
          <span className="rounded bg-surface-sunken/75 px-1 py-0.5 backdrop-blur-[2px]">
            {fmtTick(midTick, unit)}
          </span>
          <span className="rounded bg-surface-sunken/75 px-1 py-0.5 backdrop-blur-[2px]">
            {fmtTick(geom.lo, unit)}
          </span>
        </div>
      )}

      {/* 采样点不足 2 个时的基线说明 */}
      {values.length < 2 && (
        <div className="pointer-events-none absolute bottom-2 left-3 inline-flex items-center gap-1.5 text-[11px] leading-none text-fg-3">
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${enabled ? 'dv-pulse' : ''}`}
            style={{ backgroundColor: stroke, opacity: 0.7 }}
          />
          <span>{values.length === 0 ? '等待采样' : '等待第 2 次采样'}</span>
        </div>
      )}

      {/* 末端发光实时节点 */}
      {lastPt && activePoint === null && values.length >= 1 && (
        <span
          aria-hidden="true"
          style={{
            left: values.length === 1 ? 'calc(100% - 42px)' : 'calc(100% - 5px)',
            top: `${(lastPt.y / height) * 100}%`,
            backgroundColor: stroke,
            boxShadow: `0 0 8px color-mix(in srgb, ${stroke} 65%, transparent)`,
          }}
          className={`pointer-events-none absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface ${
            enabled && values.length === 1 ? 'dv-pulse' : enabled ? 'transition-all duration-300' : ''
          }`}
        />
      )}

      {/* 悬停指针节点 + 真实变化量提示 */}
      {activePoint && (
        <>
          <span
            aria-hidden="true"
            style={{
              left: `${(activePoint.x / viewW) * 100}%`,
              top: `${(activePoint.y / height) * 100}%`,
              backgroundColor: stroke,
              boxShadow: `0 0 10px color-mix(in srgb, ${stroke} 70%, transparent)`,
            }}
            className="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface"
          />
          <div
            style={{ left: `${tipLeftPct}%` }}
            className="pointer-events-none absolute top-2 z-20 -translate-x-1/2 whitespace-nowrap rounded-md border border-line bg-surface/95 px-2 py-1 text-caption leading-none tabular-nums shadow-md backdrop-blur-sm"
          >
            <span className="font-semibold text-fg">
              {activePoint.val.toFixed(1)}
              {unit}
            </span>
            {delta !== null && Math.abs(delta) >= 0.05 && (
              <span
                className={`ml-1.5 font-medium ${
                  delta > 0 ? 'text-warning-fg' : 'text-fg-2'
                }`}
              >
                {delta > 0 ? '+' : ''}
                {delta.toFixed(1)}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
