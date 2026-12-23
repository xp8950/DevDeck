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

/** 顶部居中 Portal 浮层提示：在主视图与任意居中弹窗内均保持对称对齐，不遮挡弹窗右下角操作栏。 */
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
    <div className="pointer-events-none fixed inset-x-0 top-3.5 z-[90] flex justify-center px-4">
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
          transition: dragging ? 'none' : 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease',
        }}
        className={`${hasEntered || dragging || absX > 0 ? '' : 'dv-toast-in'} pointer-events-auto relative flex max-w-[min(420px,calc(100vw-32px))] cursor-grab select-none items-center gap-2 overflow-hidden rounded-[8px] border px-3.5 py-2 text-xs font-medium leading-snug shadow-[0_10px_28px_-10px_rgba(15,23,42,0.34)] active:cursor-grabbing ${
          ok
            ? 'border-blue-300/80 bg-[#2563EB] text-white'
            : 'border-rose-300/80 bg-rose-600 text-white'
        }`}
      >
        {ok ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-white" />
        ) : (
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-white" />
        )}
        <span className="min-w-0 flex-1 break-words">{text}</span>
        <button
          type="button"
          aria-label="关闭提示"
          onClick={dismiss}
          className="ml-0.5 -mr-1 rounded p-0.5 text-white/80 transition hover:bg-white/15 hover:text-white"
        >
          <X className="h-3 w-3" />
        </button>
        <span
          aria-hidden="true"
          style={{
            animation: `dv-fuse ${totalMs}ms linear forwards`,
            animationPlayState: paused ? 'paused' : 'running',
          }}
          className="pointer-events-none absolute bottom-0 left-0 right-0 h-[2px] origin-left bg-white/60 motion-reduce:hidden"
        />
      </div>
    </div>,
    document.body,
  );
}
