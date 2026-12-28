import { useCallback, useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useFxLevel } from './fx/useFxLevel';

interface Props {
  open: boolean;
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  iconBgClass?: string;
  maxWidthClass?: string;
  closeLabel?: string;
  closeDisabled?: boolean;
  children: ReactNode;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export default function Modal({
  open,
  title,
  subtitle,
  icon,
  iconBgClass = 'border border-line bg-surface-2 text-fg-2',
  maxWidthClass = 'max-w-2xl',
  closeLabel = '关闭弹窗',
  closeDisabled = false,
  children,
  onClose,
}: Props) {
  const titleId = useId();
  const { isVivid } = useFxLevel();
  const dialogRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const prevActiveRef = useRef<HTMLElement | null>(null);
  const closeDisabledRef = useRef(closeDisabled);
  const onCloseRef = useRef(onClose);
  closeDisabledRef.current = closeDisabled;
  onCloseRef.current = onClose;

  const handleEscape = useCallback(() => {
    if (!closeDisabledRef.current) {
      onCloseRef.current();
    }
  }, []);
  useEscapeKey(open, handleEscape);

  useEffect(() => {
    if (!open) return;
    prevActiveRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => {
      const el = dialogRef.current;
      if (!el) return;
      if (!el.contains(document.activeElement)) {
        const visibleFocusable = Array.from(
          el.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((n) => n.offsetParent !== null || n.getClientRects().length > 0);
        const firstInBody = visibleFocusable.find((n) => !headerRef.current?.contains(n));
        (firstInBody ?? closeBtnRef.current ?? visibleFocusable[0] ?? el).focus();
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      const prev = prevActiveRef.current;
      prevActiveRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const el = dialogRef.current;
    if (!el) return;
    const allModals = document.querySelectorAll(
      '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
    );
    if (allModals.length > 0 && allModals[allModals.length - 1] !== el) return;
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

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--overlay)] p-4 backdrop-blur-[4px]"
      onDragEnter={(e) => e.stopPropagation()}
      onDragOver={(e) => e.stopPropagation()}
      onDragLeave={(e) => e.stopPropagation()}
      onDrop={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        if (!closeDisabled && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
        className={`dv-modal-in flex max-h-[90vh] w-full ${maxWidthClass} flex-col overflow-hidden rounded-xl border border-line shadow-lg focus:outline-none ${
          isVivid ? 'dv-glass-surface' : 'bg-surface'
        }`}
      >
        <div
          ref={headerRef}
          className={`flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-4 ${
            isVivid ? 'bg-transparent' : 'bg-surface'
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {icon && (
              <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${iconBgClass}`}>
                {icon}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="truncate text-lg font-semibold text-fg">
                {title}
              </h2>
              {subtitle && (
                <p title={subtitle} className="mt-0.5 truncate text-xs text-fg-3">
                  {subtitle}
                </p>
              )}
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            disabled={closeDisabled}
            aria-label={closeLabel}
            onClick={onClose}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-fg-3 transition hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
