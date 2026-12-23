import { useState } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';

interface Props {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  required?: boolean;
  allowClear?: boolean;
  className?: string;
}

/** 带显隐切换与可选一键清空按钮的密钥输入框，统一 SSH 密码与 AI API Key 交互。 */
export default function SecretInput({
  id,
  value,
  onChange,
  placeholder,
  ariaLabel,
  required,
  allowClear = false,
  className = '',
}: Props) {
  const [visible, setVisible] = useState(false);
  const showClear = allowClear && value.length > 0;
  return (
    <div className="relative">
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        value={value}
        required={required}
        aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={`dv-input font-mono-code h-9 w-full pl-3 ${showClear ? 'pr-16' : 'pr-9'} ${className}`}
      />
      <div className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
        {showClear && (
          <button
            type="button"
            title="清空"
            aria-label="清空密钥输入"
            onClick={() => onChange('')}
            className="rounded p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/40"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          title={visible ? '隐藏内容' : '显示内容'}
          aria-label={visible ? '隐藏内容' : '显示内容'}
          onClick={() => setVisible((v) => !v)}
          className="rounded p-1 text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/40"
        >
          {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        </button>
      </div>
    </div>
  );
}
