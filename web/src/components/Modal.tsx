import { useCallback, useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useEscapeKey } from '../hooks/useEscapeKey';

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
  iconBgClass = 'bg-blue-600 text-white',
  maxWidthClass = 'max-w-2xl',
  closeLabel = '关闭弹窗',
  closeDisabled = false,
  children,
  onClose,
}: Props) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const prevActiveRef = useRef<HTMLElement | null>(null);
  const closeDisabledRef = useRef(closeDisabled);
  const onCloseRef = useRef(onClose);
  closeDisabledRef.current = closeDisabled;
  onCloseRef.current = onClose;

  // 始终以 open 作为唯一栈生命周期键，避免忙碌态切换导致嵌套弹窗 Escape 栈顺序翻转。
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
        const first = el.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
        (first ?? el).focus();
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4"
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
        className={`dv-rise-in flex max-h-[90vh] w-full ${maxWidthClass} flex-col overflow-hidden rounded-[8px] border border-[#D4E2F4] bg-white shadow-xl shadow-blue-500/10 focus:outline-none`}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#DCE5F2] bg-white px-5 py-3.5">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {icon && (
              <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] ${iconBgClass}`}>
                {icon}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="truncate text-[15px] font-bold text-slate-900">
                {title}
              </h2>
              {subtitle && (
                <p title={subtitle} className="mt-0.5 truncate text-xs text-slate-500">
                  {subtitle}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={closeDisabled}
            aria-label={closeLabel}
            onClick={onClose}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/45 disabled:cursor-not-allowed disabled:opacity-40"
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
