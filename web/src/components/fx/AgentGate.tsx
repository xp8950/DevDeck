import { ShieldAlert } from 'lucide-react';
import Badge from '../Badge';

interface Props {
  scopeLabel?: string;
}

/** 高危长按二次确认前的精简提示条。 */
export default function AgentGateBadge({ scopeLabel }: Props) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface-2/70 px-5 py-2 text-caption">
      <Badge tone="danger">
        <ShieldAlert className="mr-1 h-3 w-3 shrink-0" />
        <span>高危操作</span>
      </Badge>
      <span className="truncate text-fg-2">
        {scopeLabel ?? '需长按下方按钮才会执行'}
      </span>
    </div>
  );
}
