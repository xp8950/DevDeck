// 整句上浮显示，避免个别字符卡在 opacity 0。
export function RiseText({ text, className = '' }: { text: string; className?: string }) {
  return (
    <span key={text} className={`dv-rise-in inline-block ${className}`}>
      {text}
    </span>
  );
}

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** 借鉴 React Bits Counter：仅让变化数字位沿竖轴平滑滚动（GPU translate3d），比整串抖动更精密。 */
export function Counter({
  value,
  decimals = 0,
  suffix = '',
  className = '',
}: {
  value: number;
  decimals?: number;
  suffix?: string;
  className?: string;
}) {
  const text = Number.isFinite(value) ? value.toFixed(decimals) : '—';
  const chars = text.split('');
  return (
    <span className={`inline-flex items-baseline tabular-nums leading-none ${className}`}>
      {chars.map((ch, idx) => {
        const isDigit = ch >= '0' && ch <= '9';
        if (!isDigit) {
          return (
            <span key={`sep-${chars.length - idx}`} className="inline-block">
              {ch}
            </span>
          );
        }
        const digit = Number(ch);
        return (
          <span
            key={`pos-${chars.length - idx}`}
            className="relative inline-block h-[1em] overflow-hidden align-baseline"
          >
            <span
              style={{ transform: `translate3d(0, ${-digit * 10}%, 0)` }}
              className="flex flex-col transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
            >
              {DIGITS.map((d) => (
                <span key={d} className="block h-[1em] leading-none">
                  {d}
                </span>
              ))}
            </span>
          </span>
        );
      })}
      {suffix && <span className="ml-[0.06em]">{suffix}</span>}
    </span>
  );
}
