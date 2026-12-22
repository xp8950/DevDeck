import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';

interface Props {
  tone?: 'error' | 'warning' | 'success';
  message: string;
  mono?: boolean;
  preWrap?: boolean;
  className?: string;
}

export default function InlineAlert({
  tone = 'error',
  message,
  mono = true,
  preWrap = false,
  className = '',
}: Props) {
  const toneCls =
    tone === 'success'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
      : tone === 'warning'
        ? 'border-amber-200 bg-amber-50 text-amber-800'
        : 'border-rose-200 bg-rose-50 text-rose-700';
  return (
    <div
      role={tone === 'success' ? 'status' : 'alert'}
      className={`flex items-start gap-2 rounded-[8px] border px-3 py-2 text-xs ${toneCls} ${
        mono ? 'font-mono-code' : ''
      } ${preWrap ? 'whitespace-pre-wrap' : ''} ${className}`}
    >
      {tone === 'success' ? (
        <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      ) : tone === 'warning' ? (
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      ) : (
        <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      )}
      <span className={mono ? 'break-all' : 'break-words'}>{message}</span>
    </div>
  );
}
