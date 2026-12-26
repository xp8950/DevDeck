import { useRef, type ButtonHTMLAttributes, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useFxLevel } from './useFxLevel';

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode;
  variant?: 'primary' | 'secondary';
}

/**
 * React Bits Specular Button（玻璃边缘高光追随按钮）：
 * - 直接写入 CSS 变量 --sp-x / --sp-y，鼠标扫过时顶部与边缘呈现玻璃反光高光
 * - 完整继承 .dv-btn-primary / .dv-btn-secondary 高度、字号与行高规范，零尺寸跳变
 */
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
