import { useEffect, useRef } from 'react';

interface StackEntry {
  handler: () => void;
}

const escapeStack: StackEntry[] = [];
let listenerAttached = false;

function handleGlobalKeyDown(e: KeyboardEvent) {
  if (e.isComposing || e.key !== 'Escape' || escapeStack.length === 0) return;
  const top = escapeStack[escapeStack.length - 1];
  e.preventDefault();
  e.stopImmediatePropagation();
  top.handler();
}

function attachIfNeeded() {
  if (!listenerAttached && typeof window !== 'undefined') {
    window.addEventListener('keydown', handleGlobalKeyDown, true);
    listenerAttached = true;
  }
}

function detachIfEmpty() {
  if (listenerAttached && escapeStack.length === 0 && typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleGlobalKeyDown, true);
    listenerAttached = false;
  }
}

/**
 * 将 Escape 处理器注册到后进先出（LIFO）的捕获阶段栈中，确保按 Escape
 * 仅关闭最顶层的对话框、菜单或浮层。
 */
export function useEscapeKey(active: boolean, onEscape: () => void): void {
  const cbRef = useRef(onEscape);
  useEffect(() => {
    cbRef.current = onEscape;
  });

  useEffect(() => {
    if (!active) return;
    const entry: StackEntry = { handler: () => cbRef.current() };
    escapeStack.push(entry);
    attachIfNeeded();
    return () => {
      const idx = escapeStack.indexOf(entry);
      if (idx !== -1) escapeStack.splice(idx, 1);
      detachIfEmpty();
    };
  }, [active]);
}
