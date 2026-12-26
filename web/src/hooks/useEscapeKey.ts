import { useEffect, useRef } from 'react';

interface StackEntry {
  handler: () => void;
}

const escapeStack: StackEntry[] = [];
let listenerAttached = false;

function handleGlobalKeyDown(e: KeyboardEvent) {
  if (e.isComposing || e.key !== 'Escape' || e.defaultPrevented || escapeStack.length === 0) {
    return;
  }
  // 若内联编辑框在自身的 onKeyDown 中已消费 Escape 并同步卸载了当前节点，则不再冒泡关闭外层弹窗。
  if (e.target instanceof Node && !e.target.isConnected) {
    return;
  }
  const top = escapeStack[escapeStack.length - 1];
  e.preventDefault();
  e.stopPropagation();
  top.handler();
}

function attachIfNeeded() {
  if (!listenerAttached && typeof window !== 'undefined') {
    window.addEventListener('keydown', handleGlobalKeyDown, false);
    listenerAttached = true;
  }
}

function detachIfEmpty() {
  if (listenerAttached && escapeStack.length === 0 && typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleGlobalKeyDown, false);
    listenerAttached = false;
  }
}

/**
 * 将 Escape 处理器注册到后进先出（LIFO）的冒泡阶段栈中，让内联输入框优先消费 Escape，
 * 未被拦截时仅关闭最顶层的对话框、菜单或浮层。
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
