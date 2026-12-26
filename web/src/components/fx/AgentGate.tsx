import { ShieldAlert, ShieldCheck, type LucideIcon } from 'lucide-react';
import Badge from '../Badge';

interface Props {
  title: string;
  danger?: boolean;
  holdToConfirm?: boolean;
  scopeLabel?: string;
}

/**
 * React Bits Agent Gate 风格风险与作用范围审阅条：
 * - 在执行破坏性容器操作、SQL 变更或敏感凭据重置前，给出清晰的风险等级与审阅标识
 */
export default function AgentGateBadge({
  danger = false,
  holdToConfirm = false,
  scopeLabel,
}: Omit<Props, 'title'>) {
  const Icon: LucideIcon = danger ? ShieldAlert : ShieldCheck;
  const label = holdToConfirm ? '高危二次确认' : danger ? '破坏性操作' : '操作确认';
  const tone = danger || holdToConfirm ? 'danger' : 'warning';

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface-2/70 px-5 py-2 text-caption">
      <Badge tone={tone} dot>
        <Icon className="mr-0.5 h-3 w-3 shrink-0" />
        <span>{label}</span>
      </Badge>
      <span className="truncate text-fg-2">
        {scopeLabel ?? (holdToConfirm ? '需长按确认按钮才会下发执行' : '请核对目标与影响范围后继续')}
      </span>
    </div>
  );
}
