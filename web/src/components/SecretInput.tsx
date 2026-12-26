/**
 * Adapted from React Bits — Key Reveal (Micro)
 * Source: https://reactbits.dev/micro/key-reveal
 * Password / API Key input that briefly decodes characters from • to plaintext when revealed.
 */
import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import { useFxLevel } from './fx/useFxLevel';

const GLYPHS = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789#$%';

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
  const { enabled } = useFxLevel();
  const [visible, setVisible] = useState(false);
  const [decodePreview, setDecodePreview] = useState<string | null>(null);
  const rafRef = useRef(0);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const toggleVisible = () => {
    const next = !visible;
    setVisible(next);
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    if (next && enabled && value.length > 0 && value.length <= 160) {
      const target = value;
      const start = performance.now();
      const duration = 240;
      const tick = (now: number) => {
        const p = Math.min(1, (now - start) / duration);
        if (p >= 1) {
          rafRef.current = 0;
          setDecodePreview(null);
          return;
        }
        const revealed = Math.floor(p * target.length);
        let out = '';
        for (let i = 0; i < target.length; i++) {
          if (i < revealed) out += target[i];
          else if (i < revealed + 4) out += GLYPHS[(i * 7 + Math.floor(now / 28)) % GLYPHS.length];
          else out += '•';
        }
        setDecodePreview(out);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } else {
      setDecodePreview(null);
    }
  };

  const showClear = allowClear && value.length > 0;
  const decoding = decodePreview !== null;

  return (
    <div className="relative">
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        value={decoding ? decodePreview : value}
        readOnly={decoding}
        required={required}
        aria-label={ariaLabel}
        onChange={(e) => {
          if (!decoding) onChange(e.target.value);
        }}
        placeholder={placeholder}
        className={`dv-input font-mono-code h-9 w-full pl-3 ${showClear ? 'pr-16' : 'pr-9'} ${className}`}
      />
      <div className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
        {showClear && (
          <button
            type="button"
            title="清空"
            aria-label="清空密钥输入"
            onClick={() => {
              setDecodePreview(null);
              onChange('');
            }}
            className="rounded-sm p-1 text-fg-3 transition hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          title={visible ? '隐藏内容' : '显示内容'}
          aria-label={visible ? '隐藏内容' : '显示内容'}
          onClick={toggleVisible}
          className="rounded-sm p-1 text-fg-3 transition hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
        >
          {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        </button>
      </div>
    </div>
  );
}
