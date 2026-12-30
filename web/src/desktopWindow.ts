/**
 * Windows 原生无边框 WebView2 窗口桥接工具。
 * 仅在原生桌面外壳注入 window.__devdeckDesktop 且存在 chrome.webview 时生效，浏览器模式自动静默跳过。
 */

interface WebViewHost {
  postMessage: (message: string) => void;
}

type DesktopGlobal = Window & {
  __devdeckDesktop?: boolean;
  __devdeckWindowState?: (maximized: boolean) => void;
  __devdeckNavigateAlert?: (workflowId: string, runId: string) => void;
  chrome?: { webview?: WebViewHost };
};

const CLOSE_TO_TRAY_STORAGE_KEY = 'devdeck_close_to_tray';

export function readCloseToTrayPreference(): boolean {
  try {
    const raw = localStorage.getItem(CLOSE_TO_TRAY_STORAGE_KEY);
    if (raw === '0') return false;
    return true;
  } catch {
    return true;
  }
}

export function persistCloseToTrayPreference(enabled: boolean): void {
  try {
    localStorage.setItem(CLOSE_TO_TRAY_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // 忽略本地存储异常
  }
}

function getDesktopGlobal(): DesktopGlobal | null {
  if (typeof window === 'undefined') return null;
  return window as DesktopGlobal;
}

export function isDesktopWindow(): boolean {
  const g = getDesktopGlobal();
  return Boolean(g?.__devdeckDesktop && g.chrome?.webview?.postMessage);
}

function postDesktopMessage(msg: string): void {
  const g = getDesktopGlobal();
  if (!g?.__devdeckDesktop) return;
  try {
    g.chrome?.webview?.postMessage(msg);
  } catch {
    // 忽略窗口关闭瞬间的通信异常
  }
}

export function minimizeDesktopWindow(): void {
  postDesktopMessage('win:minimize');
}

export function toggleMaximizeDesktopWindow(): void {
  postDesktopMessage('win:maximize');
}

export function closeDesktopWindow(): void {
  postDesktopMessage('win:close');
}

export function startDesktopWindowDrag(): void {
  postDesktopMessage('win:drag');
}

export function startDesktopWindowResize(edge: 'top' | 'topleft' | 'topright'): void {
  postDesktopMessage(`win:resize:${edge}`);
}

export function syncDesktopTheme(theme: 'dark' | 'light'): void {
  postDesktopMessage(theme === 'dark' ? 'win:theme:dark' : 'win:theme:light');
}

export function syncDesktopCloseToTray(enabled: boolean): void {
  postDesktopMessage(enabled ? 'win:tray:on' : 'win:tray:off');
}

/** 订阅后台定时巡检系统托盘通知点击事件，自动唤醒并跳转到目标工作流运行页。 */
export function subscribeDesktopAlertNavigation(
  onNavigate: (workflowId: string, runId: string) => void,
): () => void {
  const g = getDesktopGlobal();
  if (!g || !isDesktopWindow()) return () => {};
  g.__devdeckNavigateAlert = onNavigate;
  postDesktopMessage('win:sync-alert');
  return () => {
    if (g.__devdeckNavigateAlert === onNavigate) {
      delete g.__devdeckNavigateAlert;
    }
  };
}

function openExternalUrl(href: string): void {
  postDesktopMessage(`win:open:${href}`);
}

/** 订阅原生窗口最大化状态变化，并在挂载时主动拉取一次初始状态。 */
export function subscribeDesktopMaximized(onChange: (maximized: boolean) => void): () => void {
  const g = getDesktopGlobal();
  if (!g || !isDesktopWindow()) return () => {};
  g.__devdeckWindowState = onChange;
  postDesktopMessage('win:sync');
  return () => {
    if (g.__devdeckWindowState === onChange) {
      delete g.__devdeckWindowState;
    }
  };
}

/** 拦截 target="_blank" 外链点击，交由系统默认浏览器打开而不是弹出简陋 WebView 窗口。 */
export function installDesktopExternalLinkHandler(): () => void {
  if (typeof document === 'undefined' || !isDesktopWindow()) return () => {};
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const anchor = (e.target as HTMLElement | null)?.closest('a[href]') as HTMLAnchorElement | null;
    if (!anchor || anchor.hasAttribute('download')) return;
    if (anchor.target !== '_blank') return;
    const href = anchor.href;
    if (!href || (!href.startsWith('http://') && !href.startsWith('https://'))) return;
    e.preventDefault();
    openExternalUrl(href);
  };
  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}
