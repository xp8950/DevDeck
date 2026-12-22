import { useState } from 'react';
import type { LogFontSize } from '../types';

const STORAGE_KEY = 'devdeck_log_font_size';
export const LOG_FONT_SIZES: LogFontSize[] = [12, 13, 14];

function readInitialSize(): LogFontSize {
  try {
    const raw = Number(window.localStorage.getItem(STORAGE_KEY));
    if (LOG_FONT_SIZES.includes(raw as LogFontSize)) return raw as LogFontSize;
  } catch {
    // 忽略受限 WebView 环境下的存储访问错误。
  }
  return 13;
}

/** 在单容器与聚合日志视图间共享并持久化的字号状态。 */
export function useLogFontSize(): [LogFontSize, (next: LogFontSize) => void] {
  const [size, setSizeState] = useState<LogFontSize>(readInitialSize);

  const setSize = (next: LogFontSize) => {
    setSizeState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      // 忽略持久化写入失败。
    }
  };

  return [size, setSize];
}
