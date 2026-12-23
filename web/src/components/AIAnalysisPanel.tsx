import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Send,
  Settings,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { AIAnalysis, AIChatMessage, ErrorCluster, NotifyFn } from '../types';
import { copyWithNotify, formatDateTime } from '../utils';
import InlineAlert from './InlineAlert';
import SimpleMarkdown from './SimpleMarkdown';
import LatticeLoader from './fx/LatticeLoader';

interface Props {
  aiReady: boolean;
  modelLabel: string;
  workflowName: string;
  hasRun: boolean;
  activeClusterCount: number;
  analyses: AIAnalysis[];
  activeAnalysis: AIAnalysis | null;
  clusters: ErrorCluster[];
  busy: boolean;
  deleting?: boolean;
  pendingQuestion: string;
  errorMsg: string;
  onSelectAnalysis: (id: string) => void;
  onAnalyzeWholeRun: () => void;
  onSendQuestion: (question: string) => void;
  onDeleteAnalysis: (analysisId: string) => void;
  onClearAnalyses: () => void;
  onOpenAISettings: () => void;
  onBackToClusters: () => void;
  onNotify: NotifyFn;
}

const FOLLOW_UP_PROMPTS = [
  '给出容器内进一步排查命令',
  '结合本次 Git 提交分析关联代码',
  '如何修复或降噪这类日志？',
];

const STARTER_PROMPTS = [
  '分析本次运行高频日志是否正常',
  '结合 Git 快照检查近期代码改动风险',
  '给出该容器的重点健康核查命令',
];

function resolveMessages(analysis: AIAnalysis | null): AIChatMessage[] {
  if (!analysis) return [];
  if (Array.isArray(analysis.messages) && analysis.messages.length > 0) {
    return analysis.messages;
  }
  if (analysis.resultMarkdown) {
    return [
      {
        role: 'assistant',
        content: analysis.resultMarkdown,
        model: analysis.model,
        createdAt: analysis.createdAt,
      },
    ];
  }
  return [];
}

