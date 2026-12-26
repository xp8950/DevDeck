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
  mono = false,
  preWrap = false,
  className = '',
}: Props) {
  const toneCls =
    tone === 'success'
      ? 'border-success-border bg-success-soft text-success-fg'
      : tone === 'warning'
        ? 'border-warning-border bg-warning-soft text-warning-fg'
        : 'border-danger-border bg-danger-soft text-danger-fg';
  return (
    <div
      role={tone === 'success' ? 'status' : 'alert'}
      className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${toneCls} ${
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
