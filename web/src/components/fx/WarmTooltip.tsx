import {
  cloneElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useFxLevel } from './useFxLevel';

interface WarmGroupCtx {
  warmUntilRef: React.MutableRefObject<number>;
  activeId: string | null;
  setActiveId: (id: string | null) => void;
  delayMs: number;
  warmWindowMs: number;
}

const WarmTooltipContext = createContext<WarmGroupCtx | null>(null);

/** 工具栏共享热窗提示组：首显延时防误触，热窗内相邻瞬开。 */
export function WarmTooltipGroup({
  delayMs = 380,
  warmWindowMs = 320,
  children,
}: {
  delayMs?: number;
  warmWindowMs?: number;
  children: ReactNode;
}) {
  const warmUntilRef = useRef(0);
  const [activeId, setActiveId] = useState<string | null>(null);

  return (
    <WarmTooltipContext.Provider
      value={{ warmUntilRef, activeId, setActiveId, delayMs, warmWindowMs }}
    >
      {children}
    </WarmTooltipContext.Provider>
  );
}

interface Props {
  content: ReactNode;
  shortcut?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  delayMs?: number;
  children: ReactElement<Record<string, any>>;
}

export default function WarmTooltip({
  content,
  shortcut,
  side = 'bottom',
  align = 'center',
  delayMs,
  children,
}: Props) {
  const { enabled } = useFxLevel();
  const group = useContext(WarmTooltipContext);
  const groupRef = useRef(group);
  groupRef.current = group;

  const id = useId();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string } | null>(null);
  const timerRef = useRef<number | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const computePos = useCallback(
    (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      const gap = 8;
      if (side === 'left') {
        return { left: r.left - gap, top: r.top + r.height / 2, origin: 'right center' };
      }
      if (side === 'right') {
        return { left: r.right + gap, top: r.top + r.height / 2, origin: 'left center' };
      }
      const x = align === 'start' ? r.left : align === 'end' ? r.right : r.left + r.width / 2;
      const originX = align === 'start' ? 'left' : align === 'end' ? 'right' : 'center';
      if (side === 'top') {
        return { left: x, top: r.top - gap, origin: `bottom ${originX}` };
      }
      return { left: x, top: r.bottom + gap, origin: `top ${originX}` };
    },
    [side, align],
  );

  const show = (el: HTMLElement) => {
    clearTimer();
    triggerRef.current = el;
    const isWarm = group ? Date.now() < group.warmUntilRef.current || group.activeId !== null : false;
    const wait = isWarm ? 0 : (delayMs ?? group?.delayMs ?? 380);

    const openNow = () => {
      if (!triggerRef.current || !triggerRef.current.isConnected) return;
      setPos(computePos(triggerRef.current));
      setOpen(true);
      groupRef.current?.setActiveId(id);
    };

    if (wait <= 0) openNow();
    else timerRef.current = window.setTimeout(openNow, wait);
  };

  const hide = useCallback(() => {
    clearTimer();
    if (open) {
      const g = groupRef.current;
      if (g) {
        g.warmUntilRef.current = Date.now() + g.warmWindowMs;
        if (g.activeId === id) g.setActiveId(null);
      }
    }
    setOpen(false);
  }, [clearTimer, id, open]);

  // 卸载清理定时器，并在自身处于激活态时复位组内 activeId
  useEffect(() => {
    return () => {
      clearTimer();
      const g = groupRef.current;
      if (g && g.activeId === id) {
        g.setActiveId(null);
      }
    };
  }, [clearTimer, id]);

  useEffect(() => {
    if (!open) return;
    const onScrollOrBlur = () => hide();
    window.addEventListener('scroll', onScrollOrBlur, true);
    window.addEventListener('blur', onScrollOrBlur);
    return () => {
      window.removeEventListener('scroll', onScrollOrBlur, true);
      window.removeEventListener('blur', onScrollOrBlur);
    };
  }, [hide, open]);

  const origEnter = children.props.onMouseEnter as ((e: React.MouseEvent<HTMLElement>) => void) | undefined;
  const origLeave = children.props.onMouseLeave as ((e: React.MouseEvent<HTMLElement>) => void) | undefined;
  const origFocus = children.props.onFocus as ((e: React.FocusEvent<HTMLElement>) => void) | undefined;
  const origBlur = children.props.onBlur as ((e: React.FocusEvent<HTMLElement>) => void) | undefined;

  const horizAlignCls =
    align === 'start' ? '' : align === 'end' ? '-translate-x-full' : '-translate-x-1/2';
  const transformCls =
    side === 'top'
      ? `${horizAlignCls} -translate-y-full`
      : side === 'left'
        ? '-translate-x-full -translate-y-1/2'
        : side === 'right'
          ? '-translate-y-1/2'
          : horizAlignCls;

  const cloned = cloneElement(children, {
    'aria-describedby': open ? id : children.props['aria-describedby'],
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
      origEnter?.(e);
      show(e.currentTarget);
    },
    onMouseLeave: (e: React.MouseEvent<HTMLElement>) => {
      origLeave?.(e);
      hide();
    },
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      origFocus?.(e);
      show(e.currentTarget);
    },
    onBlur: (e: React.FocusEvent<HTMLElement>) => {
      origBlur?.(e);
      hide();
    },
  });

  return (
    <>
      {cloned}
      {open &&
        pos &&
        createPortal(
          <div
            id={id}
            role="tooltip"
            style={{ left: pos.left, top: pos.top, transformOrigin: pos.origin }}
            className={`pointer-events-none fixed z-[100] inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-line bg-surface/95 px-2 py-1 text-caption font-medium leading-none text-fg shadow-lg backdrop-blur-md ${transformCls} ${
              enabled ? 'dv-rise-in' : ''
            }`}
          >
            <span>{content}</span>
            {shortcut && (
              <kbd className="font-mono-code rounded border border-line bg-sunken px-1 py-0.5 text-[10px] leading-none text-fg-3">
                {shortcut}
              </kbd>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
