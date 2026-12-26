import { useCallback, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import Badge from './Badge';
import BlurText from './fx/BlurText';
import BorderGlow from './fx/BorderGlow';
import DotField from './fx/DotField';
import { useFxLevel } from './fx/useFxLevel';

interface Props {
  icon: ReactNode;
  title: string;
  description?: string;
  tags?: ReadonlyArray<string>;
  extra?: ReactNode;
  action?: ReactNode;
  /** stage: 独立居中的旗舰级 React Bits 引导卡（BorderGlow + 网格聚光灯 + 激光顶沿）；embedded: 嵌入表格内部的轻量同源空态。 */
  variant?: 'stage' | 'embedded';
  className?: string;
}

/**
 * 全站统一空状态与引导卡（React Bits 同源视觉 DNA）：
 * BorderGlow 锥形追光边框 + .dv-panel 黑曜石/陶瓷细高光 + .dv-hero-grid-bg 蓝图网格 +
 * .dv-hero-spotlight + .dv-hero-laser-bezel + DotField 悬浮微点阵光环 + BlurText 标题。
 */
export default function EmptyState({
  icon,
  title,
  description,
  tags,
  extra,
  action,
  variant = 'stage',
  className = '',
}: Props) {
  const { enabled } = useFxLevel();

  const handleMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100;
    const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100;
    e.currentTarget.style.setProperty('--p-x', `${x.toFixed(1)}%`);
    e.currentTarget.style.setProperty('--p-y', `${y.toFixed(1)}%`);
  }, []);

  const innerContent = (
    <>
      <DotField className="mb-2">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-line bg-surface text-accent-fg shadow-xs">
          {icon}
        </div>
      </DotField>
      <h2 className="text-base font-semibold tracking-tight text-fg">
        <BlurText text={title} />
      </h2>
      {description && (
        <p className="mx-auto mt-1.5 max-w-[34ch] text-pretty text-xs leading-relaxed text-fg-3">
          {description}
        </p>
      )}
      {tags && tags.length > 0 && (
        <div className="mt-3.5 flex flex-wrap items-center justify-center gap-1.5">
          {tags.map((tag) => (
            <Badge key={tag} tone="neutral" className="h-[22px] text-[11px]">
              {tag}
            </Badge>
          ))}
        </div>
      )}
      {extra && <div className="mt-4 w-full">{extra}</div>}
      {action && (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">{action}</div>
      )}
    </>
  );

  if (variant === 'embedded') {
    return (
      <div
        onPointerMove={enabled ? handleMove : undefined}
        className={`dv-panel-stage group relative flex flex-col items-center justify-center overflow-hidden rounded-lg px-6 py-12 text-center ${className}`}
      >
        {enabled && (
          <div
            aria-hidden="true"
            className="dv-panel-pointer-glow pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
          />
        )}
        <div className="relative z-10 flex w-full flex-col items-center">{innerContent}</div>
      </div>
    );
  }

  return (
    <BorderGlow
      introSweep
      radius="var(--r-lg)"
      intensity={0.9}
      className={`w-full max-w-[460px] ${className}`}
    >
      <div
        onPointerMove={enabled ? handleMove : undefined}
        className="dv-panel group relative flex w-full flex-col items-center overflow-hidden px-8 py-8 text-center"
      >
        <div aria-hidden="true" className="dv-hero-grid-bg pointer-events-none absolute inset-0" />
        <div aria-hidden="true" className="dv-hero-spotlight pointer-events-none absolute inset-0" />
        {enabled && <div aria-hidden="true" className="dv-hero-laser-bezel" />}
        {enabled && (
          <div
            aria-hidden="true"
            className="dv-panel-pointer-glow pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
          />
        )}
        <div className="relative z-10 flex w-full flex-col items-center">{innerContent}</div>
      </div>
    </BorderGlow>
  );
}
