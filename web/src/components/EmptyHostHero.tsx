import type { ReactNode } from 'react';
import { Plus } from 'lucide-react';
import DevDeckLogo from './DevDeckLogo';
import { RiseText } from './fx/AnimatedText';
import BorderGlowCard from './fx/BorderGlowCard';
import DecryptedText from './fx/DecryptedText';
import Magnet from './fx/Magnet';
import StarBorderButton from './fx/StarBorderButton';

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
  statusCode?: string;
  features?: HeroFeature[];
  maxWidthClass?: string;
  onAction: () => void;
}

/** 未连接/空工作区状态下的蓝图仪表盘引导卡片。 */
export default function EmptyHostHero({
  title,
  description,
  actionLabel,
  secondaryAction,
  dangerAction,
  badge,
  subtitle,
  statusCode,
  features,
  maxWidthClass = 'max-w-[560px]',
  onAction,
}: Props) {
  return (
    <div className={`dv-stagger relative z-10 w-full ${maxWidthClass}`}>
      <BorderGlowCard corners className="overflow-hidden">
        {badge && (
          <div className="flex items-center justify-end gap-3 border-b border-[#DCE5F2] bg-[#F7FAFE] px-5 py-2 text-[11px] font-semibold text-slate-500">
            {badge}
          </div>
        )}

        {/* 主非对称仪表标题区 */}
        <div className="flex flex-col gap-5 px-6 py-7 sm:flex-row sm:items-start sm:gap-6 sm:px-8 sm:py-8">
          <div className="flex h-[74px] w-[74px] shrink-0 items-center justify-center rounded-[8px] border border-[#D4E2F4] bg-[#F4F8FF] p-2">
            <DevDeckLogo size={54} decorative />
          </div>

          <div className="min-w-0 flex-1 text-left">
            <h2 className="text-[22px] font-extrabold leading-tight tracking-[-0.025em] text-slate-900">
              <RiseText text={title} />
            </h2>
            {subtitle && (
              <p className="mt-1.5 text-[13px] font-medium text-slate-600">{subtitle}</p>
            )}

            <div className="mt-3.5 flex items-start gap-2 rounded-[6px] border border-[#DCE5F2] bg-[#F7FAFE] px-3 py-2 text-xs leading-5 text-slate-600">
              {statusCode && (
                <span className="font-mono-code mt-[1px] shrink-0 rounded-[4px] border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] font-bold leading-none text-[#2563EB]">
                  <DecryptedText text={statusCode} animateOnHover />
                </span>
              )}
              <span>{description}</span>
            </div>

            <div className="mt-5 flex flex-wrap items-center gap-3">
              <Magnet>
                <StarBorderButton type="button" onClick={onAction} className="h-9">
                  <Plus className="h-3.5 w-3.5" />
                  <span>{actionLabel}</span>
                </StarBorderButton>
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

        {/* 统一分隔线特性说明栏 */}
        {features && features.length > 0 && (
          <div className="grid grid-cols-1 divide-y divide-[#DCE5F2] border-t border-[#DCE5F2] bg-[#F7FAFE] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {features.map((f) => (
              <div
                key={f.title}
                className="px-5 py-4 text-left transition-colors hover:bg-white"
              >
                <div className="mb-1.5 flex items-center gap-2">
                  <span className="text-[#2563EB]">{f.icon}</span>
                  <div className="text-[13px] font-bold text-slate-900">{f.title}</div>
                </div>
                <p className="text-xs leading-5 text-slate-500">{f.desc}</p>
              </div>
            ))}
          </div>
        )}
      </BorderGlowCard>
    </div>
  );
}
