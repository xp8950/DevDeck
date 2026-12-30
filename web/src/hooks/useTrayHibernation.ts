import { useEffect, useState } from 'react';

/**
 * 页面连续处于隐藏态（最小化或关闭驻留系统托盘）超过 graceMs 后进入休眠态；
 * 窗口恢复可见瞬间立即解除休眠，避免短暂 Alt+Tab 切窗打断实时流。
 */
export function useTrayHibernation(graceMs = 25_000): boolean {
  const [hibernated, setHibernated] = useState(false);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    let timer: number | null = null;

    const sync = () => {
      if (document.hidden) {
        if (timer === null) {
          timer = window.setTimeout(() => {
            timer = null;
            if (document.hidden) {
              setHibernated(true);
            }
          }, graceMs);
        }
      } else {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        setHibernated(false);
      }
    };

    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      document.removeEventListener('visibilitychange', sync);
    };
  }, [graceMs]);

  return hibernated;
}
