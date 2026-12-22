import { LOG_FONT_SIZES } from '../hooks/useLogFontSize';
import type { LogFontSize } from '../types';

interface Props {
  value: LogFontSize;
  onChange: (next: LogFontSize) => void;
}

/** 紧凑型日志字号分段切换控件（12 / 13 / 14px）。 */
export default function LogFontSizeControl({ value, onChange }: Props) {
  return (
    <div
      role="group"
      aria-label="日志字号"
      title="调整日志字号"
      className="inline-flex h-8 shrink-0 overflow-hidden rounded-[6px] border border-[#DCE5F2] bg-white font-mono-code text-xs"
    >
      {LOG_FONT_SIZES.map((sz, idx) => (
        <button
          key={sz}
          type="button"
          aria-pressed={value === sz}
          onClick={() => onChange(sz)}
          className={`px-2 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#2563EB]/50 ${idx > 0 ? 'border-l border-[#DCE5F2]' : ''} ${
            value === sz
              ? 'bg-blue-50 font-semibold text-[#2563EB]'
              : 'text-slate-500 hover:bg-slate-50 hover:text-slate-800'
          }`}
        >
          {sz}
        </button>
      ))}
    </div>
  );
}
