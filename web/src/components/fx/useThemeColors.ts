import { useEffect, useState } from 'react';

export type RgbTuple = [number, number, number];

export interface ThemeColorTokens {
  isDark: boolean;
  accent: string;
  accentRgb: RgbTuple;
  accentNorm: RgbTuple;
  info: string;
  infoRgb: RgbTuple;
  infoNorm: RgbTuple;
  success: string;
  successRgb: RgbTuple;
  warning: string;
  warningRgb: RgbTuple;
  danger: string;
  dangerRgb: RgbTuple;
  fg: string;
  fgRgb: RgbTuple;
  fgMuted: string;
  bg: string;
  bgNorm: RgbTuple;
  surface: string;
  surfaceNorm: RgbTuple;
  termBg: string;
  termBgNorm: RgbTuple;
  termFg: string;
  termGreen: string;
  termGreenRgb: RgbTuple;
  termMuted: string;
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

function readThemeColorTokens(): ThemeColorTokens {
  if (typeof document === 'undefined') {
    const accentRgb: RgbTuple = [37, 99, 235];
    const infoRgb: RgbTuple = [11, 165, 236];
    const bgRgb: RgbTuple = [246, 247, 249];
    const surfaceRgb: RgbTuple = [255, 255, 255];
    const termBgRgb: RgbTuple = [13, 16, 20];
    return {
      isDark: false,
      accent: 'rgb(37, 99, 235)',
      accentRgb,
      accentNorm: norm(accentRgb),
      info: 'rgb(11, 165, 236)',
      infoRgb,
      infoNorm: norm(infoRgb),
      success: 'rgb(18, 183, 106)',
      successRgb: [18, 183, 106],
      warning: 'rgb(247, 144, 9)',
      warningRgb: [247, 144, 9],
      danger: 'rgb(240, 68, 56)',
      dangerRgb: [240, 68, 56],
      fg: 'rgb(13, 17, 23)',
      fgRgb: [13, 17, 23],
      fgMuted: 'rgb(138, 144, 156)',
      bg: 'rgb(246, 247, 249)',
      bgNorm: norm(bgRgb),
      surface: 'rgb(255, 255, 255)',
      surfaceNorm: norm(surfaceRgb),
      termBg: 'rgb(13, 16, 20)',
      termBgNorm: norm(termBgRgb),
      termFg: 'rgb(215, 218, 224)',
      termGreen: 'rgb(126, 198, 153)',
      termGreenRgb: [126, 198, 153],
      termMuted: 'rgb(147, 156, 173)',
      termMutedRgb: [147, 156, 173],
    };
  }

  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const isDark = root.dataset.theme === 'dark';

  const accent = readVar(styles, '--accent', isDark ? 'rgb(91, 140, 255)' : 'rgb(37, 99, 235)');
  const accentRgb = parseColorToRgb(accent, isDark ? [91, 140, 255] : [37, 99, 235]);
  const info = readVar(styles, '--info', 'rgb(11, 165, 236)');
  const infoRgb = parseColorToRgb(info, [11, 165, 236]);
  const success = readVar(styles, '--success', 'rgb(18, 183, 106)');
  const successRgb = parseColorToRgb(success, [18, 183, 106]);
  const warning = readVar(styles, '--warning', 'rgb(247, 144, 9)');
  const warningRgb = parseColorToRgb(warning, [247, 144, 9]);
  const danger = readVar(styles, '--danger', 'rgb(240, 68, 56)');
  const dangerRgb = parseColorToRgb(danger, [240, 68, 56]);
  const fg = readVar(styles, '--fg', isDark ? 'rgb(236, 238, 241)' : 'rgb(13, 17, 23)');
  const fgRgb = parseColorToRgb(fg, isDark ? [236, 238, 241] : [13, 17, 23]);
  const fgMuted = readVar(styles, '--fg-3', 'rgb(138, 144, 156)');
  const bg = readVar(styles, '--bg', isDark ? 'rgb(11, 12, 15)' : 'rgb(246, 247, 249)');
  const bgRgb = parseColorToRgb(bg, isDark ? [11, 12, 15] : [246, 247, 249]);
  const surface = readVar(styles, '--surface', isDark ? 'rgb(18, 20, 24)' : 'rgb(255, 255, 255)');
  const surfaceRgb = parseColorToRgb(surface, isDark ? [18, 20, 24] : [255, 255, 255]);
  const termBg = readVar(styles, '--term-bg', 'rgb(13, 16, 20)');
  const termBgRgb = parseColorToRgb(termBg, [13, 16, 20]);
  const termFg = readVar(styles, '--term-fg', 'rgb(215, 218, 224)');
  const termGreen = readVar(styles, '--term-green', 'rgb(126, 198, 153)');
  const termGreenRgb = parseColorToRgb(termGreen, [126, 198, 153]);
  const termMuted = readVar(styles, '--term-fg-muted', 'rgb(147, 156, 173)');
  const termMutedRgb = parseColorToRgb(termMuted, [147, 156, 173]);

  return {
    isDark,
    accent,
    accentRgb,
    accentNorm: norm(accentRgb),
    info,
    infoRgb,
    infoNorm: norm(infoRgb),
    success,
    successRgb,
    warning,
    warningRgb,
    danger,
    dangerRgb,
    fg,
    fgRgb,
    fgMuted,
    bg,
    bgNorm: norm(bgRgb),
    surface,
    surfaceNorm: norm(surfaceRgb),
    termBg,
    termBgNorm: norm(termBgRgb),
    termFg,
    termGreen,
    termGreenRgb,
    termMuted,
    termMutedRgb,
  };
}

/**
 * 动态读取 CSS 设计令牌的 RGB 与归一化浮点色值，并在 <html data-theme> 变化时自动同步。
 * 供 WebGL / Canvas 2D / SVG 等 React Bits 特效组件使用。
 */
export function useThemeColors(): ThemeColorTokens {
  const [tokens, setTokens] = useState<ThemeColorTokens>(readThemeColorTokens);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const update = () => setTokens(readThemeColorTokens());
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  return tokens;
}
