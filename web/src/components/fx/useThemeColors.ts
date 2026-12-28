import { useEffect, useState } from 'react';

type RgbTuple = [number, number, number];

interface ThemeColorTokens {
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

function readThemeColorTokens(): ThemeColorTokens {
  if (typeof document === 'undefined') {
    const accentRgb: RgbTuple = [37, 99, 235];
    const infoRgb: RgbTuple = [11, 165, 236];
    const bgRgb: RgbTuple = [246, 247, 249];
    const termBgRgb: RgbTuple = [13, 16, 20];
    return {
      isDark: false,
      accentRgb,
      accentNorm: norm(accentRgb),
      infoRgb,
      infoNorm: norm(infoRgb),
      dangerRgb: [240, 68, 56],
      bgNorm: norm(bgRgb),
      termBgNorm: norm(termBgRgb),
      termGreenRgb: [126, 198, 153],
      termMutedRgb: [147, 156, 173],
    };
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

/** 动态读取主题令牌的 RGB 与归一化色值，供 WebGL / Canvas / SVG 特效同步使用。 */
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
