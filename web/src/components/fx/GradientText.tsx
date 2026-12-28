/** 令牌驱动渐变文字（静态标题或慢速流光按钮）。 */
import type { ReactNode } from 'react';

export default function GradientText({
  children,
  variant = 'ai',
  className = '',
}: {
  children: ReactNode;
  variant?: 'ai' | 'subtle';
  className?: string;
}) {
  return (
    <span
      className={`${
        variant === 'ai' ? 'dv-gradient-text-ai' : 'dv-gradient-text-static'
      } ${className}`}
    >
      {children}
    </span>
  );
}
