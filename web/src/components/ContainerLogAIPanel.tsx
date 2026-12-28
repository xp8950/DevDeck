import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { isAbortError } from '../aiStream';
import { ApiError, api } from '../api';
import type { DiagnosticLogSnapshot } from '../logDiagnose';
import type { AIChatMessage, AIToolStep, NotifyFn } from '../types';
import { copyWithNotify, errorMessage } from '../utils';
import AIToolStepsBar from './AIToolStepsBar';
import Badge from './Badge';
import ConfirmDialog, { type ConfirmState } from './ConfirmDialog';
import EmptyState from './EmptyState';
import SimpleMarkdown from './SimpleMarkdown';
import ContextMeter, { estimateTokens } from './fx/ContextMeter';
import GradualBlur from './fx/GradualBlur';
import LatticeLoader from './fx/LatticeLoader';
import SignalOrb from './fx/SignalOrb';
import ThoughtLine from './fx/ThoughtLine';

interface Props {
  serverId: string;
  containerId: string;
  containerName: string;
  containerImage?: string;
  containerStatus?: string;
  aiTick?: number;
  hasLogs: boolean;
  autoTriggerSeq: number;
  captureLogs: () => DiagnosticLogSnapshot;
  onOpenAISettings?: () => void;
  onClose: () => void;
  onNotify: NotifyFn;
}

const FOLLOW_UP_CHIPS = [
  '给出容器内排查命令',
  '推导根因与关联配置',
  '如何快速止血恢复？',
];

const STARTER_CHIPS = [
  '排查当前报错根因',
  '检查容器关键配置风险',
  '给出容器健康核查命令',
];

