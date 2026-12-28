import { useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, X } from 'lucide-react';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { ConfirmState } from '../confirmQueue';
import AgentGateBadge from './fx/AgentGate';
import HoldButton from './fx/HoldButton';
import { useFxLevel } from './fx/useFxLevel';

export type { ConfirmState };

interface Props {
  state: ConfirmState | null;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export default function ConfirmDialog({ state, onClose }: Props) {
  const titleId = useId();
  const { isVivid } = useFxLevel();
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
      className="fixed inset-0 z-[90] flex items-center justify-center bg-[var(--overlay)] p-4 backdrop-blur-[4px]"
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
        className={`dv-modal-in w-full ${multiline ? 'max-w-lg' : 'max-w-sm'} overflow-hidden rounded-xl border border-line shadow-lg focus:outline-none ${
          isVivid ? 'dv-glass-surface' : 'bg-surface'
        }`}
      >
        <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="flex items-center gap-3">
            <div
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${
                state.danger ? 'bg-danger-soft text-danger-fg' : 'bg-warning-soft text-warning-fg'
              }`}
            >
              <AlertTriangle className="h-4 w-4" />
            </div>
            <h3 id={titleId} className="text-base font-semibold text-fg">
              {state.title}
            </h3>
          </div>
          <button
            type="button"
            aria-label="关闭确认框"
            onClick={cancel}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-fg-3 transition hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <AgentGateBadge danger={state.danger} holdToConfirm={state.holdToConfirm} />
        <div className="max-h-[55vh] overflow-y-auto px-5 py-4 text-sm leading-6 text-fg-2">
          <div className="whitespace-pre-line break-words">{state.message}</div>
        </div>
        <div
          className={`flex justify-end gap-2 border-t border-line px-5 py-3 ${
            isVivid ? 'bg-surface-2/70' : 'bg-surface-2'
          }`}
        >
          <button ref={footerCancelRef} type="button" onClick={cancel} className="dv-btn-secondary">
            取消
          </button>
          {state.holdToConfirm ? (
            <HoldButton
              key={state.id ?? state.title}
              label={state.confirmLabel || '确定'}
              onComplete={confirm}
            />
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