/** 工作流专属多轮 AI 诊断对话视图：点击解读立即进入实时生成流，并支持基于运行快照与聚类持续追问。 */
export default function AIAnalysisPanel({
  aiReady,
  modelLabel,
  workflowName,
  hasRun,
  activeClusterCount,
  analyses,
  activeAnalysis,
  clusters,
  busy,
  deleting = false,
  pendingQuestion,
  errorMsg,
  onSelectAnalysis,
  onAnalyzeWholeRun,
  onSendQuestion,
  onDeleteAnalysis,
  onClearAnalyses,
  onOpenAISettings,
  onBackToClusters,
  onNotify,
}: Props) {
  const [draft, setDraft] = useState('');
  const [sampleOpen, setSampleOpen] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const scrollEndRef = useRef<HTMLDivElement>(null);

  const messages = useMemo(() => resolveMessages(activeAnalysis), [activeAnalysis]);

  const linkedCluster = useMemo(() => {
    if (!activeAnalysis?.clusterId) return null;
    return clusters.find((c) => c.id === activeAnalysis.clusterId) ?? null;
  }, [activeAnalysis?.clusterId, clusters]);

  useEffect(() => {
    setSampleOpen(false);
  }, [activeAnalysis?.id]);

  useEffect(() => {
    if (!busy) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [busy]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, busy, pendingQuestion, activeAnalysis?.id]);

  const submitDraft = () => {
    const q = draft.trim();
    if (!q || busy) return;
    setDraft('');
    onSendQuestion(q);
  };

  if (!aiReady) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="dv-card w-full max-w-md px-7 py-7 text-center">
          <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-[10px] border border-[#D4E2F4] bg-[#F4F8FF] text-[#2563EB]">
            <Sparkles className="h-5 w-5" />
          </div>
          <p className="text-[15px] font-bold tracking-tight text-slate-900">尚未配置 AI 模型密钥</p>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
            填入 DeepSeek、OpenAI、Claude 或任意兼容接口的 API Key 后，即可对日志聚类与代码快照发起解读和多轮排障对话。
          </p>
          <button type="button" onClick={onOpenAISettings} className="dv-btn-primary mt-5">
            <Settings className="h-3.5 w-3.5" />
            配置 AI 接口
          </button>
        </div>
      </div>
    );
  }

  if (!hasRun) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="dv-card w-full max-w-md px-7 py-7 text-center">
          <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-[10px] border border-[#D4E2F4] bg-[#F4F8FF] text-[#2563EB]">
            <Sparkles className="h-5 w-5" />
          </div>
          <p className="text-[15px] font-bold tracking-tight text-slate-900">等待运行采集数据</p>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
            请先点击右上角「运行」采集一次容器日志与 Git 快照，随后即可在此进行 AI 解读与多轮对话。
          </p>
        </div>
      </div>
    );
  }

  const exportFullConversation = () => {
    if (!activeAnalysis) return;
    const text = messages
      .map((m) => (m.role === 'user' ? `**提问：** ${m.content}` : m.content))
      .join('\n\n---\n\n');
    void copyWithNotify(text, '已复制完整 AI 对话内容', onNotify);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#F7FAFE]">
      {/* 顶部会话切换与模型状态栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#DCE5F2] bg-white px-5 py-2.5">
        <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
          <button
            type="button"
            onClick={onBackToClusters}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-[#D4E2F4] bg-white px-2.5 text-xs font-medium text-slate-600 transition hover:border-[#2563EB] hover:bg-[#EFF6FF] hover:text-[#2563EB]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回聚类
          </button>

          {analyses.length > 0 && (
            <>
              <span className="mx-0.5 h-4 w-px shrink-0 bg-[#DCE5F2]" aria-hidden="true" />
              {analyses.slice(0, 8).map((an) => {
                const active = activeAnalysis?.id === an.id;
                return (
                  <button
                    key={an.id}
                    type="button"
                    disabled={busy}
                    onClick={() => onSelectAnalysis(an.id)}
                    title={an.promptSummary}
                    className={`inline-flex h-7 max-w-[210px] shrink-0 items-center truncate rounded-[6px] border px-2.5 text-xs font-medium transition disabled:opacity-50 ${
                      active
                        ? 'border-blue-300 bg-blue-50 text-[#2563EB]'
                        : 'border-[#E7EEF7] bg-[#F8FAFD] text-slate-600 hover:border-blue-200 hover:text-slate-900'
                    }`}
                  >
                    <span className="truncate">{an.promptSummary || '诊断会话'}</span>
                  </button>
                );
              })}
            </>
          )}

          {activeClusterCount > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={onAnalyzeWholeRun}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-blue-200 bg-blue-50/70 px-2.5 text-xs font-medium text-[#2563EB] transition hover:bg-blue-100/80 disabled:opacity-45"
            >
              <Sparkles className="h-3 w-3" />
              新解读整次运行
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            title={`当前默认模型：${modelLabel}`}
            className="font-mono-code inline-flex h-7 items-center gap-1.5 rounded-[6px] border border-[#E7EEF7] bg-[#F8FAFD] px-2.5 text-xs text-slate-600"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            <span className="max-w-[160px] truncate">{modelLabel}</span>
          </span>
          {activeAnalysis && (
            <>
              <button
                type="button"
                disabled={busy || deleting}
                onClick={exportFullConversation}
                title="复制当前完整对话"
                className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-[#D4E2F4] bg-white px-2.5 text-xs font-medium text-slate-600 transition hover:border-[#2563EB] hover:text-[#2563EB] disabled:opacity-50"
              >
                <Copy className="h-3 w-3" />
                复制对话
              </button>
              <button
                type="button"
                disabled={busy || deleting}
                onClick={() => onDeleteAnalysis(activeAnalysis.id)}
                title="删除当前这段 AI 对话"
                className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-[#D4E2F4] bg-white px-2 text-xs font-medium text-slate-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" />
                删除
              </button>
            </>
          )}
          {analyses.length > 1 && (
            <button
              type="button"
              disabled={busy || deleting}
              onClick={onClearAnalyses}
              title="清空本次运行下的全部 AI 对话"
              className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-rose-200/80 bg-rose-50/60 px-2 text-xs font-medium text-rose-600 transition hover:border-rose-300 hover:bg-rose-100/70 disabled:opacity-50"
            >
              清空 ({analyses.length})
            </button>
          )}
        </div>
      </div>

      {/* 对话消息流 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-3xl space-y-4">
          {linkedCluster && (
            <div className="rounded-[8px] border border-[#DCE5F2] bg-white px-3.5 py-2.5 text-xs">
              <button
                type="button"
                onClick={() => setSampleOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-left"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="shrink-0 rounded bg-blue-50 px-1.5 py-0.5 font-mono-code text-[11px] font-semibold text-[#2563EB]">
                    ×{linkedCluster.count}
                  </span>
                  <span className="font-mono-code min-w-0 flex-1 truncate font-semibold text-slate-800">
                    {linkedCluster.template}
                  </span>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 text-slate-500">
                  {sampleOpen ? '收起样本' : '查看日志样本'}
                  {sampleOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                </span>
              </button>
              {sampleOpen && linkedCluster.sampleRedacted && (
                <pre className="font-mono-code mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-[#E7EEF7] bg-[#F4F8FF] p-2.5 text-xs text-slate-700">
                  {linkedCluster.sampleRedacted}
                </pre>
              )}
            </div>
          )}

          {!activeAnalysis && !busy ? (
            <div className="dv-card mx-auto mt-6 max-w-xl px-7 py-7 text-center">
              <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-[10px] border border-[#D4E2F4] bg-[#F4F8FF] text-[#2563EB]">
                <Sparkles className="h-5 w-5" />
              </div>
              <p className="text-[15px] font-bold tracking-tight text-slate-900">
                AI 排障对话 · {workflowName}
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
                已自动关联本次运行的 {activeClusterCount} 类脱敏日志聚类与 Git 代码快照。您可以一键生成整体诊断，或在下方直接输入问题开始对话。
              </p>
              {activeClusterCount > 0 && (
                <div className="mt-5 flex flex-col items-center gap-3">
                  <button type="button" onClick={onAnalyzeWholeRun} className="dv-btn-primary">
                    <Sparkles className="h-3.5 w-3.5" />
                    一键解读本次运行
                  </button>
                  <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1">
                    {STARTER_PROMPTS.map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => onSendQuestion(q)}
                        className="rounded-[6px] border border-[#DCE5F2] bg-[#F8FAFD] px-2.5 py-1.5 text-xs text-slate-600 transition hover:border-[#2563EB] hover:bg-blue-50/60 hover:text-[#2563EB]"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
              {messages.map((m, idx) =>
                m.role === 'user' ? (
                  <div key={idx} className="flex justify-end">
                    <div className="max-w-[82%] rounded-[10px] rounded-tr-[3px] bg-[#2563EB] px-3.5 py-2.5 text-xs leading-relaxed text-white shadow-xs">
                      <p className="whitespace-pre-wrap break-words">{m.content}</p>
                    </div>
                  </div>
                ) : (
                  <div key={idx} className="dv-card overflow-hidden border-[#D4E2F4] bg-white">
                    <div className="flex items-center justify-between gap-2 border-b border-[#EEF3F9] bg-[#F8FAFD] px-4 py-2">
                      <div className="flex items-center gap-2">
                        <Sparkles className="h-3.5 w-3.5 text-[#2563EB]" />
                        <span className="text-xs font-bold text-slate-800">AI 诊断助手</span>
                        {(m.model || activeAnalysis?.model) && (
                          <span className="font-mono-code rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-[#2563EB]">
                            {m.model || activeAnalysis?.model}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {m.createdAt && (
                          <span className="font-mono-code text-[11px] text-slate-400">
                            {formatDateTime(m.createdAt)}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => void copyWithNotify(m.content, '已复制该条回复', onNotify)}
                          title="复制此条回复"
                          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-slate-500 transition hover:bg-blue-50 hover:text-[#2563EB]"
                        >
                          <Copy className="h-3 w-3" />
                          复制
                        </button>
                      </div>
                    </div>
                    <div className="p-4">
                      <SimpleMarkdown content={m.content} />
                    </div>
                  </div>
                ),
              )}

              {busy && (
                <>
                  {pendingQuestion && (
                    <div className="flex justify-end">
                      <div className="max-w-[82%] rounded-[10px] rounded-tr-[3px] bg-[#2563EB] px-3.5 py-2.5 text-xs leading-relaxed text-white shadow-xs">
                        <p className="whitespace-pre-wrap break-words">{pendingQuestion}</p>
                      </div>
                    </div>
                  )}
                  <div className="dv-card flex items-center gap-3 border-blue-200 bg-white px-4 py-4 text-xs text-slate-600">
                    <LatticeLoader />
                    <div className="min-w-0 flex-1">
                      <span className="font-semibold text-slate-800">
                        正在调用 <span className="font-mono-code text-[#2563EB]">{modelLabel}</span> 生成诊断回复…
                      </span>
                      {elapsedSec > 0 && (
                        <span className="tabular-nums ml-2 text-slate-400">已耗时 {elapsedSec}s</span>
                      )}
                    </div>
                  </div>
                </>
              )}
            </>
          )}

          {errorMsg && <InlineAlert tone="error" mono={false} message={errorMsg} />}
          <div ref={scrollEndRef} />
        </div>
      </div>

      {/* 底部追问输入区 */}
      <div className="shrink-0 border-t border-[#DCE5F2] bg-white px-5 py-3">
        <div className="mx-auto max-w-3xl space-y-2">
          {activeAnalysis && !busy && (
            <div className="dv-no-scrollbar flex items-center gap-1.5 overflow-x-auto">
              {FOLLOW_UP_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => onSendQuestion(q)}
                  className="shrink-0 whitespace-nowrap rounded-[5px] border border-[#DCE5F2] bg-[#F7FAFE] px-2.5 py-1 text-xs text-slate-600 transition hover:border-[#2563EB] hover:bg-blue-50 hover:text-[#2563EB]"
                >
                  {q}
                </button>
              ))}
            </div>
          )}

          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              value={draft}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  submitDraft();
                }
              }}
              placeholder={
                activeAnalysis
                  ? '继续追问，例如：这段日志为什么频繁触发？应该排查哪个类？（Enter 发送，Shift+Enter 换行）'
                  : '输入问题直接向 AI 提问本次运行日志与代码改动（Enter 发送，Shift+Enter 换行）'
              }
              className="dv-input min-h-[56px] flex-1 resize-none px-3 py-2 text-xs leading-relaxed disabled:opacity-60"
            />
            <button
              type="button"
              disabled={!draft.trim() || busy}
              onClick={submitDraft}
              className="dv-btn-primary h-9 shrink-0 px-4"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              发送
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
