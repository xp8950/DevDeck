import { useEffect, useRef, useState } from 'react';
import { useFxLevel } from './fx/useFxLevel';

interface Props {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}

/**
 * React Bits Squish Switch（速度感拉伸挤压弹簧开关）：
 * - 切换瞬间滑块沿运动方向微拉伸、触边轻挤压回弹
 * - 关闭 bg-line-strong，开启 bg-accent-solid，白色滑块 + 立体阴影
 * - off 模式与 prefers-reduced-motion 自动退化为干净静态位移
 */
export default function ToggleSwitch({ checked, onChange, ariaLabel, disabled = false }: Props) {
  const { enabled, isVivid } = useFxLevel();
  const [squishing, setSquishing] = useState<'right' | 'left' | null>(null);
  const timerRef = useRef<number | null>(null);
  const prevRef = useRef(checked);

  useEffect(() => {
    if (prevRef.current !== checked) {
      const dir = checked ? 'right' : 'left';
      prevRef.current = checked;
      if (enabled) {
        setSquishing(dir);
        if (timerRef.current) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setSquishing(null), isVivid ? 280 : 210);
      }
    }
  }, [checked, enabled, isVivid]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <button
      type="button"
      role="switch"
      disabled={disabled}
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      className={`group relative h-5 w-9 shrink-0 rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring focus-visible:ring-offset-1 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? 'bg-accent-solid shadow-[inset_0_1px_2px_rgba(0,0,0,0.2)]' : 'bg-line-strong'
      }`}
    >
      <span
        aria-hidden="true"
        data-squish={squishing ?? undefined}
        className={`dv-squish-thumb absolute left-0 top-0.5 h-4 w-4 rounded-full bg-white shadow-sm ${
          checked ? 'translate-x-[18px]' : 'translate-x-0.5'
        } ${enabled ? 'transition-transform duration-[220ms] ease-[var(--ease-spring)] group-active:scale-x-[1.22]' : ''} motion-reduce:transition-none`}
      />
    </button>
  );
}
