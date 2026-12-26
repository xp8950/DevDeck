export type FxLevel = 'off' | 'calm' | 'vivid';

export const FX_LEVEL_STORAGE_KEY = 'devdeck_fx_level';
export const FX_LEVEL_EVENT = 'devdeck:fx-level-change';

export function parseFxLevel(raw: string | null | undefined): FxLevel | null {
  if (raw === 'off' || raw === 'calm' || raw === 'vivid') return raw;
  return null;
}

export function isLowEndDevice(
  hardwareConcurrency = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 8,
  dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1,
): boolean {
  return hardwareConcurrency > 0 && hardwareConcurrency <= 4 && dpr >= 2;
}

export function getDefaultFxLevel(lowEnd = isLowEndDevice()): FxLevel {
  return lowEnd ? 'calm' : 'vivid';
}

export function resolveEffectiveFxLevel(
  pref: FxLevel,
  reducedMotion: boolean,
): FxLevel {
  if (reducedMotion) return 'off';
  return pref;
}

export function readFxLevelPreference(): FxLevel {
  try {
    const parsed = parseFxLevel(localStorage.getItem(FX_LEVEL_STORAGE_KEY));
    if (parsed) return parsed;
  } catch {
    // 忽略本地存储异常
  }
  return getDefaultFxLevel();
}

export function getSystemPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function applyFxLevel(pref: FxLevel): FxLevel {
  const effective = resolveEffectiveFxLevel(pref, getSystemPrefersReducedMotion());
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.fx = effective;
    root.dataset.fxPref = pref;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<FxLevel>(FX_LEVEL_EVENT, { detail: effective }));
  }
  return effective;
}

export function persistFxLevelPreference(pref: FxLevel): void {
  try {
    localStorage.setItem(FX_LEVEL_STORAGE_KEY, pref);
  } catch {
    // 忽略本地存储异常
  }
}
