import { useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, X } from 'lucide-react';
import { useEscapeKey } from '../hooks/useEscapeKey';
import HoldButton from './fx/HoldButton';

export interface ConfirmState {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  holdToConfirm?: boolean;
  resolve: (ok: boolean) => void;
}

interface Props {
  state: ConfirmState | null;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export default function ConfirmDialog({ state, onClose }: Props) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const footerCancelRef = useRef<HTMLButtonElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEscapeKey(state !== null, () => {
    if (!state) return;
    state.resolve(false);
    onClose();
  });

  const isOpen = state !== null;

  useEffect(() => {
    if (!isOpen) return;
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) prev.focus();
    };
  }, [isOpen]);

  // 危险或长按确认默认聚焦「取消」防误触；常规确认聚焦「确定」以便回车立即确认且绝不向底层编辑器输入换行。
  useEffect(() => {
    if (!state) return;
    const raf = requestAnimationFrame(() => {
      if (state.danger || state.holdToConfirm) {
        footerCancelRef.current?.focus();
      } else {
        (confirmBtnRef.current ?? footerCancelRef.current)?.focus();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [state]);

  if (!state) return null;

  const cancel = () => {
    state.resolve(false);
    onClose();
  };
  const confirm = () => {
    state.resolve(true);
    onClose();
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' && !state.danger && !state.holdToConfirm) {
      const active = document.activeElement;
      if (active === dialogRef.current) {
        e.preventDefault();
        e.stopPropagation();
        confirm();
        return;
      }
    }
    if (e.key !== 'Tab') return;
    const el = dialogRef.current;
    if (!el) return;
    e.stopPropagation();
    const nodes = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (n) => n.offsetParent !== null || n.getClientRects().length > 0,
    );
    if (nodes.length === 0) {
      e.preventDefault();
      el.focus();
      return;
    }
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (!active || active === el || active === first || !el.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !el.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };

  const multiline = state.message.includes('\n');
  return createPortal(
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/25 p-4"
      onDragEnter={(e) => e.stopPropagation()}
      onDragOver={(e) => e.stopPropagation()}
      onDragLeave={(e) => e.stopPropagation()}
      onDrop={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) cancel();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
        className={`dv-rise-in w-full ${multiline ? 'max-w-lg' : 'max-w-sm'} overflow-hidden rounded-[8px] border border-[#D4E2F4] bg-white shadow-2xl shadow-blue-500/12 focus:outline-none`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[#E7EEF7] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] ${
                state.danger ? 'bg-rose-50 text-rose-600' : 'bg-amber-50 text-amber-600'
              }`}
            >
              <AlertTriangle className="h-4 w-4" />
            </div>
            <h3 id={titleId} className="text-sm font-bold text-slate-900">
              {state.title}
            </h3>
          </div>
          <button
            type="button"
            aria-label="关闭确认框"
            onClick={cancel}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/45"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[55vh] overflow-y-auto px-5 py-4 text-xs leading-6 text-slate-600">
          <div className="whitespace-pre-line break-words">{state.message}</div>
        </div>
        <div className="flex justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
          <button ref={footerCancelRef} type="button" onClick={cancel} className="dv-btn-secondary">
            取消
          </button>
          {state.holdToConfirm ? (
            <HoldButton label={state.confirmLabel || '确定'} onComplete={confirm} />
          ) : (
            <button
              ref={confirmBtnRef}
              type="button"
              onClick={confirm}
              className={state.danger ? 'dv-btn-danger-solid' : 'dv-btn-primary'}
            >
              {state.confirmLabel || '确定'}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
