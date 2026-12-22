import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

export type TermConnState = 'connecting' | 'connected' | 'closed';

export interface XTermSessionHandle {
  send: (data: string) => void;
  focus: () => void;
  clear: () => void;
  fit: () => void;
  isAlternateBuffer: () => boolean;
}

interface Props {
  buildWsUrl: (cols: number, rows: number) => string;
  connectKey: string;
  visible?: boolean;
  onStateChange?: (state: TermConnState) => void;
  onInput?: (data: string) => void;
  onOutput?: (text: string) => void;
  customKeyEventHandler?: (ev: KeyboardEvent) => boolean;
}

const XTERM_THEME = {
  background: '#181C24',
  foreground: '#E5E7EB',
  cursor: '#60A5FA',
  selectionBackground: '#2563EB66',
  black: '#1F2937',
  red: '#F87171',
  green: '#4ADE80',
  yellow: '#FBBF24',
  blue: '#60A5FA',
  magenta: '#C084FC',
  cyan: '#22D3EE',
  white: '#F8FAFC',
};

const XTermSession = forwardRef<XTermSessionHandle, Props>(function XTermSession(
  {
    buildWsUrl,
    connectKey,
    visible = true,
    onStateChange,
    onInput,
    onOutput,
    customKeyEventHandler,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  // 通过 ref 保存易变回调，避免切换提示/状态时重连 WebSocket。
  const buildWsUrlRef = useRef(buildWsUrl);
  const onStateChangeRef = useRef(onStateChange);
  const onInputRef = useRef(onInput);
  const onOutputRef = useRef(onOutput);
  const customKeyRef = useRef(customKeyEventHandler);
  const visibleRef = useRef(visible);

  useEffect(() => {
    buildWsUrlRef.current = buildWsUrl;
    onStateChangeRef.current = onStateChange;
    onInputRef.current = onInput;
    onOutputRef.current = onOutput;
    customKeyRef.current = customKeyEventHandler;
    visibleRef.current = visible;
  });

  const safeFit = () => {
    const el = containerRef.current;
    const fit = fitRef.current;
    if (!el || !fit || el.clientWidth < 10 || el.clientHeight < 10) return;
    try {
      fit.fit();
    } catch {
      // 忽略显隐切换或卸载瞬间的 fit 竞态错误。
    }
  };

  useImperativeHandle(ref, () => ({
    send: (data: string) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(data);
    },
    focus: () => {
      termRef.current?.focus();
    },
    clear: () => {
      termRef.current?.clear();
    },
    fit: () => {
      safeFit();
      const ws = wsRef.current;
      const term = termRef.current;
      if (ws && term && ws.readyState === WebSocket.OPEN && term.cols >= 20 && term.rows >= 5) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    },
    isAlternateBuffer: () => termRef.current?.buffer.active.type === 'alternate',
  }));

  // 从隐藏标签页切回时重新适配终端尺寸并聚焦。
  useEffect(() => {
    if (!visible || !fitRef.current || !containerRef.current) return;
    const raf = requestAnimationFrame(() => {
      safeFit();
      const ws = wsRef.current;
      const term = termRef.current;
      if (ws && term && ws.readyState === WebSocket.OPEN && term.cols >= 20 && term.rows >= 5) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
      term?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [visible]);

  useEffect(() => {
    if (!containerRef.current) return;
    let disposed = false;

    const term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontSize: 13,
      lineHeight: 1.28,
      fontFamily: '"JetBrains Mono", "Cascadia Mono", Consolas, monospace',
      theme: XTERM_THEME,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.attachCustomKeyEventHandler((ev) => {
      if (customKeyRef.current) {
        return customKeyRef.current(ev);
      }
      return true;
    });
    term.open(containerRef.current);
    fitRef.current = fitAddon;
    termRef.current = term;

    safeFit();

    onStateChangeRef.current?.('connecting');
    const url = buildWsUrlRef.current(Math.max(20, term.cols), Math.max(5, term.rows));
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    const decoder = new TextDecoder();
    let markedConnected = false;
    let closedMsgShown = false;
    let connectTimer = 0;

    const clearConnectTimer = () => {
      if (connectTimer) {
        window.clearTimeout(connectTimer);
        connectTimer = 0;
      }
    };

    ws.onopen = () => {
      if (disposed) return;
      ws.send(JSON.stringify({ type: 'resize', cols: Math.max(20, term.cols), rows: Math.max(5, term.rows) }));
      connectTimer = window.setTimeout(() => {
        connectTimer = 0;
        if (!disposed && !markedConnected && ws.readyState === WebSocket.OPEN) {
          markedConnected = true;
          onStateChangeRef.current?.('connected');
          if (visibleRef.current) term.focus();
        }
      }, 280);
    };
    ws.onmessage = (ev) => {
      if (disposed) return;
      clearConnectTimer();
      if (!markedConnected) {
        markedConnected = true;
        onStateChangeRef.current?.('connected');
        if (visibleRef.current) term.focus();
      }
      if (typeof ev.data === 'string') {
        term.write(ev.data);
        onOutputRef.current?.(ev.data);
      } else {
        const text = decoder.decode(new Uint8Array(ev.data), { stream: true });
        term.write(text);
        if (text) onOutputRef.current?.(text);
      }
    };
    ws.onclose = () => {
      if (disposed) return;
      clearConnectTimer();
      const tail = decoder.decode();
      if (tail) {
        term.write(tail);
        onOutputRef.current?.(tail);
      }
      onStateChangeRef.current?.('closed');
      if (!closedMsgShown) {
        closedMsgShown = true;
        term.writeln('\r\n\x1b[90m[终端会话已断开]\x1b[0m');
      }
    };
    ws.onerror = () => {
      if (disposed) return;
      clearConnectTimer();
      onStateChangeRef.current?.('closed');
      if (!closedMsgShown) {
        closedMsgShown = true;
        term.writeln('\r\n\x1b[31m[WebSocket 连接失败]\x1b[0m');
      }
    };

    const disp = term.onData((data) => {
      if (!disposed && ws.readyState === WebSocket.OPEN) {
        onInputRef.current?.(data);
        ws.send(data);
      }
    });

    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (disposed) return;
        safeFit();
        if (ws.readyState === WebSocket.OPEN && term.cols >= 20 && term.rows >= 5) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      });
    });
    ro.observe(containerRef.current);

    return () => {
      disposed = true;
      if (connectTimer) window.clearTimeout(connectTimer);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      ro.disconnect();
      disp.dispose();
      ws.close();
      term.dispose();
      wsRef.current = null;
      termRef.current = null;
      fitRef.current = null;
    };
  }, [connectKey]);

  return <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden bg-[#181C24] px-3 py-1.5" />;
});

export default XTermSession;
