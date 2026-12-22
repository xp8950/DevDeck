import { useEffect, useId, useRef } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { isEditableTarget } from '../utils';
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

export default function ConfirmDialog({ state, onClose }: Props) {
  const titleId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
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

  useEffect(() => {
    if (!state) return;
    if (state.danger || state.holdToConfirm) {
      cancelBtnRef.current?.focus();
    }
  }, [state]);

  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        if (state.holdToConfirm || state.danger) return;
        const active = document.activeElement;
        if (isEditableTarget(active) || active?.tagName === 'BUTTON') return;
        e.preventDefault();
        state.resolve(true);
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [state, onClose]);

  if (!state) return null;

  const cancel = () => {
    state.resolve(false);
    onClose();
  };
  const confirm = () => {
    state.resolve(true);
    onClose();
  };

  const multiline = state.message.includes('\n');
  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/25 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) cancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`dv-rise-in w-full ${multiline ? 'max-w-lg' : 'max-w-sm'} overflow-hidden rounded-[8px] border border-[#D4E2F4] bg-white shadow-2xl shadow-blue-500/12`}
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
            ref={cancelBtnRef}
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
          <button type="button" onClick={cancel} className="dv-btn-secondary">
            取消
          </button>
          {state.holdToConfirm ? (
            <HoldButton label={state.confirmLabel || '确定'} onComplete={confirm} />
          ) : (
            <button
              type="button"
              onClick={confirm}
              className={state.danger ? 'dv-btn-danger-solid' : 'dv-btn-primary'}
            >
              {state.confirmLabel || '确定'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
