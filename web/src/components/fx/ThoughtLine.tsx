/** 推理与步骤实时轨迹头：执行中带秒表展开，隐藏时停表并在恢复可见时同步时间戳，完成后平滑折叠。 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react';
import { useFxLevel } from './useFxLevel';
import StatusMark from './StatusMark';

interface Props {
  /** 是否仍在运行中。 */
  working: boolean;
  /** 运行中展示的动态文案。 */
  label: string;
  /** 完成后收束成的摘要文案。 */
  doneLabel?: string;
  /** 外部已有耗时（秒）；未传则在运行态内置秒表计时。 */
  elapsedSec?: number;
  /** 是否在完成时自动折叠内容区（默认 true）。 */
  collapseOnSettle?: boolean;
  /** 右侧附加操作区（如停止生成按钮）。 */
  trailing?: ReactNode;
  /** 折叠/展开区内容（如工具调用链条或步骤输出）。 */
  children?: ReactNode;
  compact?: boolean;
  className?: string;
}

export default function ThoughtLine({
  working,
  label,
  doneLabel,
  elapsedSec,
  collapseOnSettle = true,
  trailing,
  children,
  compact = false,
  className = '',
}: Props) {
  const { enabled } = useFxLevel();
  const hasBody = Boolean(children);
  const [open, setOpen] = useState(working);
  const [internalSec, setInternalSec] = useState(0);
  const prevWorkingRef = useRef(working);

  useEffect(() => {
    if (working) {
      setOpen(true);
    } else if (prevWorkingRef.current && collapseOnSettle) {
      setOpen(false);
    }
    prevWorkingRef.current = working;
  }, [working, collapseOnSettle]);

  useEffect(() => {
    if (!working || elapsedSec !== undefined) return;

    const startedAt = Date.now();
    setInternalSec(0);
    let timerId: number | null = null;

    const stopTimer = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const startTimer = () => {
      if (document.hidden || timerId !== null) return;
      setInternalSec(Math.floor((Date.now() - startedAt) / 1000));
      timerId = window.setInterval(() => {
        if (document.hidden) {
          stopTimer();
          return;
        }
        setInternalSec(Math.floor((Date.now() - startedAt) / 1000));
      }, 500);
    };

    const onVisibility = () => {
      if (document.hidden) stopTimer();
      else startTimer();
    };

    startTimer();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [working, elapsedSec]);

  const shownSec = elapsedSec !== undefined ? elapsedSec : internalSec;
  const headingText = working ? label : doneLabel || label;

  return (
    <div className={className}>
      <div
        className={`flex items-center justify-between gap-2 ${
          compact ? 'px-3 py-2' : 'px-4 py-2.5'
        }`}
      >
        <button
          type="button"
          disabled={!hasBody}
          aria-expanded={hasBody ? open : undefined}
          onClick={() => {
            if (hasBody) setOpen((v) => !v);
          }}
          className={`flex min-w-0 flex-1 items-center gap-2 text-left ${
            hasBody ? 'cursor-pointer hover:text-fg' : 'cursor-default'
          }`}
        >
          {working ? (
            <StatusMark status="running" size={compact ? 14 : 16} />
          ) : (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
          )}
          <span
            className={`truncate text-xs font-medium ${
              working
                ? enabled
                  ? 'dv-thought-shimmer font-semibold'
                  : 'font-semibold text-fg'
                : 'text-fg-2'
            }`}
          >
            {headingText}
          </span>
          {shownSec > 0 && (
            <span className="font-mono-code tabular-nums shrink-0 text-caption text-fg-3">
              {shownSec}s
            </span>
          )}
          {hasBody && (
            <span className="ml-0.5 inline-flex shrink-0 text-fg-3">
              {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </span>
          )}
        </button>
        {trailing && <div className="shrink-0">{trailing}</div>}
      </div>
      {hasBody && open && <div className="border-t border-line/70">{children}</div>}
    </div>
  );
}
