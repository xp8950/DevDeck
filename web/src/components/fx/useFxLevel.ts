import { useEffect, useState } from 'react';
import {
  FX_LEVEL_EVENT,
  getSystemPrefersReducedMotion,
  parseFxLevel,
  readFxLevelPreference,
  resolveEffectiveFxLevel,
  type FxLevel,
} from '../../fxLevel';

export interface FxState {
  /** 用户在设置中选择并持久化的原始偏好 */
  pref: FxLevel;
  /** 叠加 prefers-reduced-motion 后的实际生效等级 */
  level: FxLevel;
  reducedMotion: boolean;
  enabled: boolean;
  isVivid: boolean;
}

function readDomFxLevel(): FxLevel {
  if (typeof document === 'undefined') return 'calm';
  return parseFxLevel(document.documentElement.dataset.fx) ?? readFxLevelPreference();
}

/**
 * 订阅全局界面特效强度（<html data-fx="off|calm|vivid">）与系统减少动态效果偏好。
 */
export function useFxLevel(): FxState {
  const [reducedMotion, setReducedMotion] = useState<boolean>(getSystemPrefersReducedMotion);
  const [pref, setPref] = useState<FxLevel>(readFxLevelPreference);
  const [domLevel, setDomLevel] = useState<FxLevel>(readDomFxLevel);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => {
      setReducedMotion(getSystemPrefersReducedMotion());
      setPref(readFxLevelPreference());
      setDomLevel(readDomFxLevel());
    };
    const onCustom = () => sync();
    window.addEventListener(FX_LEVEL_EVENT, onCustom);

    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-fx', 'data-fx-pref'],
    });

    let mq: MediaQueryList | null = null;
    if (typeof window.matchMedia === 'function') {
      mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      mq.addEventListener('change', sync);
    }

    return () => {
      window.removeEventListener(FX_LEVEL_EVENT, onCustom);
      observer.disconnect();
      mq?.removeEventListener('change', sync);
    };
  }, []);

  const level = resolveEffectiveFxLevel(domLevel, reducedMotion);
  return {
    pref,
    level,
    reducedMotion,
    enabled: level !== 'off',
    isVivid: level === 'vivid',
  };
}
