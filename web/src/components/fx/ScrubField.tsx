import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { MoveHorizontal } from 'lucide-react';

interface Props {
  id?: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  onChange: (next: number) => void;
  className?: string;
}

/**
 * React Bits Scrub Field（拖拽数值微调芯片）：
 * - 左右拖拽即可平滑调值，触界带柔和橡皮筋位移反馈
 * - 拖拽时浮现 Δ 增量胶囊；单击数字也可直接键入精确值
 */
export default function ScrubField({
  id,
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  onChange,
  className = '',
}: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(value));
  const [dragging, setDragging] = useState(false);
  const [delta, setDelta] = useState(0);
  const [rubberX, setRubberX] = useState(0);
  const dragStartRef = useRef<{ x: number; val: number; moved: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) setDraft(String(value));
  }, [value, editing]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const clampStep = (raw: number) => {
    const snapped = Math.round(raw / step) * step;
    return Math.min(max, Math.max(min, snapped));
  };

  const commitDraft = () => {
    const parsed = Number.parseFloat(draft.trim());
    if (Number.isFinite(parsed)) {
      onChange(clampStep(parsed));
    }
    setEditing(false);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartRef.current = { x: e.clientX, val: value, moved: false };
    setDelta(0);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const st = dragStartRef.current;
    if (!st) return;
    const dx = e.clientX - st.x;
    if (!st.moved && Math.abs(dx) > 3) {
      st.moved = true;
      setDragging(true);
    }
    if (!st.moved) return;
    // 每 6px 步进 1 个 step（按住 Shift 可 4x 加速）
    const mult = e.shiftKey ? 4 : 1;
    const raw = st.val + Math.round(dx / 6) * step * mult;
    const clamped = clampStep(raw);
    const overshoot = raw - clamped;
    const rx = overshoot !== 0 ? Math.sign(overshoot) * Math.min(6, Math.log1p(Math.abs(overshoot)) * 2) : 0;
    setRubberX(rx);
    setDelta(clamped - st.val);
    if (clamped !== value) {
      onChange(clamped);
    }
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const st = dragStartRef.current;
    dragStartRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
    setRubberX(0);
    setDelta(0);
    if (st && !st.moved) {
      setEditing(true);
    }
  };

  return (
    <div className={`space-y-1 ${className}`}>
      <div className="flex items-center justify-between gap-1">
        <label htmlFor={id} className="truncate text-xs text-fg-3">
          {label}
        </label>
        {dragging && delta !== 0 && (
          <span
            className={`font-mono-code tabular-nums rounded-sm px-1 text-[11px] font-medium leading-4 ${
              delta > 0 ? 'bg-success-soft text-success-fg' : 'bg-info-soft text-info-fg'
            }`}
          >
            {delta > 0 ? `+${delta}` : delta}
            {unit}
          </span>
        )}
      </div>

      {editing ? (
        <input
          ref={inputRef}
          id={id}
          type="number"
          min={min}
          max={max}
          step={step}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitDraft();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setDraft(String(value));
              setEditing(false);
            }
          }}
          className="dv-input font-mono-code tabular-nums h-8 w-full px-2 text-xs"
        />
      ) : (
        <button
          id={id}
          type="button"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          title="左右拖拽微调（按住 Shift 加速），单击直接输入"
          style={{
            transform: rubberX ? `translate3d(${rubberX.toFixed(1)}px, 0, 0)` : undefined,
          }}
          className={`group flex h-8 w-full cursor-ew-resize select-none items-center justify-between gap-1 rounded-md border px-2 font-mono-code text-xs transition-[border-color,background-color,transform] duration-150 ${
            dragging
              ? 'border-accent-border bg-accent-soft text-fg ring-2 ring-accent-ring/40'
              : 'border-line bg-surface text-fg hover:border-line-strong hover:bg-surface-2'
          }`}
        >
          <span className="tabular-nums font-medium">
            {value}
            {unit && <span className="ml-0.5 text-fg-3">{unit}</span>}
          </span>
          <MoveHorizontal className="h-3 w-3 shrink-0 text-fg-3 opacity-60 transition group-hover:text-accent-fg group-hover:opacity-100" />
        </button>
      )}
    </div>
  );
}
