import { useSyncExternalStore } from 'react';

let occludedState = false;
const listeners = new Set<() => void>();

/**
 * 更新顶层全屏遮挡状态（如模态弹窗打开或终端抽屉全屏最大化），通知底层背景动画停帧。
 */
export function setFxOccluded(next: boolean): void {
  if (occludedState === next) return;
  occludedState = next;
  for (const fn of listeners) {
    fn();
  }
}

/** 读取当前底层背景特效是否被上层全屏遮挡。 */
export function getFxOccluded(): boolean {
  return occludedState;
}

/** 订阅全屏遮挡状态变更（供帧循环在命令式 useEffect 中零重渲染暂停/恢复）。 */
export function subscribeFxOccluded(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React Hook 形式读取全屏遮挡状态。 */
export function useFxOccluded(): boolean {
  return useSyncExternalStore(subscribeFxOccluded, getFxOccluded, () => false);
}
