import { syncDesktopTheme } from './desktopWindow';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'devdeck_theme';

export function readThemePreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // 忽略本地存储异常
  }
  return 'dark';
}

export function resolveTheme(pref: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (pref === 'system') return systemDark ? 'dark' : 'light';
  return pref;
}

export function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

let transitionTimer: number | null = null;

export function applyTheme(
  pref: ThemePreference,
  opts?: { animate?: boolean; origin?: { x: number; y: number } },
): ResolvedTheme {
  const resolved = resolveTheme(pref, getSystemPrefersDark());
  if (typeof document === 'undefined') return resolved;

  const root = document.documentElement;
  const applyDom = () => {
    root.dataset.theme = resolved;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', resolved === 'dark' ? '#0B0C0F' : '#F6F7F9');
    }
    syncDesktopTheme(resolved);
  };

  const reduced =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const docWithVT = document as Document & {
    startViewTransition?: (cb: () => void) => { finished: Promise<void> };
  };

  const fxEnabled = root.dataset.fx !== 'off';
  if (!fxEnabled && transitionTimer !== null) {
    window.clearTimeout(transitionTimer);
    transitionTimer = null;
    root.classList.remove('dv-theme-transition');
  }

  if (opts?.animate && opts.origin && fxEnabled && !reduced && typeof docWithVT.startViewTransition === 'function') {
    const { x, y } = opts.origin;
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );
    root.style.setProperty('--vt-x', `${Math.round(x)}px`);
    root.style.setProperty('--vt-y', `${Math.round(y)}px`);
    root.style.setProperty('--vt-r', `${Math.ceil(endRadius)}px`);
    root.classList.add('dv-vt-theme');
    try {
      const vt = docWithVT.startViewTransition(applyDom);
      vt.finished.finally(() => {
        root.classList.remove('dv-vt-theme');
      });
      return resolved;
    } catch {
      root.classList.remove('dv-vt-theme');
    }
  }

  if (opts?.animate && fxEnabled && !reduced) {
    root.classList.add('dv-theme-transition');
    if (transitionTimer !== null) window.clearTimeout(transitionTimer);
    transitionTimer = window.setTimeout(() => {
      root.classList.remove('dv-theme-transition');
      transitionTimer = null;
    }, 200);
  }

  applyDom();
  return resolved;
}

export function persistThemePreference(pref: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // 忽略本地存储异常
  }
}
