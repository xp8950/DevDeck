import { useSyncExternalStore } from 'react';

export type RgbTuple = [number, number, number];

export interface ThemeColorTokens {
  isDark: boolean;
  accentRgb: RgbTuple;
  accentNorm: RgbTuple;
  infoRgb: RgbTuple;
  infoNorm: RgbTuple;
  dangerRgb: RgbTuple;
  bgNorm: RgbTuple;
  termBgNorm: RgbTuple;
  termGreenRgb: RgbTuple;
  termMutedRgb: RgbTuple;
}

function parseColorToRgb(raw: string, fallback: RgbTuple): RgbTuple {
  const s = raw.trim();
  if (!s) return fallback;
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return [r, g, b];
    }
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return [r, g, b];
    }
  }
  const m = s.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (m) {
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  return fallback;
}

function norm(rgb: RgbTuple): RgbTuple {
  return [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
}

function readVar(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const v = styles.getPropertyValue(name).trim();
  return v || fallback;
}

const SERVER_ACCENT_RGB: RgbTuple = [37, 99, 235];
const SERVER_INFO_RGB: RgbTuple = [11, 165, 236];
const SERVER_BG_RGB: RgbTuple = [246, 247, 249];
const SERVER_TERM_BG_RGB: RgbTuple = [13, 16, 20];

const SERVER_THEME_TOKENS: ThemeColorTokens = {
  isDark: false,
  accentRgb: SERVER_ACCENT_RGB,
  accentNorm: norm(SERVER_ACCENT_RGB),
  infoRgb: SERVER_INFO_RGB,
  infoNorm: norm(SERVER_INFO_RGB),
  dangerRgb: [240, 68, 56],
  bgNorm: norm(SERVER_BG_RGB),
  termBgNorm: norm(SERVER_TERM_BG_RGB),
  termGreenRgb: [126, 198, 153],
  termMutedRgb: [147, 156, 173],
};

function readThemeColorTokens(): ThemeColorTokens {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return SERVER_THEME_TOKENS;
  }

  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const isDark = root.dataset.theme === 'dark';

  const accentRgb = parseColorToRgb(
    readVar(styles, '--accent', isDark ? 'rgb(91, 140, 255)' : 'rgb(37, 99, 235)'),
    isDark ? [91, 140, 255] : [37, 99, 235],
  );
  const infoRgb = parseColorToRgb(readVar(styles, '--info', 'rgb(11, 165, 236)'), [11, 165, 236]);
  const dangerRgb = parseColorToRgb(readVar(styles, '--danger', 'rgb(240, 68, 56)'), [240, 68, 56]);
  const bgRgb = parseColorToRgb(
    readVar(styles, '--bg', isDark ? 'rgb(11, 12, 15)' : 'rgb(246, 247, 249)'),
    isDark ? [11, 12, 15] : [246, 247, 249],
  );
  const termBgRgb = parseColorToRgb(readVar(styles, '--term-bg', 'rgb(13, 16, 20)'), [13, 16, 20]);
  const termGreenRgb = parseColorToRgb(readVar(styles, '--term-green', 'rgb(126, 198, 153)'), [126, 198, 153]);
  const termMutedRgb = parseColorToRgb(readVar(styles, '--term-fg-muted', 'rgb(147, 156, 173)'), [147, 156, 173]);

  return {
    isDark,
    accentRgb,
    accentNorm: norm(accentRgb),
    infoRgb,
    infoNorm: norm(infoRgb),
    dangerRgb,
    bgNorm: norm(bgRgb),
    termBgNorm: norm(termBgRgb),
    termGreenRgb,
    termMutedRgb,
  };
}

function rgbEqual(a: RgbTuple, b: RgbTuple): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function tokensEqual(a: ThemeColorTokens, b: ThemeColorTokens): boolean {
  return (
    a.isDark === b.isDark &&
    rgbEqual(a.accentRgb, b.accentRgb) &&
    rgbEqual(a.infoRgb, b.infoRgb) &&
    rgbEqual(a.dangerRgb, b.dangerRgb) &&
    rgbEqual(a.bgNorm, b.bgNorm) &&
    rgbEqual(a.termBgNorm, b.termBgNorm) &&
    rgbEqual(a.termGreenRgb, b.termGreenRgb) &&
    rgbEqual(a.termMutedRgb, b.termMutedRgb)
  );
}

let cachedTokens: ThemeColorTokens | null = null;
let cachedThemeAttr: string | undefined;
const listeners = new Set<() => void>();
let teardownObserver: (() => void) | null = null;

function refreshThemeSnapshot(): ThemeColorTokens {
  const next = readThemeColorTokens();
  cachedThemeAttr = typeof document !== 'undefined' ? document.documentElement.dataset.theme : undefined;
  if (cachedTokens && tokensEqual(cachedTokens, next)) {
    return cachedTokens;
  }
  cachedTokens = next;
  return next;
}

function handleThemeMutation(): void {
  const prev = cachedTokens;
  const next = refreshThemeSnapshot();
  if (next !== prev) {
    for (const listener of listeners) {
      listener();
    }
  }
}

/** 订阅模块级单例主题令牌外部存储。 */
export function subscribeThemeColors(listener: () => void): () => void {
  listeners.add(listener);
  if (!teardownObserver && typeof document !== 'undefined') {
    refreshThemeSnapshot();
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(handleThemeMutation);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
    }
    teardownObserver = () => {
      observer?.disconnect();
      teardownObserver = null;
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && teardownObserver) {
      teardownObserver();
    }
  };
}

/** 读取当前主题色值快照（色值未变时复用同一对象与归一化数组引用）。 */
export function getThemeColorsSnapshot(): ThemeColorTokens {
  if (typeof document === 'undefined') {
    return SERVER_THEME_TOKENS;
  }
  if (teardownObserver && cachedTokens && document.documentElement.dataset.theme === cachedThemeAttr) {
    return cachedTokens;
  }
  return refreshThemeSnapshot();
}

/** 动态读取主题令牌的 RGB 与归一化色值（模块级单例观察器，零挂载期二次计算样式）。 */
export function useThemeColors(): ThemeColorTokens {
  return useSyncExternalStore(
    subscribeThemeColors,
    getThemeColorsSnapshot,
    () => SERVER_THEME_TOKENS,
  );
}
