import { Copy, Sparkles, X } from 'lucide-react';
import type { AIAnalysis, NotifyFn } from '../types';
import { copyWithNotify, formatDateTime } from '../utils';
import SimpleMarkdown from './SimpleMarkdown';

interface Props {
  analyses: AIAnalysis[];
  activeAnalysis: AIAnalysis;
  open: boolean;
  onSelect: (id: string) => void;
  onToggleOpen: (open: boolean) => void;
  onNotify: NotifyFn;
}

/** 工作流单次运行的 AI 诊断报告卡片，支持切换历史分析记录与一键复制。 */
export default function AIAnalysisPanel({
  analyses,
  activeAnalysis,
  open,
  onSelect,
  onToggleOpen,
  onNotify,
}: Props) {
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => onToggleOpen(true)}
        className="flex w-full items-center justify-between gap-2 rounded-[8px] border border-blue-200 bg-[#F4F8FF] px-3.5 py-2 text-left text-xs text-[#2563EB] transition hover:bg-blue-50"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold">
          <Sparkles className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            展开最近 AI 诊断报告（{analyses.length} 份 · {activeAnalysis.model}）
          </span>
        </span>
        <span className="font-mono-code shrink-0 text-[11px] text-slate-500">
          {formatDateTime(activeAnalysis.createdAt)}
        </span>
      </button>
    );
  }

  return (
    <div className="dv-card overflow-hidden border-blue-200">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE5F2] bg-[#F4F8FF] px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#2563EB]" />
          <span className="shrink-0 text-xs font-bold text-slate-900">AI 诊断报告</span>
          <span className="font-mono-code inline-flex h-5 shrink-0 items-center rounded-[4px] bg-blue-100/80 px-1.5 text-[11px] font-medium text-[#2563EB]">
            {activeAnalysis.model}
          </span>
          <span title={activeAnalysis.promptSummary} className="min-w-0 flex-1 truncate text-[11px] text-slate-500">
            {activeAnalysis.promptSummary}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono-code text-[11px] text-slate-500">
            {formatDateTime(activeAnalysis.createdAt)} · {activeAnalysis.inputTokens + activeAnalysis.outputTokens} Token
          </span>
          <button
            type="button"
            onClick={() =>
              void copyWithNotify(activeAnalysis.resultMarkdown, '已复制 AI 诊断报告', onNotify)
            }
            className="dv-btn-tint-xs"
          >
            <Copy className="h-3 w-3" />
            复制
          </button>
          <button
            type="button"
            aria-label="收起 AI 诊断报告"
            title="收起报告"
            onClick={() => onToggleOpen(false)}
            className="inline-flex h-6 w-6 items-center justify-center rounded-[6px] text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-700"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      {analyses.length > 1 && (
        <div className="flex items-center gap-1.5 overflow-x-auto border-b border-[#E7EEF7] bg-white px-4 py-2">
          {analyses.slice(0, 6).map((an) => (
            <button
              key={an.id}
              type="button"
              onClick={() => onSelect(an.id)}
              title={an.promptSummary}
              className={`max-w-[200px] shrink-0 truncate rounded-[4px] border px-2 py-0.5 text-[11px] transition ${
                an.id === activeAnalysis.id
                  ? 'border-[#2563EB] bg-blue-50 font-semibold text-[#2563EB]'
                  : 'border-[#E7EEF7] bg-[#F8FAFD] text-slate-600 hover:border-blue-200'
              }`}
            >
              {an.promptSummary}
            </button>
          ))}
        </div>
      )}
      <div className="p-4">
        <SimpleMarkdown content={activeAnalysis.resultMarkdown} />
      </div>
    </div>
  );
}
