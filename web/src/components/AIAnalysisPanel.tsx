import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import type { AIAnalysis, AIChatMessage, AIToolStep, ErrorCluster, NotifyFn } from '../types';
import { copyWithNotify, formatDateTime } from '../utils';
import AIToolStepsBar from './AIToolStepsBar';
import InlineAlert from './InlineAlert';
import Select, { type SelectOption } from './Select';
import SimpleMarkdown from './SimpleMarkdown';
import ContextMeter, { estimateTokens } from './fx/ContextMeter';
import GradualBlur from './fx/GradualBlur';
import LatticeLoader from './fx/LatticeLoader';
import SignalOrb from './fx/SignalOrb';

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
  reconciling?: boolean;
  deleting?: boolean;
  pendingQuestion: string;
  streamingReply?: string;
  streamingModel?: string;
  streamingSteps?: AIToolStep[];
  errorMsg: string;
  onSelectAnalysis: (id: string) => void;
  onAnalyzeWholeRun: () => void;
  onSendQuestion: (question: string) => void;
  onStopGeneration: () => void;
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

/** 工作流专属多轮 AI 诊断对话视图：支持 SSE 增量流式渲染、随时停止生成及基于运行快照持续追问。 */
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
  reconciling = false,
  deleting = false,
  pendingQuestion,
  streamingReply = '',
  streamingModel = '',
  streamingSteps = [],
  errorMsg,
  onSelectAnalysis,
  onAnalyzeWholeRun,
  onSendQuestion,
  onStopGeneration,
  onDeleteAnalysis,
  onClearAnalyses,
  onOpenAISettings,
  onBackToClusters,
  onNotify,
}: Props) {
  const [draft, setDraft] = useState('');
  const [sampleOpen, setSampleOpen] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const stickBottomRef = useRef(true);

  const messages = useMemo(() => resolveMessages(activeAnalysis), [activeAnalysis]);

  const linkedCluster = useMemo(() => {
    if (!activeAnalysis?.clusterId) return null;
    return clusters.find((c) => c.id === activeAnalysis.clusterId) ?? null;
  }, [activeAnalysis?.clusterId, clusters]);

  const analysisSelectOptions = useMemo<SelectOption[]>(
    () =>
      analyses.map((an, idx) => ({
        value: an.id,
        label: `#${analyses.length - idx} · ${an.promptSummary || '诊断会话'}`,
      })),
    [analyses],
  );

  useEffect(() => {
    setSampleOpen(false);
    stickBottomRef.current = true;
  }, [activeAnalysis?.id]);

  useEffect(() => {
    if (!busy) {
      setElapsedSec(0);
      return;
    }
    stickBottomRef.current = true;
    const started = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [busy]);

  const handleScroll = () => {
    const el = scrollWrapRef.current;
    if (!el) return;
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  };

  // 新消息或会话切换时直接滚到底部；流式增量到达时仅在用户未主动上翻阅读时无抖动贴底。
  useEffect(() => {
    const el = scrollWrapRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, busy, pendingQuestion, streamingReply, streamingSteps.length, activeAnalysis?.id]);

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
          <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-lg border border-line bg-bg text-accent-fg">
            <Sparkles className="h-5 w-5" />
          </div>
          <p className="text-base font-semibold tracking-tight text-fg">尚未配置 AI 模型密钥</p>
          <p className="mt-1.5 text-xs leading-relaxed text-fg-3">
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
          <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-lg border border-line bg-bg text-accent-fg">
            <Sparkles className="h-5 w-5" />
          </div>
          <p className="text-base font-semibold tracking-tight text-fg">等待运行采集数据</p>
          <p className="mt-1.5 text-xs leading-relaxed text-fg-3">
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
    <div className="flex h-full min-h-0 flex-col bg-surface-2">
      {/* 顶部会话切换与模型状态栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface px-5 py-2.5">
        <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
          <button
            type="button"
            onClick={onBackToClusters}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line bg-surface px-2.5 text-xs font-medium text-fg-2 transition hover:border-accent hover:bg-accent-soft hover:text-accent-fg"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回聚类
          </button>

          {analyses.length > 0 && (
            <>
              <span className="mx-0.5 h-4 w-px shrink-0 bg-line" aria-hidden="true" />
              {(analyses.length > 6 ? analyses.slice(0, 3) : analyses).map((an) => {
                const active = activeAnalysis?.id === an.id;
                return (
                  <button
                    key={an.id}
                    type="button"
                    disabled={busy || reconciling}
                    onClick={() => onSelectAnalysis(an.id)}
                    title={an.promptSummary}
                    className={`inline-flex h-7 max-w-[210px] shrink-0 items-center truncate rounded-md border px-2.5 text-xs font-medium transition disabled:opacity-50 ${
                      active
                        ? 'border-accent-border bg-accent-soft text-accent-fg'
                        : 'border-line bg-surface-2 text-fg-2 hover:border-line-strong hover:text-fg'
                    }`}
                  >
                    <span className="truncate">{an.promptSummary || '诊断会话'}</span>
                  </button>
                );
              })}
              {analyses.length > 6 && (
                <Select
                  size="xs"
                  ariaLabel="切换全部历史 AI 诊断会话"
                  title={`共 ${analyses.length} 段历史对话，点击切换`}
                  disabled={busy || reconciling}
                  value={activeAnalysis?.id ?? analyses[0].id}
                  options={analysisSelectOptions}
                  onChange={onSelectAnalysis}
                  className="max-w-[230px]"
                />
              )}
            </>
          )}

          {activeClusterCount > 0 && (
            <button
              type="button"
              disabled={busy || reconciling}
              onClick={onAnalyzeWholeRun}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-accent-border bg-accent-soft px-2.5 text-xs font-medium text-accent-fg transition hover:bg-accent/20 disabled:opacity-45"
            >
              <Sparkles className="h-3 w-3" />
              新解读整次运行
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            title={`当前默认模型：${modelLabel}`}
            className="font-mono-code inline-flex h-7 items-center gap-1.5 rounded-md border border-line bg-surface-2 px-2.5 text-xs text-fg-2"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-success" />
            <span className="max-w-[160px] truncate">{modelLabel}</span>
          </span>
          {activeAnalysis && (
            <>
              <button
                type="button"
                disabled={busy || reconciling || deleting}
                onClick={exportFullConversation}
                title="复制当前完整对话"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-surface px-2.5 text-xs font-medium text-fg-2 transition hover:border-accent hover:text-accent-fg disabled:opacity-50"
              >
                <Copy className="h-3 w-3" />
                复制对话
              </button>
              <button
                type="button"
                disabled={busy || reconciling || deleting}
                onClick={() => onDeleteAnalysis(activeAnalysis.id)}
                title="删除当前这段 AI 对话"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-surface px-2 text-xs font-medium text-fg-2 transition hover:border-danger-border hover:bg-danger-soft hover:text-danger-fg disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" />
                删除
              </button>
            </>
          )}
          {analyses.length > 1 && (
            <button
              type="button"
              disabled={busy || reconciling || deleting}
              onClick={onClearAnalyses}
              title="清空本次运行下的全部 AI 对话"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-danger-border bg-danger-soft px-2 text-xs font-medium text-danger-fg transition hover:border-danger-border hover:bg-danger-soft disabled:opacity-50"
            >
              清空 ({analyses.length})
            </button>
          )}
        </div>
      </div>

      {/* 对话消息流 */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollWrapRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-3xl space-y-4">
          <ContextMeter
            budget={32000}
            segments={[
              { key: 'sys', label: '系统提示', tokens: 850, tone: 'info' },
              {
                key: 'cluster',
                label: '聚类与快照',
                tokens: linkedCluster
                  ? estimateTokens(linkedCluster.sampleRedacted || linkedCluster.template || '')
                  : Math.min(4000, activeClusterCount * 240),
                tone: 'accent',
              },
              {
                key: 'chat',
                label: '多轮对话',
                tokens: estimateTokens(messages.map((m) => m.content).join('\n') + streamingReply),
                tone: 'success',
              },
            ]}
          />
          {linkedCluster && (
            <div className="rounded-md border border-line bg-surface px-3.5 py-2.5 text-xs">
              <button
                type="button"
                onClick={() => setSampleOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-left"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 font-mono-code text-xs font-semibold text-accent-fg ring-1 ring-inset ring-accent-border">
                    ×{linkedCluster.count}
                  </span>
                  <span className="font-mono-code min-w-0 flex-1 truncate font-semibold text-fg">
                    {linkedCluster.template}
                  </span>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 text-fg-3">
                  {sampleOpen ? '收起样本' : '查看日志样本'}
                  {sampleOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                </span>
              </button>
              {sampleOpen && linkedCluster.sampleRedacted && (
                <pre className="font-mono-code mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-bg p-2.5 text-xs text-fg-2">
                  {linkedCluster.sampleRedacted}
                </pre>
              )}
            </div>
          )}

          {!activeAnalysis && !busy ? (
            <div className="dv-card mx-auto mt-6 max-w-xl px-7 py-7 text-center">
              <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-lg border border-line bg-bg text-accent-fg">
                <Sparkles className="h-5 w-5" />
              </div>
              <p className="text-base font-semibold tracking-tight text-fg">
                AI 排障对话 · {workflowName}
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-fg-3">
                {activeClusterCount > 0
                  ? `已自动关联本次运行的 ${activeClusterCount} 类脱敏日志聚类与 Git 代码快照。您可以一键生成整体诊断，或在下方直接输入问题开始对话。`
                  : '本次运行未检出异常日志聚类，仍已关联运行摘要与 Git 代码快照。您可以点击下方快捷提示或在输入框直接向 AI 提问。'}
              </p>
              <div className="mt-5 flex flex-col items-center gap-3">
                {activeClusterCount > 0 && (
                  <button type="button" onClick={onAnalyzeWholeRun} className="dv-btn-primary">
                    <Sparkles className="h-3.5 w-3.5" />
                    一键解读本次运行
                  </button>
                )}
                <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1">
                  {STARTER_PROMPTS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => onSendQuestion(q)}
                      className="rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-xs text-fg-2 transition hover:border-accent hover:bg-accent-soft hover:text-accent-fg"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <>
              {messages.map((m, idx) =>
                m.role === 'user' ? (
                  <div key={idx} className="flex justify-end">
                    <div className="max-w-[82%] rounded-lg rounded-tr-[3px] bg-accent-solid px-3.5 py-2.5 text-xs leading-relaxed text-white shadow-xs">
                      <p className="whitespace-pre-wrap break-words">{m.content}</p>
                    </div>
                  </div>
                ) : (
                  <div key={idx} className="dv-card overflow-hidden border-line bg-surface">
                    <div className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 px-4 py-2">
                      <div className="flex items-center gap-2">
                        <Sparkles className="h-3.5 w-3.5 text-accent-fg" />
                        <span className="text-xs font-semibold text-fg">AI 诊断助手</span>
                        {(m.model || activeAnalysis?.model) && (
                          <span className="font-mono-code rounded bg-accent-soft px-1.5 py-0.5 text-xs font-medium text-accent-fg">
                            {m.model || activeAnalysis?.model}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {m.createdAt && (
                          <span className="font-mono-code text-xs text-fg-3">
                            {formatDateTime(m.createdAt)}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => void copyWithNotify(m.content, '已复制该条回复', onNotify)}
                          title="复制此条回复"
                          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-fg-3 transition hover:bg-accent-soft hover:text-accent-fg"
                        >
                          <Copy className="h-3 w-3" />
                          复制
                        </button>
                      </div>
                    </div>
                    <AIToolStepsBar steps={m.steps} />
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
                      <div className="max-w-[82%] rounded-lg rounded-tr-[3px] bg-accent-solid px-3.5 py-2.5 text-xs leading-relaxed text-white shadow-xs">
                        <p className="whitespace-pre-wrap break-words">{pendingQuestion}</p>
                      </div>
                    </div>
                  )}

                  {streamingReply ? (
                    <div className="dv-card overflow-hidden border-accent-border bg-surface">
                      <div className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 px-4 py-2">
                        <div className="flex items-center gap-2">
                          <SignalOrb tone="accent" size="sm" />
                          <span className="text-xs font-semibold text-fg">AI 诊断助手</span>
                          <span className="font-mono-code rounded bg-accent-soft px-1.5 py-0.5 text-xs font-medium text-accent-fg">
                            {streamingModel || modelLabel}
                          </span>
                          <span className="dv-thought-shimmer text-xs font-medium">正在流式输出…</span>
                        </div>
                        <button
                          type="button"
                          onClick={onStopGeneration}
                          className="inline-flex h-6 items-center gap-1 rounded-sm border border-danger-border bg-danger-soft px-2 text-xs font-semibold text-danger-fg transition hover:bg-danger-soft"
                        >
                          <Square className="h-2.5 w-2.5 fill-current" />
                          停止生成
                        </button>
                      </div>
                      <AIToolStepsBar steps={streamingSteps} />
                      <div className="dv-token-fade-in p-4">
                        <SimpleMarkdown content={streamingReply} />
                      </div>
                    </div>
                  ) : (
                    <div className="dv-card overflow-hidden border-accent-border bg-surface text-xs text-fg-2">
                      <div className="flex items-center justify-between gap-3 px-4 py-3.5">
                        <div className="flex min-w-0 items-center gap-3">
                          <LatticeLoader />
                          <div className="min-w-0">
                            <span className="dv-thought-shimmer font-semibold">
                              {streamingSteps.some((s) => s.running) ? (
                                <>正在{streamingSteps.find((s) => s.running)?.label}…</>
                              ) : (
                                <>
                                  正在连接 {streamingModel || modelLabel}{' '}
                                  {streamingSteps.length > 0 ? '汇总取证结果中…' : '思考诊断中…'}
                                </>
                              )}
                            </span>
                            {elapsedSec > 0 && (
                              <span className="tabular-nums ml-2 text-fg-3">已耗时 {elapsedSec}s</span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={onStopGeneration}
                          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm border border-danger-border bg-danger-soft px-2.5 text-xs font-semibold text-danger-fg transition hover:bg-danger-soft"
                        >
                          <Square className="h-2.5 w-2.5 fill-current" />
                          停止
                        </button>
                      </div>
                      <AIToolStepsBar steps={streamingSteps} />
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {errorMsg && <InlineAlert tone="error" mono={false} message={errorMsg} />}
        </div>
      </div>
      <GradualBlur scrollRef={scrollWrapRef} position="both" size={24} fadeColor="var(--surface-2)" />
      </div>

      {/* 底部追问输入区 */}
      <div className="shrink-0 border-t border-line bg-surface px-5 py-3">
        <div className="mx-auto max-w-3xl space-y-2">
          {activeAnalysis && !busy && !reconciling && (
            <div className="dv-no-scrollbar flex items-center gap-1.5 overflow-x-auto">
              {FOLLOW_UP_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => onSendQuestion(q)}
                  className="shrink-0 whitespace-nowrap rounded-sm border border-line bg-surface-2 px-2.5 py-1 text-xs text-fg-2 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent-fg"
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
              disabled={busy || reconciling}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (!reconciling) submitDraft();
                }
              }}
              placeholder={
                activeAnalysis
                  ? '继续追问，例如：这段日志为什么频繁触发？应该排查哪个类？（Enter 发送，Shift+Enter 换行）'
                  : '输入问题直接向 AI 提问本次运行日志与代码改动（Enter 发送，Shift+Enter 换行）'
              }
              className="dv-input min-h-[56px] flex-1 resize-none px-3 py-2 text-xs leading-relaxed disabled:opacity-60"
            />
            {busy ? (
              <button
                type="button"
                onClick={onStopGeneration}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-danger-border bg-danger-soft px-4 text-xs font-semibold text-danger-fg transition hover:border-danger-border hover:bg-danger-soft"
              >
                <Square className="h-3 w-3 fill-current" />
                停止
              </button>
            ) : (
              <button
                type="button"
                disabled={!draft.trim() || reconciling}
                onClick={submitDraft}
                className="dv-btn-primary h-9 shrink-0 px-4"
              >
                <Send className="h-3.5 w-3.5" />
                发送
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
