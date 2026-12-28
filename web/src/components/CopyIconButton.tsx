import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { NotifyFn } from '../types';
import { copyToClipboard } from '../utils';

interface Props {
  value: string;
  label: string;
  toastText?: string;
  onNotify?: NotifyFn;
  size?: 'xs' | 'sm';
  variant?: 'ghost' | 'secondary';
  className?: string;
}

/** 图标型复制按钮：点击后 1.2s 内平滑切换为绿色勾选态确认反馈。 */
export default function CopyIconButton({
  value,
  label,
  toastText,
  onNotify,
  size = 'xs',
  variant = 'ghost',
  className = '',
}: Props) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const ok = await copyToClipboard(value);
    if (onNotify) {
      onNotify(ok, ok ? (toastText ?? `已复制${label}`) : '复制失败，请手动复制');
    }
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1200);
  };

  const sizeCls = size === 'sm' ? 'h-7 w-7' : 'h-6 w-6';
  const iconCls = size === 'sm' ? 'h-3.5 w-3.5' : 'h-3 w-3';
  const baseCls =
    variant === 'secondary'
      ? `dv-btn-secondary ${sizeCls} px-0`
      : `inline-flex ${sizeCls} shrink-0 items-center justify-center rounded-sm text-fg-3 transition hover:bg-surface-2 hover:text-fg`;

  return (
    <button
      type="button"
      onClick={(e) => void handleCopy(e)}
      title={copied ? '已复制' : `复制${label}`}
      aria-label={`复制${label}`}
      className={`${baseCls} ${copied ? 'text-success-fg' : ''} ${className}`}
    >
      {copied ? <Check className={`${iconCls} text-success-fg`} /> : <Copy className={iconCls} />}
    </button>
  );
}
