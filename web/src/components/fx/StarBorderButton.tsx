import type { ButtonHTMLAttributes, ReactNode } from 'react';

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode;
}

/** 借鉴 React Bits 的 StarBorder 主按钮（使用 CSS @property conic-gradient border-box，杜绝旋转层圆角外溢）。 */
export default function StarBorderButton({ children, className = '', type = 'button', ...rest }: Props) {
  return (
    <button
      type={type}
      className={`dv-star-btn inline-flex items-center justify-center gap-1.5 rounded-[6px] px-4 text-xs font-semibold text-white transition-[transform,filter,box-shadow] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--dv-blue)] focus-visible:ring-offset-1 active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}
