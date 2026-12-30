import { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Code2,
  Copy,
  Loader2,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import type {
  AIAnalysis,
  ErrorCluster,
  NotifyFn,
  WorkflowItem,
  WorkflowRun,
  WorkflowRunDetail,
} from '../../types';
import { copyWithNotify, formatDateTime } from '../../utils';
import {
  extractClusterSourceRefs,
  formatRunParamsLabel,
  type ClusterDiffMode,
  type SnapshotAlignmentInfo,
} from '../../workflowDef';
import Badge from '../Badge';
import InlineAlert from '../InlineAlert';
import SearchInput from '../SearchInput';
import SegmentedControl from '../SegmentedControl';
import type { SourcePreviewTarget } from '../SourcePreviewModal';
import LatticeLoader from '../fx/LatticeLoader';
import TopProgressBar from '../fx/TopProgressBar';
import {
  clusterHeadline,
  diffBadge,
  severityBadgeTone,
  severityLabel,
  type ClusterSev,
} from './workflowViewHelpers';

interface Props {
  workflow: WorkflowItem;
  runs: WorkflowRun[];
  selectedRunId: string | null;
  runDetail: WorkflowRunDetail | null;
  detailLoading: boolean;
  detailError: string;
  analyses: AIAnalysis[];
  analysesError: string;
  analyzingTarget: string | null;
  clusterQuery: string;
  clusterSev: ClusterSev;
  clusterDiffMode: ClusterDiffMode;
  isCrossRunSearch: boolean;
  searchingClusters: boolean;
  searchError: string;
  filteredClusters: ErrorCluster[];
  activeRunClusters: ErrorCluster[];
  currentSnapAlign: SnapshotAlignmentInfo;
  onNotify: NotifyFn;
  onClusterQueryChange: (query: string) => void;
  onClusterSevChange: (sev: ClusterSev) => void;
  onClusterDiffModeChange: (mode: ClusterDiffMode) => void;
  onAnalyze: (clusterId?: string) => void;
  onCopyClusterReport: () => void;
  onSelectRun: (runId: string) => void;
  onEditWorkflow: () => void;
  onRetryLoadDetail: (runId: string) => void;
  onOpenAITab: () => void;
  onSwitchToRuns: () => void;
  onOpenSourcePreview: (target: SourcePreviewTarget) => void;
}

export default function WorkflowClustersTab({
  workflow,
  runs,
  selectedRunId,
  runDetail,
  detailLoading,
  detailError,
  analyses,
  analysesError,
  analyzingTarget,
  clusterQuery,
  clusterSev,
  clusterDiffMode,
  isCrossRunSearch,
  searchingClusters,
  searchError,
  filteredClusters,
  activeRunClusters,
  currentSnapAlign,
  onNotify,
  onClusterQueryChange,
  onClusterSevChange,
  onClusterDiffModeChange,
  onAnalyze,
  onCopyClusterReport,
  onSelectRun,
  onEditWorkflow,
  onRetryLoadDetail,
  onOpenAITab,
  onSwitchToRuns,
  onOpenSourcePreview,
}: Props) {
  const activeIssueCount = useMemo(
    () => activeRunClusters.filter((c) => c.severity === 'ERR' || c.severity === 'WARN').length,
    [activeRunClusters],
  );
  const spikeCount = useMemo(
    () => (isCrossRunSearch ? 0 : activeRunClusters.filter((c) => c.isSpike).length),
    [isCrossRunSearch, activeRunClusters],
  );
  const resolvedCount = useMemo(
    () =>
      isCrossRunSearch
        ? 0
        : (runDetail?.clusters ?? []).filter((c) => c.diffStatus === 'resolved').length,
    [isCrossRunSearch, runDetail?.clusters],
  );

  return (
    <div className="relative space-y-3">
      <TopProgressBar
        visible={!isCrossRunSearch && detailLoading && runDetail !== null}
        ariaLabel="正在加载日志聚类"
        className="rounded-full"
      />
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          value={clusterQuery}
          onChange={onClusterQueryChange}
          placeholder="搜索模板、Logger、Trace ID 或样本（自动跨历史）…"
          className="min-w-[220px] max-w-md flex-1"
        />
        <SegmentedControl
          ariaLabel="日志级别筛选"
          value={clusterSev}
          onChange={onClusterSevChange}
          options={[
            { value: 'ALL', label: '全部' },
            { value: 'ERR', label: '错误', activeClass: 'bg-danger-solid text-white' },
            { value: 'WARN', label: '警告', activeClass: 'bg-warning-solid text-white' },
            { value: 'INFO', label: '信息', activeClass: 'bg-info-solid text-white' },
          ]}
        />
        {isCrossRunSearch ? (
          <span className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md border border-accent-border bg-accent-soft px-2.5 text-xs font-medium text-accent-fg">
            {searchingClusters ? '检索中…' : `跨历史 · ${filteredClusters.length} 条`}
          </span>
        ) : (
          <>
            {spikeCount > 0 && (
              <button
                type="button"
                aria-pressed={clusterDiffMode === 'spikes'}
                title="相对近期历史基线频次明显激增的聚类，点击切换筛选"
                onClick={() =>
                  onClusterDiffModeChange(clusterDiffMode === 'spikes' ? 'active' : 'spikes')
                }
                className={`inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2.5 text-xs font-semibold transition ${
                  clusterDiffMode === 'spikes'
                    ? 'border-warning-solid bg-warning-solid text-white'
                    : 'border-warning-border bg-warning-soft text-warning-fg dv-soft-warning-hover'
                }`}
              >
                <TrendingUp className="h-3.5 w-3.5" />
                <span>激增 {spikeCount} 条</span>
              </button>
            )}
            {resolvedCount > 0 && (
              <button
                type="button"
                aria-pressed={clusterDiffMode === 'resolved'}
                title="上次运行曾出现、本次未再出现的错误或警告，点击切换查看"
                onClick={() =>
                  onClusterDiffModeChange(clusterDiffMode === 'resolved' ? 'active' : 'resolved')
                }
                className={`inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2.5 text-xs font-semibold transition ${
                  clusterDiffMode === 'resolved'
                    ? 'border-success-solid bg-success-solid text-white'
                    : 'border-success-border bg-success-soft text-success-fg dv-soft-success-hover'
                }`}
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>已恢复 {resolvedCount} 条</span>
              </button>
            )}
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {!isCrossRunSearch && runDetail && (
            <button
              type="button"
              disabled={analyzingTarget !== null}
              onClick={() => onAnalyze()}
              className="dv-btn-tint h-8"
            >
              {analyzingTarget === '__run__' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <span>{analyzingTarget === '__run__' ? 'AI 解读中…' : 'AI 解读'}</span>
            </button>
          )}
          <button type="button" onClick={onCopyClusterReport} className="dv-btn-secondary h-8">
            <Copy className="h-3.5 w-3.5 text-accent-fg" />
            <span>复制脱敏报告</span>
          </button>
        </div>
      </div>

      {!isCrossRunSearch && runDetail && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line bg-surface px-3.5 py-2 text-xs text-fg-3">
          <span className="font-mono-code text-fg-2">
            {formatDateTime(runDetail.run.startedAt)} · {formatRunParamsLabel(runDetail.run.paramsJson)}
          </span>
          {runDetail.snapshot && (
            <span className="inline-flex items-center gap-1.5">
              <Badge tone={currentSnapAlign.tone}>{currentSnapAlign.label}</Badge>
              <span className="font-mono-code text-fg-2">
                {runDetail.snapshot.branch} @ {runDetail.snapshot.headSha.slice(0, 7)}
              </span>
            </span>
          )}
          {runs.length > 0 && runDetail.run.id !== runs[0].id && (
            <span className="inline-flex items-center gap-2">
              <Badge tone="warning">历史运行</Badge>
              <button
                type="button"
                onClick={() => onSelectRun(runs[0].id)}
                className="font-semibold text-accent-fg hover:underline"
              >
                返回最新运行
              </button>
            </span>
          )}
          {activeIssueCount === 0 && activeRunClusters.length > 0 && (
            <span className="text-fg-3">
              本次未命中 ERR/WARN（仅 INFO 模板）；如需追溯更早报错，可调大上方行数或时间窗重跑。
            </span>
          )}
        </div>
      )}
      {!isCrossRunSearch && runDetail?.snapshot?.meta?.mismatch && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning-border bg-warning-soft px-3.5 py-2 text-xs text-warning-fg">
          <span className="inline-flex min-w-0 flex-1 items-start gap-2 leading-5">
            <AlertTriangle className="mt-1 h-3.5 w-3.5 shrink-0" />
            <span>
              {runDetail.snapshot.meta.warnings?.[0] ||
                '当前代码快照分支与目标容器环境可能不一致，排查堆栈源码前建议先绑定线上生产分支。'}
            </span>
          </span>
          <button
            type="button"
            onClick={onEditWorkflow}
            className="inline-flex h-6 shrink-0 items-center rounded-sm border border-warning-border bg-surface px-2.5 text-xs font-semibold text-fg transition hover:border-accent-border hover:text-accent-fg"
          >
            绑定线上分支
          </button>
        </div>
      )}

      {isCrossRunSearch && searchError && <InlineAlert message={searchError} />}
      {!isCrossRunSearch && detailError && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger-border bg-danger-soft px-3 py-2 text-xs text-danger-fg">
          <span>{detailError}</span>
          {selectedRunId && (
            <button
              type="button"
              onClick={() => onRetryLoadDetail(selectedRunId)}
              className="dv-btn-secondary dv-btn-sm"
            >
              重试
            </button>
          )}
        </div>
      )}
      {!isCrossRunSearch && runDetail?.run.error && (
        <InlineAlert
          tone={runDetail.run.status === 'succeeded' ? 'warning' : 'error'}
          message={runDetail.run.error}
        />
      )}
      {!isCrossRunSearch && analysesError && <InlineAlert tone="warning" message={analysesError} />}

      {!isCrossRunSearch && analyses.length > 0 && (
        <button
          type="button"
          onClick={onOpenAITab}
          className="flex w-full items-center justify-between gap-2 rounded-md border border-accent-border bg-bg px-3.5 py-2 text-left text-xs text-accent-fg transition hover:bg-accent-soft"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold">
            <Sparkles className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              查看本次运行的 AI 诊断对话（已保存 {analyses.length} 段会话 · 点击进入继续追问）
            </span>
          </span>
          <ArrowRight className="h-3.5 w-3.5 shrink-0" />
        </button>
      )}

      {!isCrossRunSearch && !runDetail && !detailError && (detailLoading || selectedRunId !== null) ? (
        <div className="dv-card flex min-h-[140px] items-center justify-center gap-2 p-8 text-xs text-fg-3">
          <LatticeLoader showTimer label="正在加载日志聚类…" />
        </div>
      ) : filteredClusters.length === 0 ? (
        <div className="dv-card p-10 text-center text-xs text-fg-3">
          <p>
            {isCrossRunSearch
              ? '历史记录中未搜到匹配内容'
              : runDetail?.run.status === 'failed' && activeRunClusters.length === 0 && clusterDiffMode === 'active'
                ? '本次运行执行失败，未生成日志聚类'
                : clusterDiffMode !== 'active' || (clusterSev !== 'ALL' && activeRunClusters.length > 0)
                  ? '当前级别筛选下没有匹配的条目'
                  : '暂无匹配记录，运行工作流后自动生成'}
          </p>
          {!isCrossRunSearch &&
          runDetail?.run.status === 'failed' &&
          activeRunClusters.length === 0 &&
          clusterDiffMode === 'active' ? (
            <button type="button" onClick={onSwitchToRuns} className="dv-btn-tint mt-3">
              <span>查看执行步骤</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          ) : (
            !isCrossRunSearch &&
            (clusterDiffMode !== 'active' || (clusterSev !== 'ALL' && activeRunClusters.length > 0)) && (
              <button
                type="button"
                onClick={() => {
                  onClusterDiffModeChange('active');
                  onClusterSevChange('ALL');
                }}
                className="dv-btn-tint mt-3"
              >
                返回本次全部聚类
              </button>
            )
          )}
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredClusters.map((c) => {
            const db = diffBadge(c.diffStatus);
            const isResolved = c.diffStatus === 'resolved';
            return (
              <div
                key={c.id}
                className={`dv-card p-4 ${isResolved ? 'border-success-border bg-surface-2' : ''}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    <Badge tone={severityBadgeTone(c.severity)}>{severityLabel(c.severity)}</Badge>
                    {db && <Badge tone={db.tone}>{db.label}</Badge>}
                    {c.isSpike && typeof c.spikeRatio === 'number' && c.spikeRatio > 0 && (
                      <span
                        title={`基线均值 ${c.baselineCount ?? '-'} 次 · 上次 ${c.prevCount ?? '-'} 次 · 当前 ${c.count} 次`}
                      >
                        <Badge tone="warning" mono>
                          <TrendingUp className="mr-1 h-3 w-3 shrink-0" />
                          激增 {c.spikeRatio}×
                        </Badge>
                      </span>
                    )}
                    <Badge tone="accent" mono>
                      {isResolved ? `上次 ×${c.count}` : `×${c.count}`}
                    </Badge>
                    {isCrossRunSearch && (
                      <Badge tone="neutral" mono>
                        运行 {c.runId.length > 10 ? c.runId.slice(-6) : c.runId} ·{' '}
                        {formatDateTime(c.lastSeen || c.firstSeen)}
                      </Badge>
                    )}
                    {c.logger && (
                      <span
                        title={c.logger}
                        className="font-mono-code min-w-[140px] flex-1 truncate text-xs text-fg-3"
                      >
                        {c.logger}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!isCrossRunSearch && isResolved && c.runId && (
                      <button
                        type="button"
                        onClick={() => {
                          onClusterDiffModeChange('active');
                          onClusterSevChange('ALL');
                          onSelectRun(c.runId);
                        }}
                        title="跳转到出现该告警的上次运行记录"
                        className="inline-flex h-6 items-center gap-1 rounded-sm border border-success-border bg-success-soft px-2 text-xs font-medium text-success-fg transition dv-soft-success-hover"
                      >
                        <span>查看原运行</span>
                        <ArrowRight className="h-3 w-3" />
                      </button>
                    )}
                    {!isCrossRunSearch && !isResolved && (
                      <button
                        type="button"
                        disabled={analyzingTarget !== null}
                        onClick={() => onAnalyze(c.id)}
                        className="inline-flex h-6 items-center gap-1 rounded-sm border border-accent-border bg-accent-soft px-2 text-xs font-medium text-accent-fg transition dv-soft-accent-hover disabled:opacity-50"
                      >
                        {analyzingTarget === c.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Sparkles className="h-3 w-3" />
                        )}
                        <span>{analyses.some((a) => a.clusterId === c.id) ? '查看对话' : 'AI 分析'}</span>
                      </button>
                    )}
                    {c.traceId && (
                      <button
                        type="button"
                        title={`复制完整 Trace ID：${c.traceId}`}
                        onClick={() =>
                          void copyWithNotify(c.traceId, `已复制 Trace ID：${c.traceId}`, onNotify)
                        }
                        className="font-mono-code inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface-2 px-2 text-xs text-fg-2 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent-fg"
                      >
                        <span>Trace {c.traceId.slice(0, 12)}</span>
                        <Copy className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
                <div className="font-mono-code mt-2 break-words text-sm font-semibold text-fg">
                  {clusterHeadline(c)}
                </div>
                {workflow.repoPath &&
                  (() => {
                    const sourceRefs = extractClusterSourceRefs(c);
                    if (sourceRefs.length === 0) return null;
                    const targetRunId = isCrossRunSearch ? c.runId : runDetail?.run.id;
                    return (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {sourceRefs.map((sr) => (
                          <button
                            key={sr.key}
                            type="button"
                            title="从快照锚定的精确 Git Commit 只读预览源码，并支持一键打开 IDEA / VS Code"
                            onClick={() =>
                              onOpenSourcePreview({
                                workflowId: workflow.id,
                                runId: targetRunId,
                                hint: sr.hint,
                                line: sr.line,
                                title: sr.label,
                              })
                            }
                            className="font-mono-code inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface-2 px-2 text-xs text-fg-2 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent-fg"
                          >
                            <Code2 className="h-3 w-3 shrink-0 text-accent-fg" />
                            <span>{sr.kind === 'stack' ? sr.label : `源码 · ${sr.label}`}</span>
                          </button>
                        ))}
                      </div>
                    );
                  })()}
                <pre className="font-mono-code mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-bg p-2.5 text-xs text-fg-2">
                  {c.sampleRedacted}
                </pre>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
