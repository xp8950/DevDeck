import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { prefersReducedMotion } from '../../utils';

interface Props {
  children: ReactNode;
  className?: string;
  strength?: number;
  maxOffset?: number;
}

/**
 * 借鉴 React Bits 的 Magnet 微交互：仅操作 GPU transform (translate3d)，
 * 零 React 重渲染、零布局抖动，指针离开后柔和回弹。
 */
export default function Magnet({
  children,
  className = '',
  strength = 0.14,
  maxOffset = 3,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const rafRef = useRef(0);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const handleMove = (e: MouseEvent<HTMLDivElement>) => {
    if (prefersReducedMotion()) return;
    const el = ref.current;
    if (!el || rafRef.current) return;
    const { clientX, clientY } = e;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const rect = el.getBoundingClientRect();
      const dx = clientX - (rect.left + rect.width * 0.5);
      const dy = clientY - (rect.top + rect.height * 0.5);
      const tx = Math.max(-maxOffset, Math.min(maxOffset, dx * strength));
      const ty = Math.max(-maxOffset, Math.min(maxOffset, dy * strength));
      el.style.transition = 'transform 90ms linear';
      el.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0)`;
    });
  };

  const handleLeave = () => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    const el = ref.current;
    if (!el) return;
    el.style.transition = 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)';
    el.style.transform = 'translate3d(0, 0, 0)';
  };

  return (
    <div
      ref={ref}
      onMouseMove={handleMove}
      onMouseLeave={handleLeave}
      className={`inline-flex will-change-transform ${className}`}
    >
      {children}
    </div>
  );
}
