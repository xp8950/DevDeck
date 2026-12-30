import { useSyncExternalStore } from 'react';
import {
  FX_LEVEL_EVENT,
  getSystemPrefersReducedMotion,
  parseFxLevel,
  readFxLevelPreference,
  resolveEffectiveFxLevel,
  type FxLevel,
} from '../../fxLevel.ts';

export interface FxState {
  /** 用户在设置中选择并持久化的原始偏好 */
  pref: FxLevel;
  /** 叠加系统减少动态效果后的实际生效等级 */
  level: FxLevel;
  reducedMotion: boolean;
  enabled: boolean;
  isVivid: boolean;
}

const SERVER_FX_SNAPSHOT: FxState = {
  pref: 'calm',
  level: 'calm',
  reducedMotion: false,
  enabled: true,
  isVivid: false,
};

let cachedSnapshot: FxState | null = null;
const listeners = new Set<() => void>();
let teardownGlobals: (() => void) | null = null;

function computeFxSnapshot(): FxState {
  const reducedMotion = getSystemPrefersReducedMotion();
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const pref = (root ? parseFxLevel(root.dataset.fxPref) : null) ?? readFxLevelPreference();
  const domLevel = (root ? parseFxLevel(root.dataset.fx) : null) ?? pref;
  const level = resolveEffectiveFxLevel(domLevel, reducedMotion);
  const enabled = level !== 'off';
  const isVivid = level === 'vivid';

  if (
    cachedSnapshot &&
    cachedSnapshot.pref === pref &&
    cachedSnapshot.level === level &&
    cachedSnapshot.reducedMotion === reducedMotion &&
    cachedSnapshot.enabled === enabled &&
    cachedSnapshot.isVivid === isVivid
  ) {
    return cachedSnapshot;
  }

  cachedSnapshot = {
    pref,
    level,
    reducedMotion,
    enabled,
    isVivid,
  };
  return cachedSnapshot;
}

function handleGlobalChange(): void {
  const prev = cachedSnapshot;
  const next = computeFxSnapshot();
  if (next !== prev) {
    for (const listener of listeners) {
      listener();
    }
  }
}

function ensureGlobalListeners(): void {
  if (teardownGlobals || typeof window === 'undefined' || typeof document === 'undefined') return;
  computeFxSnapshot();

  window.addEventListener(FX_LEVEL_EVENT, handleGlobalChange);

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(handleGlobalChange);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-fx', 'data-fx-pref'],
    });
  }

  const mq =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
  mq?.addEventListener('change', handleGlobalChange);

  teardownGlobals = () => {
    window.removeEventListener(FX_LEVEL_EVENT, handleGlobalChange);
    observer?.disconnect();
    mq?.removeEventListener('change', handleGlobalChange);
    teardownGlobals = null;
  };
}

/** 订阅模块级全局特效强度外部存储。 */
export function subscribeFxLevel(listener: () => void): () => void {
  listeners.add(listener);
  ensureGlobalListeners();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && teardownGlobals) {
      teardownGlobals();
    }
  };
}

/** 读取当前特效强度快照（状态未变时复用同一对象引用）。 */
export function getFxLevelSnapshot(): FxState {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return SERVER_FX_SNAPSHOT;
  }
  if (teardownGlobals && cachedSnapshot) {
    return cachedSnapshot;
  }
  return computeFxSnapshot();
}

/**
 * 订阅全局界面特效强度与系统减少动态效果偏好（模块级单例观察器）。
 */
export function useFxLevel(): FxState {
  return useSyncExternalStore(subscribeFxLevel, getFxLevelSnapshot, () => SERVER_FX_SNAPSHOT);
}
