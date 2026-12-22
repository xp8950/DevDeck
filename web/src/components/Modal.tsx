import { useId, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useEscapeKey } from '../hooks/useEscapeKey';

interface Props {
  open: boolean;
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  maxWidthClass?: string;
  closeLabel?: string;
  children: ReactNode;
  onClose: () => void;
}

export default function Modal({
  open,
  title,
  subtitle,
  icon,
  maxWidthClass = 'max-w-2xl',
  closeLabel = '关闭弹窗',
  children,
  onClose,
}: Props) {
  const titleId = useId();
  useEscapeKey(open, onClose);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`dv-rise-in flex max-h-[90vh] w-full ${maxWidthClass} flex-col overflow-hidden rounded-[8px] border border-[#D4E2F4] bg-white shadow-xl shadow-blue-500/10`}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#DCE5F2] bg-white px-5 py-3.5">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {icon && (
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] bg-blue-600 text-white">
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
            aria-label={closeLabel}
            onClick={onClose}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/45"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
