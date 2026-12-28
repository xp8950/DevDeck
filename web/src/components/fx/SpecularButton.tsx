import { useRef, type ButtonHTMLAttributes, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useFxLevel } from './useFxLevel';

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode;
  variant?: 'primary' | 'secondary';
}

/** 带指针跟随边缘高光的按钮。 */
export default function SpecularButton({
  children,
  variant = 'primary',
  className = '',
  onPointerMove,
  onPointerLeave,
  ...rest
}: Props) {
  const { enabled } = useFxLevel();
  const btnRef = useRef<HTMLButtonElement>(null);

  const handleMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (enabled && btnRef.current && e.pointerType !== 'touch') {
      const rect = btnRef.current.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100;
      const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100;
      btnRef.current.style.setProperty('--sp-x', `${x.toFixed(1)}%`);
      btnRef.current.style.setProperty('--sp-y', `${y.toFixed(1)}%`);
    }
    onPointerMove?.(e);
  };

  const handleLeave = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (btnRef.current) {
      btnRef.current.style.removeProperty('--sp-x');
      btnRef.current.style.removeProperty('--sp-y');
    }
    onPointerLeave?.(e);
  };

  const baseCls = variant === 'primary' ? 'dv-btn-primary' : 'dv-btn-secondary';

  return (
    <button
      ref={btnRef}
      data-specular={enabled ? 'on' : 'off'}
      className={`${baseCls} dv-btn-specular ${className}`}
      onPointerMove={handleMove}
      onPointerLeave={handleLeave}
      {...rest}
    >
      {children}
    </button>
  );
}
