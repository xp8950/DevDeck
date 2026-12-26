import { useCallback, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import Badge from './Badge';
import DevDeckLogo from './DevDeckLogo';
import BlurText from './fx/BlurText';
import BorderGlow from './fx/BorderGlow';
import Magnet from './fx/Magnet';
import RotatingText from './fx/RotatingText';
import SpecularButton from './fx/SpecularButton';
import { useFxLevel } from './fx/useFxLevel';

interface HeroFeature {
  title: string;
  desc: string;
  icon: ReactNode;
}

interface Props {
  title: string;
  description: string;
  actionLabel: string;
  secondaryAction?: {
    label: string;
    icon?: ReactNode;
    onClick: () => void;
  };
  dangerAction?: {
    label: string;
    icon?: ReactNode;
    onClick: () => void;
  };
  badge?: ReactNode;
  subtitle?: ReactNode;
  rotatingSubtitles?: ReadonlyArray<string>;
  statusCode?: string;
  features?: HeroFeature[];
  maxWidthClass?: string;
  onAction: () => void;
}

/** 未连接/空工作区状态下的高质感引导卡片（集成 BlurText、RotatingText 与克制主 CTA）。 */
export default function EmptyHostHero({
  title,
  description,
  actionLabel,
  secondaryAction,
  dangerAction,
  badge,
  subtitle,
  rotatingSubtitles,
  statusCode,
  features,
  maxWidthClass = 'max-w-[580px]',
  onAction,
}: Props) {
  const { enabled, isVivid } = useFxLevel();
  const handleMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100;
    const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100;
    e.currentTarget.style.setProperty('--p-x', `${x.toFixed(1)}%`);
    e.currentTarget.style.setProperty('--p-y', `${y.toFixed(1)}%`);
  }, []);

  return (
    <BorderGlow
      introSweep
      radius="var(--r-lg)"
      intensity={0.95}
      className={`dv-view-in relative z-10 w-full ${maxWidthClass}`}
    >
      <div
        onPointerMove={enabled ? handleMove : undefined}
        className="dv-panel group relative overflow-hidden"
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
        <div className="relative z-10">
        {badge && (
          <div className="flex items-center justify-end gap-3 border-b border-line bg-surface-2/80 px-5 py-2 text-caption font-medium text-fg-3">
            {badge}
          </div>
        )}

        <div className="flex flex-col gap-5 px-6 py-7 sm:flex-row sm:items-start sm:gap-6 sm:px-8 sm:py-8">
          <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-lg border border-line bg-surface-2 p-2 shadow-xs">
            <DevDeckLogo size={46} decorative />
          </div>

          <div className="min-w-0 flex-1 text-left">
            <h2 className="text-xl font-semibold text-fg">
              <BlurText text={title} />
            </h2>
            {rotatingSubtitles && rotatingSubtitles.length > 0 ? (
              <div className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-fg-2">
                <RotatingText
                  texts={rotatingSubtitles}
                  className="font-medium text-accent-fg"
                />
                {subtitle && <span className="text-xs text-fg-3">· {subtitle}</span>}
              </div>
            ) : (
              subtitle && <p className="mt-1 text-sm text-fg-2">{subtitle}</p>
            )}

            <div className="mt-3.5 flex items-start gap-2 rounded-md border border-line bg-surface-2 px-3 py-2 text-xs leading-5 text-fg-2">
              {statusCode && (
                <Badge tone="neutral" mono className="mt-0.5">
                  {statusCode}
                </Badge>
              )}
              <span>{description}</span>
            </div>

            <div className="mt-5 flex flex-wrap items-center gap-2.5">
              <Magnet strength={0.09} maxOffset={2.5}>
                <SpecularButton
                  type="button"
                  onClick={onAction}
                  className={`h-9 px-4 ${isVivid ? 'ring-1 ring-accent-border shadow-sm' : ''}`}
                >
                  <Plus className="h-4 w-4" />
                  <span>{actionLabel}</span>
                </SpecularButton>
              </Magnet>
              {secondaryAction && (
                <button
                  type="button"
                  onClick={secondaryAction.onClick}
                  className="dv-btn-secondary h-9"
                >
                  {secondaryAction.icon}
                  <span>{secondaryAction.label}</span>
                </button>
              )}
              {dangerAction && (
                <button
                  type="button"
                  onClick={dangerAction.onClick}
                  className="dv-btn-danger h-9"
                >
                  {dangerAction.icon}
                  <span>{dangerAction.label}</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {features && features.length > 0 && (
          <div className="grid grid-cols-1 divide-y divide-line border-t border-line bg-surface-2/85 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {features.map((f) => (
              <div
                key={f.title}
                className="px-5 py-4 text-left transition-colors hover:bg-surface"
              >
                <div className="mb-1.5 flex items-center gap-2">
                  <span className="text-fg-2">{f.icon}</span>
                  <div className="text-sm font-semibold text-fg">{f.title}</div>
                </div>
                <p className="text-xs leading-5 text-fg-3">{f.desc}</p>
              </div>
            ))}
          </div>
        )}
        </div>
      </div>
    </BorderGlow>
  );
}