/** 容器实时日志右侧停靠式 AI 诊断面板：左边继续看实时日志，右边流式脱敏排障与追问。 */
export default function ContainerLogAIPanel({
  serverId,
  containerId,
  containerName,
  containerImage,
  containerStatus,
  aiTick = 0,
  hasLogs,
  autoTriggerSeq,
  captureLogs,
  onOpenAISettings,
  onClose,
  onNotify,
}: Props) {
  const [aiState, setAiState] = useState<'loading' | 'ready' | 'unconfigured'>('loading');
  const [modelLabel, setModelLabel] = useState('');
  const [snapshot, setSnapshot] = useState<DiagnosticLogSnapshot | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  const [messages, setMessages] = useState<AIChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState('');
  const [streamingReply, setStreamingReply] = useState('');
  const [streamingModel, setStreamingModel] = useState('');
  const [streamingSteps, setStreamingSteps] = useState<AIToolStep[]>([]);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMsg, setErrorMsg] = useState('');
  const [localConfirm, setLocalConfirm] = useState<ConfirmState | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const streamBufRef = useRef('');
  const rafRef = useRef(0);
  const reqSeqRef = useRef(0);
  const autoConsumedRef = useRef(0);
  const lastDiagnoseOptsRef = useRef<{ freshCapture?: boolean; question?: string } | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const stickBottomRef = useRef(true);

  const abortActive = useCallback(() => {
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    streamBufRef.current = '';
  }, []);

  useEffect(() => {
    return () => abortActive();
  }, [abortActive]);

  useEffect(() => {
    let cancelled = false;
    api
      .getAIWorkspace()
      .then((ws) => {
        if (cancelled) return;
        const provider =
          ws.providers.find((p) => p.id === ws.activeProviderId) ?? ws.providers[0];
        const modelId =
          (provider?.id === ws.activeProviderId && ws.activeModelId) ||
          provider?.models?.[0]?.id ||
          '';
        const hasCred = Boolean(provider && (provider.hasApiKey || provider.presetKey === 'custom'));
        if (provider && provider.baseUrl.trim() && hasCred && modelId) {
          setAiState('ready');
          setModelLabel(modelId);
        } else {
          setAiState('unconfigured');
          setModelLabel('');
        }
      })
      .catch(() => {
        if (!cancelled) setAiState('unconfigured');
      });
    return () => {
      cancelled = true;
    };
  }, [aiTick]);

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
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useEffect(() => {
    const el = scrollWrapRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, busy, pendingQuestion, streamingReply, streamingSteps.length]);

  const scheduleDelta = useCallback((delta: string) => {
    streamBufRef.current += delta;
    if (!rafRef.current) {
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = 0;
        setStreamingReply(streamBufRef.current);
      });
    }
  }, []);

  const runDiagnose = useCallback(
    async (opts: { freshCapture?: boolean; question?: string }) => {
      if (aiState !== 'ready') {
        onOpenAISettings?.();
        return;
      }
      lastDiagnoseOptsRef.current = opts;
      const needFresh = opts.freshCapture || !snapshot || (snapshot.lineCount === 0 && hasLogs);
      const snap = needFresh ? captureLogs() : snapshot;
      if (needFresh && snap.lineCount > 0) {
        setSnapshot(snap);
      }
      const q = (opts.question ?? '').trim();
      if (snap.lineCount === 0 && !q) {
        setErrorMsg('当前日志列表为空，请等待容器输出日志或直接输入问题。');
        return;
      }

      const historyBefore = opts.freshCapture ? [] : messages;
      if (opts.freshCapture) {
        setMessages([]);
      }

      abortActive();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const seq = ++reqSeqRef.current;

      const displayPrompt =
        q ||
        (snap.errCount > 0 || snap.warnCount > 0
          ? `请诊断当前抓取的 ${snap.lineCount} 行实时日志（含 ${snap.errCount} 处错误 / ${snap.warnCount} 处警告）`
          : `请解读当前抓取的 ${snap.lineCount} 行实时日志运行状态`);

      setErrorMsg('');
      setBusy(true);
      setPendingQuestion(displayPrompt);
      setStreamingReply('');
      setStreamingSteps([]);
      setStreamingModel(modelLabel);

      let resolvedModel = modelLabel;
      try {
        const res = await api.diagnoseContainerLogsStream(
          serverId,
          containerId,
          {
            containerName,
            image: containerImage,
            status: containerStatus,
            filterDesc: snap.filterDesc,
            lines: snap.lines,
            messages: historyBefore.length > 0 ? historyBefore : undefined,
            question: q || undefined,
          },
          {
            signal: ctrl.signal,
            onMeta: (m) => {
              if (seq !== reqSeqRef.current) return;
              if (m.model) {
                resolvedModel = m.model;
                setStreamingModel(m.model);
              }
            },
            onToolStep: (steps) => {
              if (seq === reqSeqRef.current) setStreamingSteps(steps);
            },
            onDelta: (d) => {
              if (seq === reqSeqRef.current) scheduleDelta(d);
            },
          },
        );
        if (seq !== reqSeqRef.current) return;
        const finalModel = res.model || resolvedModel;
        setMessages([
          ...historyBefore,
          { role: 'user', content: displayPrompt },
          {
            role: 'assistant',
            content: res.reply,
            model: finalModel,
            steps: res.steps.length > 0 ? res.steps : undefined,
          },
        ]);
      } catch (e) {
        if (seq !== reqSeqRef.current || isAbortError(e)) return;
        setErrorMsg(errorMessage(e, 'AI 日志诊断失败'));
        if (e instanceof ApiError && e.status === 428) {
          onOpenAISettings?.();
        }
      } finally {
        if (seq === reqSeqRef.current) {
          if (rafRef.current) {
            window.cancelAnimationFrame(rafRef.current);
            rafRef.current = 0;
          }
          abortRef.current = null;
          streamBufRef.current = '';
          setBusy(false);
          setPendingQuestion('');
          setStreamingReply('');
          setStreamingSteps([]);
        }
      }
    },
    [
      aiState,
      snapshot,
      captureLogs,
      messages,
      abortActive,
      modelLabel,
      serverId,
      containerId,
      containerName,
      containerImage,
      containerStatus,
      scheduleDelta,
      onOpenAISettings,
    ],
  );

  // 点击工具栏「AI 诊断」打开且尚无对话时，待 AI 就绪且日志首帧已刷入后立即开始流式诊断，不锁存 0 行空快照。
  useEffect(() => {
    if (aiState !== 'ready' || autoTriggerSeq === 0 || autoConsumedRef.current === autoTriggerSeq) {
      return;
    }
    if (messages.length === 0 && !busy) {
      if (!hasLogs) return;
      autoConsumedRef.current = autoTriggerSeq;
      void runDiagnose({ freshCapture: true });
      return;
    }
    autoConsumedRef.current = autoTriggerSeq;
    if (!snapshot && hasLogs) {
      const snap = captureLogs();
      if (snap.lineCount > 0) setSnapshot(snap);
    }
  }, [aiState, autoTriggerSeq, messages.length, busy, hasLogs, snapshot, captureLogs, runDiagnose]);

  const handleStop = () => {
    const partial = streamBufRef.current.trim();
    const promptUsed = pendingQuestion;
    const modelUsed = streamingModel || modelLabel;
    const stepsUsed = streamingSteps.map((s) => (s.running ? { ...s, running: false } : s));
    reqSeqRef.current++;
    abortActive();
    setBusy(false);
    setPendingQuestion('');
    setStreamingReply('');
    setStreamingSteps([]);
    if (partial) {
      setMessages((prev) => [
        ...prev,
        ...(promptUsed ? [{ role: 'user' as const, content: promptUsed }] : []),
        {
          role: 'assistant' as const,
          content: `${partial}\n\n*（已手动停止生成）*`,
          model: modelUsed,
          steps: stepsUsed.length > 0 ? stepsUsed : undefined,
        },
      ]);
    }
  };

  const performClear = () => {
    reqSeqRef.current++;
    abortActive();
    setBusy(false);
    setPendingQuestion('');
    setStreamingReply('');
    setStreamingSteps([]);
    setErrorMsg('');
    setMessages([]);
  };

  const handleClear = () => {
    if (messages.length === 0 || busy) return;
    setLocalConfirm({
      title: '清空当前对话',
      message: '确定清空当前容器日志的 AI 诊断对话记录吗？',
      confirmLabel: '清空对话',
      danger: true,
      resolve: (ok) => {
        if (ok) performClear();
      },
    });
  };

  const submitDraft = () => {
    const q = draft.trim();
    if (!q || busy) return;
    setDraft('');
    void runDiagnose({ freshCapture: false, question: q });
  };

  return (
    <aside
      aria-label="容器实时日志 AI 诊断侧栏"
      className="flex h-full w-[360px] shrink-0 flex-col border-l border-line bg-surface-2 xl:w-[428px]"
    >
      {/* 顶部标题栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
          <span className="truncate text-xs font-semibold text-fg">AI 日志诊断</span>
          {modelLabel && (
            <span title={modelLabel} className="min-w-0 max-w-[130px]">
              <Badge tone="accent" mono className="max-w-full">
                <span className="truncate">{modelLabel}</span>
              </Badge>
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {aiState === 'ready' && (
            <button
              type="button"
              disabled={!hasLogs || busy}
              onClick={() => void runDiagnose({ freshCapture: true })}
              title="重新抓取当前筛选日志并重新诊断"
              className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-sm border border-line bg-surface px-2 text-xs font-medium text-fg-2 transition hover:border-accent-border hover:text-accent-fg disabled:cursor-not-allowed disabled:opacity-45"
            >
              <RefreshCw className="h-3 w-3" />
              <span>重抓诊断</span>
            </button>
          )}
          {messages.length > 0 && !busy && (
            <button
              type="button"
              onClick={() => void handleClear()}
              title="清空当前对话"
              aria-label="清空当前对话"
              className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-xs font-medium text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg"
            >
              <Trash2 className="h-3 w-3" />
              <span>清空</span>
            </button>
          )}
          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-line" />
          <button
            type="button"
            onClick={onClose}
            title="收起 AI 诊断侧栏"
            aria-label="收起 AI 诊断侧栏"
            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 transition hover:bg-sunken hover:text-fg"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 已抓取脱敏日志摘要条 */}
      {aiState === 'ready' && snapshot && snapshot.lineCount > 0 && (
        <div className="shrink-0 space-y-1.5 border-b border-line bg-surface/90 px-3.5 py-2 text-xs">
          <button
            type="button"
            onClick={() => setPreviewOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 text-left text-fg-2 hover:text-fg"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate">
                已抓取 <strong className="font-semibold text-fg">{snapshot.lineCount}</strong> 行脱敏日志
              </span>
              {snapshot.errCount > 0 && (
                <Badge tone="danger" mono>
                  ERR {snapshot.errCount}
                </Badge>
              )}
              {snapshot.warnCount > 0 && (
                <Badge tone="warning" mono>
                  WARN {snapshot.warnCount}
                </Badge>
              )}
            </div>
            <span className="inline-flex shrink-0 items-center gap-0.5 text-fg-3">
              {previewOpen ? '收起' : '样本'}
              {previewOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            </span>
          </button>
          <ContextMeter
            budget={16000}
            segments={[
              { key: 'sys', label: '系统提示', tokens: 620, tone: 'info' },
              {
                key: 'logs',
                label: '日志摘要',
                tokens: estimateTokens(snapshot.lines.join('\n')),
                tone: 'accent',
              },
              {
                key: 'hist',
                label: '对话',
                tokens: estimateTokens(messages.map((m) => m.content).join('\n') + streamingReply),
                tone: 'success',
              },
            ]}
          />
          {previewOpen && (
            <pre className="font-mono-code mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-line bg-bg p-2 text-xs leading-relaxed text-fg-2">
              {snapshot.lines.join('\n')}
            </pre>
          )}
        </div>
      )}

      {/* 主体区 */}
      {aiState === 'loading' ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-fg-3">
          <LatticeLoader />
          <span>正在读取 AI 配置…</span>
        </div>
      ) : aiState === 'unconfigured' ? (
        <div className="flex flex-1 items-center justify-center p-4">
          <EmptyState
            variant="stage"
            className="max-w-full"
            icon={<Sparkles className="h-5 w-5" />}
            title="尚未配置 AI 模型密钥"
            description="配置 API Key 后即可在查看容器实时日志时，一键抓取报错与堆栈进行流式脱敏排障。"
            action={
              onOpenAISettings ? (
                <button type="button" onClick={onOpenAISettings} className="dv-btn-primary">
                  <Settings className="h-3.5 w-3.5" />
                  <span>配置 AI 接口</span>
                </button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={scrollWrapRef}
            onScroll={handleScroll}
            className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3"
          >
            {messages.length === 0 && !busy ? (
              <EmptyState
                variant="embedded"
                className="border border-line bg-surface px-4 py-6"
                icon={<Sparkles className="h-5 w-5" />}
                title={hasLogs ? `准备就绪 · ${containerName}` : '等待容器输出日志'}
                description={
                  hasLogs
                    ? '点击下方按钮自动提取当前报错堆栈（自动脱敏密码与密钥），或直接输入你的问题。'
                    : '当前日志窗口为空，你仍可在下方直接向 AI 提问该容器的排查方法。'
                }
                extra={
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    {STARTER_CHIPS.map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => void runDiagnose({ freshCapture: false, question: q })}
                        className="rounded-sm border border-line bg-surface-2 px-2 py-1 text-xs text-fg-2 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent-fg"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                }
                action={
                  hasLogs ? (
                    <button
                      type="button"
                      onClick={() => void runDiagnose({ freshCapture: true })}
                      className="dv-btn-primary"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>一键诊断当前日志</span>
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <>
                {messages.map((m, idx) =>
                  m.role === 'user' ? (
                    <div key={idx} className="flex justify-end">
                      <div className="max-w-[88%] rounded-2xl rounded-tr-[4px] bg-accent-solid px-3 py-2 text-xs leading-relaxed text-white shadow-xs">
                        <p className="whitespace-pre-wrap break-words">{m.content}</p>
                      </div>
                    </div>
                  ) : (
                    <div key={idx} className="dv-card overflow-hidden border-line bg-surface">
                      <div className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 px-3 py-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Sparkles className="h-3 w-3 shrink-0 text-accent-fg" />
                          <span className="truncate text-xs font-semibold text-fg">诊断建议</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void copyWithNotify(m.content, '已复制诊断回复', onNotify)}
                          className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-xs text-fg-3 transition hover:bg-accent-soft hover:text-accent-fg"
                        >
                          <Copy className="h-3 w-3" />
                          <span>复制</span>
                        </button>
                      </div>
                      {m.steps && m.steps.length > 0 && (
                        <ThoughtLine
                          working={false}
                          compact
                          label="自动取证"
                          doneLabel={`已完成 ${m.steps.length} 步取证`}
                          className="border-b border-line bg-surface-2/60"
                        >
                          <AIToolStepsBar embedded steps={m.steps} compact />
                        </ThoughtLine>
                      )}
                      <div className="p-3">
                        <SimpleMarkdown content={m.content} />
                      </div>
                    </div>
                  ),
                )}

                {busy && (
                  <>
                    {pendingQuestion && (
                      <div className="flex justify-end">
                        <div className="max-w-[88%] rounded-2xl rounded-tr-[4px] bg-accent-solid px-3 py-2 text-xs leading-relaxed text-white shadow-xs">
                          <p className="whitespace-pre-wrap break-words">{pendingQuestion}</p>
                        </div>
                      </div>
                    )}

                    {streamingReply ? (
                      <div className="dv-card overflow-hidden border-accent-border bg-surface">
                        <div className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 px-3 py-1.5">
                          <div className="flex items-center gap-2">
                            <SignalOrb tone="accent" size="xs" />
                            <span className="dv-thought-shimmer text-xs font-semibold">正在流式输出…</span>
                          </div>
                          <button
                            type="button"
                            onClick={handleStop}
                            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm border border-danger-border bg-danger-soft px-2 text-xs font-semibold text-danger-fg transition dv-soft-danger-hover"
                          >
                            <Square className="h-2.5 w-2.5 fill-current" />
                            <span>停止</span>
                          </button>
                        </div>
                        {streamingSteps.length > 0 && (
                          <ThoughtLine
                            working={streamingSteps.some((s) => s.running)}
                            compact
                            label={
                              streamingSteps.some((s) => s.running)
                                ? `正在${streamingSteps.find((s) => s.running)?.label}…`
                                : '汇总取证结果中…'
                            }
                            doneLabel={`已完成 ${streamingSteps.length} 步取证`}
                            elapsedSec={elapsedSec}
                            className="border-b border-line bg-surface-2/60"
                          >
                            <AIToolStepsBar embedded steps={streamingSteps} compact />
                          </ThoughtLine>
                        )}
                        <div className="dv-token-fade-in p-3">
                          <SimpleMarkdown content={streamingReply} />
                          <span aria-hidden="true" className="dv-stream-caret mt-1" />
                        </div>
                      </div>
                    ) : (
                      <div className="dv-card overflow-hidden border-accent-border bg-surface text-xs text-fg-2">
                        <ThoughtLine
                          working
                          compact
                          label={
                            streamingSteps.some((s) => s.running)
                              ? `正在${streamingSteps.find((s) => s.running)?.label}…`
                              : streamingSteps.length > 0
                                ? '汇总取证结果中…'
                                : '正在分析日志…'
                          }
                          elapsedSec={elapsedSec}
                          trailing={
                            <button
                              type="button"
                              onClick={handleStop}
                              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm border border-danger-border bg-danger-soft px-2 text-xs font-semibold text-danger-fg transition dv-soft-danger-hover"
                            >
                              <Square className="h-2.5 w-2.5 fill-current" />
                              <span>停止</span>
                            </button>
                          }
                        >
                          {streamingSteps.length > 0 ? <AIToolStepsBar embedded steps={streamingSteps} compact /> : undefined}
                        </ThoughtLine>
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            {errorMsg && (
              <div
                role="alert"
                className="space-y-2 rounded-lg border border-danger-border bg-danger-soft px-3 py-2.5 text-xs text-danger-fg"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-1.5">
                    <XCircle className="mt-1 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 break-words leading-5">{errorMsg}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setErrorMsg('')}
                    title="关闭提示"
                    aria-label="关闭错误提示"
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-danger-fg transition dv-soft-danger-hover"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 pl-5">
                  {!busy && (
                    <button
                      type="button"
                      onClick={() =>
                        void runDiagnose(lastDiagnoseOptsRef.current ?? { freshCapture: messages.length === 0 })
                      }
                      className="dv-btn-secondary h-7 px-2.5 text-xs"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>重试</span>
                    </button>
                  )}
                  {onOpenAISettings && (
                    <button
                      type="button"
                      onClick={onOpenAISettings}
                      className="dv-btn-secondary h-7 px-2.5 text-xs"
                    >
                      <Settings className="h-3 w-3" />
                      <span>AI 接口设置</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
          <GradualBlur scrollRef={scrollWrapRef} position="both" size={22} fadeColor="var(--surface-2)" />
          </div>

          {/* 底部追问栏 */}
          <div className="shrink-0 border-t border-line bg-surface px-3 py-2.5">
            {messages.length > 0 && !busy && (
              <div className="dv-no-scrollbar mb-2 flex items-center gap-1 overflow-x-auto">
                {FOLLOW_UP_CHIPS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => void runDiagnose({ freshCapture: false, question: q })}
                    className="shrink-0 whitespace-nowrap rounded-sm border border-line bg-surface-2 px-2 py-1 text-xs text-fg-2 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent-fg"
                  >
                    {q}
                  </button>
                ))}
              </div>
            )}
            <div className="flex items-end gap-1.5">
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
                placeholder="追问报错原因或排查命令（Enter 发送）"
                className="dv-input h-auto min-h-[48px] flex-1 resize-none px-2.5 py-1.5 text-xs leading-relaxed disabled:opacity-60"
              />
              {busy ? (
                <button
                  type="button"
                  onClick={handleStop}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-danger-border bg-danger-soft px-3 text-xs font-semibold text-danger-fg transition dv-soft-danger-hover"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                  <span>停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!draft.trim()}
                  onClick={submitDraft}
                  className="dv-btn-primary h-8 shrink-0 px-3"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>发送</span>
                </button>
              )}
            </div>
          </div>
        </>
      )}
      <ConfirmDialog state={localConfirm} onClose={() => setLocalConfirm(null)} />
    </aside>
  );
}
