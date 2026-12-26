import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';

interface Props {
  ok: boolean;
  text: string;
  duration?: number;
  onDismiss: () => void;
}

const DISMISS_SWIPE_PX = 84;

/** 右上角浮层提示：bg-surface + 左侧 3px 语义色竖条 + 语义图标，支持悬停暂停与滑动关闭。 */
export default function SwipeToast({
  ok,
  text,
  duration,
  onDismiss,
}: Props) {
  const totalMs = duration ?? (ok ? 3200 : 5000);
  const [paused, setPaused] = useState(false);
  const [hasEntered, setHasEntered] = useState(false);
  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);

  const remainingRef = useRef(totalMs);
  const startedAtRef = useRef<number>(Date.now());
  const dragStartRef = useRef<number | null>(null);
  const hoveringRef = useRef(false);
  const dismissedRef = useRef(false);

  const onDismissRef = useRef(onDismiss);
  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  const dismiss = () => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    onDismissRef.current();
  };

  useEffect(() => {
    if (paused) return;
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      if (dismissedRef.current) return;
      dismissedRef.current = true;
      onDismissRef.current();
    }, Math.max(80, remainingRef.current));
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    dragStartRef.current = e.clientX;
    setHasEntered(true);
    setDragging(true);
    setPaused(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 忽略合成事件或已丢失指针的捕获异常。
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStartRef.current === null) return;
    setDragX(e.clientX - dragStartRef.current);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStartRef.current === null) return;
    const dx = e.clientX - dragStartRef.current;
    dragStartRef.current = null;
    setDragging(false);
    if (Math.abs(dx) >= DISMISS_SWIPE_PX) {
      dismiss();
      return;
    }
    setDragX(0);
    if (!hoveringRef.current) setPaused(false);
  };

  const onPointerCancel = () => {
    if (dragStartRef.current === null) return;
    dragStartRef.current = null;
    setDragging(false);
    setDragX(0);
    if (!hoveringRef.current) setPaused(false);
  };

  const absX = Math.abs(dragX);

  return createPortal(
    <div className="pointer-events-none fixed right-4 top-4 z-[90] flex justify-end">
      <div
        role={ok ? 'status' : 'alert'}
        aria-live={ok ? 'polite' : 'assertive'}
        onMouseEnter={() => {
          hoveringRef.current = true;
          setPaused(true);
        }}
        onMouseLeave={() => {
          hoveringRef.current = false;
          if (!dragging) setPaused(false);
        }}
        onFocus={() => setPaused(true)}
        onBlur={() => {
          if (!dragging && !hoveringRef.current) setPaused(false);
        }}
        onAnimationEnd={(e) => {
          if (e.animationName === 'dv-toast-in') setHasEntered(true);
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        style={{
          transform: `translate3d(${dragX}px, 0, 0)`,
          opacity: absX > 0 ? Math.max(0.25, 1 - absX / 150) : undefined,
          transition: dragging ? 'none' : 'transform 200ms var(--ease-out), opacity 180ms ease',
        }}
        className={`${hasEntered || dragging || absX > 0 ? '' : 'dv-toast-in'} pointer-events-auto relative flex max-w-[min(420px,calc(100vw-32px))] cursor-grab select-none items-center gap-2.5 overflow-hidden rounded-lg border border-line bg-surface py-2.5 pl-4 pr-3 text-sm font-medium text-fg shadow-lg active:cursor-grabbing`}
      >
        <span
          aria-hidden="true"
          className={`absolute bottom-0 left-0 top-0 w-[3px] ${ok ? 'bg-success' : 'bg-danger'}`}
        />
        {ok ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-success-fg" />
        ) : (
          <AlertCircle className="h-4 w-4 shrink-0 text-danger-fg" />
        )}
        <span className="min-w-0 flex-1 break-words text-xs leading-5 text-fg">{text}</span>
        <button
          type="button"
          aria-label="关闭提示"
          onClick={dismiss}
          className="ml-0.5 -mr-1 rounded-sm p-1 text-fg-3 transition hover:bg-surface-2 hover:text-fg"
        >
          <X className="h-3.5 w-3.5" />
        </button>
        <span
          aria-hidden="true"
          style={{
            animation: `dv-fuse ${totalMs}ms linear forwards`,
            animationPlayState: paused ? 'paused' : 'running',
          }}
          className={`pointer-events-none absolute bottom-0 left-0 right-0 h-[2px] origin-left opacity-40 motion-reduce:hidden ${
            ok ? 'bg-success' : 'bg-danger'
          }`}
        />
      </div>
    </div>,
    document.body,
  );
}
