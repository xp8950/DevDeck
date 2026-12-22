import { useEffect, useRef, useState } from 'react';

interface Props {
  label: string;
  duration?: number;
  className?: string;
  onComplete: () => void;
}

/** 借鉴 React Bits HoldButton：按住填充完成后触发高危操作，松开立即取消并回弹。 */
export default function HoldButton({
  label,
  duration = 700,
  className = '',
  onComplete,
}: Props) {
  const [holding, setHolding] = useState(false);
  const timerRef = useRef<number>(0);
  const firedRef = useRef(false);

  const cancel = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
    setHolding(false);
  };

  useEffect(() => {
    firedRef.current = false;
    return cancel;
  }, []);

  const start = () => {
    if (firedRef.current || timerRef.current) return;
    setHolding(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = 0;
      firedRef.current = true;
      setHolding(false);
      onComplete();
    }, duration);
  };

  return (
    <button
      type="button"
      title={`按住 ${(duration / 1000).toFixed(1)} 秒确认`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // 忽略合成事件或已丢失指针的捕获异常。
        }
        start();
      }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onPointerLeave={cancel}
      onKeyDown={(e) => {
        if (e.repeat || e.nativeEvent.isComposing) return;
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          start();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') cancel();
      }}
      onBlur={cancel}
      className={`dv-btn-danger-solid relative select-none overflow-hidden ${className}`}
    >
      <span
        aria-hidden="true"
        style={{
          transform: holding ? 'scaleX(1)' : 'scaleX(0)',
          transition: holding
            ? `transform ${duration}ms linear`
            : 'transform 160ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
        className="pointer-events-none absolute inset-0 origin-left bg-black/25"
      />
      <span className="relative z-10 whitespace-nowrap">
        {holding ? '继续按住…' : `按住 · ${label}`}
      </span>
    </button>
  );
}
