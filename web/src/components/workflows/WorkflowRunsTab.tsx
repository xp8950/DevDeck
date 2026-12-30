import { useMemo, useRef } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Loader2,
  Pencil,
  Play,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { ErrorCluster, WorkflowRun, WorkflowRunDetail } from '../../types';
import { formatDateTime } from '../../utils';
import { formatRunParamsLabel, type SnapshotAlignmentInfo } from '../../workflowDef';
import Badge from '../Badge';
import EmptyState from '../EmptyState';
import InlineAlert from '../InlineAlert';
import { AnimatedList, AnimatedListItem } from '../fx/AnimatedList';
import LatticeLoader from '../fx/LatticeLoader';
import StatusMark from '../fx/StatusMark';
import TopProgressBar from '../fx/TopProgressBar';
import { useFxLevel } from '../fx/useFxLevel';
import {
  clusterHeadline,
  formatDuration,
  groupStepRuns,
  severityBadgeTone,
  severityLabel,
  splitFirstLine,
  statusBadgeTone,
  statusStyle,
  stepStatusToMark,
  type ResolvedHostInfo,
  type SubTab,
} from './workflowViewHelpers';

interface Props {
  runs: WorkflowRun[];
  selectedRunId: string | null;
  runDetail: WorkflowRunDetail | null;
  detailLoading: boolean;
  detailError: string;
  deletingRunId: string | null;
  triggering: boolean;
  runBlockedByHost: boolean;
  selectedHost: ResolvedHostInfo | null;
  expandedDiffIds: Record<string, boolean>;
  activeRunClusters: ErrorCluster[];
  currentSnapAlign: SnapshotAlignmentInfo;
  analyzingTarget: string | null;
  aiReady: boolean;
  onSelectRun: (runId: string) => void;
  onDeleteRun: (run: WorkflowRun) => void;
  onRetryLoadDetail: (runId: string) => void;
  onTriggerRun: () => void;
  onEditWorkflow: () => void;
  onSwitchSubTab: (tab: SubTab) => void;
  onToggleDiff: (stepId: string) => void;
  onAnalyzeRun: () => void;
  onCopyClusterReport: (clusters: ErrorCluster[]) => void;
}

export default function WorkflowRunsTab({
  runs,
  selectedRunId,
  runDetail,
  detailLoading,
  detailError,
  deletingRunId,
  triggering,
  runBlockedByHost,
  selectedHost,
  expandedDiffIds,
  activeRunClusters,
  currentSnapAlign,
  analyzingTarget,
  aiReady,
  onSelectRun,
  onDeleteRun,
  onRetryLoadDetail,
  onTriggerRun,
  onEditWorkflow,
  onSwitchSubTab,
  onToggleDiff,
  onAnalyzeRun,
  onCopyClusterReport,
}: Props) {
  const { enabled: fxEnabled } = useFxLevel();
  const runBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const groupedSteps = useMemo(() => groupStepRuns(runDetail?.steps), [runDetail?.steps]);
  const previewClusters = useMemo(() => activeRunClusters.slice(0, 3), [activeRunClusters]);

  if (runs.length === 0) {
    return (
      <div className="flex min-h-[340px] items-center justify-center py-6">
        <EmptyState
          variant="stage"
          icon={<Activity className="h-5 w-5" />}
          title="暂无运行记录"
          description={
            runBlockedByHost
              ? selectedHost?.tone === 'missing'
                ? '原主机已删除，请重新绑定目标主机后再运行采集流程。'
                : '请先绑定 SSH 主机或本机 Docker，再运行排查工作流。'
              : '点击运行采集日志与代码快照，生成聚类对比后交由 AI 解读。'
          }
          tags={['日志采集', '聚类对比', 'AI 解读']}
          action={
            runBlockedByHost ? (
              <button type="button" onClick={onEditWorkflow} className="dv-btn-secondary h-8 px-4 text-xs">
                <Pencil className="h-3.5 w-3.5" />
                <span>{selectedHost?.tone === 'missing' ? '重新绑定主机' : '绑定主机'}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={triggering}
                onClick={onTriggerRun}
                className="dv-btn-secondary h-8 px-4 text-xs"
              >
                <Play className="h-3.5 w-3.5 text-accent-fg" />
                <span>立即运行</span>
              </button>
            )
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[276px_1fr]">
      <div className="dv-card overflow-hidden">
        <div className="flex items-center justify-between border-b border-line bg-surface-2/70 px-3.5 py-2.5 text-xs font-semibold text-fg-2">
          <span>运行历史（{runs.length}）</span>
          <span className="font-mono-code text-caption font-normal text-fg-3">↑↓ 切换</span>
        </div>
        <div
          className="max-h-[540px] overflow-y-auto p-1.5"
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            if (runs.length < 2) return;
            e.preventDefault();
            const curIdx = runs.findIndex((item) => item.id === selectedRunId);
            const delta = e.key === 'ArrowDown' ? 1 : -1;
            const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + runs.length) % runs.length;
            onSelectRun(runs[nextIdx].id);
            runBtnRefs.current[nextIdx]?.focus();
          }}
        >
          <AnimatedList
            activeIndex={runs.findIndex((item) => item.id === selectedRunId)}
            indicatorClassName="rounded-md bg-accent-soft ring-1 ring-inset ring-accent-border"
            className="space-y-0.5"
          >
            {runs.map((r, runIdx) => {
              const st = statusStyle(r.status);
              const active = r.id === selectedRunId;
              const dur = formatDuration(r.startedAt, r.finishedAt);
              const paramText = formatRunParamsLabel(r.paramsJson);
              const errCnt = r.errCount ?? 0;
              const warnCnt = r.warnCount ?? 0;
              const clusterCnt = r.clusterCount ?? 0;
              const canDeleteRun = r.status !== 'running';
              return (
                <AnimatedListItem key={r.id} index={runIdx} className="group relative">
                  <button
                    ref={(el) => {
                      runBtnRefs.current[runIdx] = el;
                    }}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => onSelectRun(r.id)}
                    className={`relative block w-full rounded-md px-3 py-2.5 text-left transition ${
                      active
                        ? fxEnabled
                          ? ''
                          : 'bg-accent-soft ring-1 ring-inset ring-accent-border'
                        : 'hover:bg-surface-2'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Badge tone={statusBadgeTone(r.status)} dot>
                          {st.label}
                        </Badge>
                        {r.trigger === 'schedule' && <Badge tone="accent">自动</Badge>}
                      </div>
                      <span
                        className={`font-mono-code text-xs text-fg-3 transition ${
                          canDeleteRun ? 'group-hover:opacity-0 group-focus-within:opacity-0' : ''
                        }`}
                      >
                        {dur || (r.status === 'running' ? '运行中…' : '—')}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center gap-1 font-mono-code text-xs text-fg-2">
                      <Clock className="h-3 w-3 shrink-0 text-fg-3" />
                      <span className="truncate">{formatDateTime(r.startedAt)}</span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-fg-3">{paramText}</span>
                      {errCnt > 0 && (
                        <Badge tone="danger" mono>
                          ERR {errCnt}
                        </Badge>
                      )}
                      {warnCnt > 0 && (
                        <Badge tone="warning" mono>
                          WARN {warnCnt}
                        </Badge>
                      )}
                      {r.status === 'succeeded' && (
                        <Badge tone="neutral" mono>
                          {clusterCnt > 0 ? `簇 ${clusterCnt}` : '无聚类'}
                        </Badge>
                      )}
                    </div>
                  </button>
                  {canDeleteRun && (
                    <button
                      type="button"
                      disabled={deletingRunId !== null}
                      title="删除此条运行记录"
                      aria-label={`删除 ${formatDateTime(r.startedAt)} 的运行记录`}
                      onClick={() => onDeleteRun(r)}
                      className="pointer-events-none absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-sm border border-transparent text-fg-3 opacity-0 transition hover:border-danger-border hover:bg-danger-soft hover:text-danger-fg group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 disabled:opacity-40"
                    >
                      {deletingRunId === r.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                    </button>
                  )}
                </AnimatedListItem>
              );
            })}
          </AnimatedList>
        </div>
      </div>

      <div className="relative space-y-3">
        <TopProgressBar
          visible={detailLoading && Boolean(runDetail)}
          ariaLabel="正在加载运行详情"
          className="rounded-full"
        />
        {detailError && runDetail && <InlineAlert tone="error" message={detailError} />}
        {runDetail?.run.error && (
          <InlineAlert
            tone={runDetail.run.status === 'succeeded' ? 'warning' : 'error'}
            message={runDetail.run.error}
          />
        )}
        {runDetail?.snapshot?.meta?.mismatch && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning-border bg-warning-soft px-3.5 py-2.5 text-xs text-warning-fg">
            <span className="inline-flex min-w-0 flex-1 items-start gap-2 leading-5">
              <AlertTriangle className="mt-1 h-3.5 w-3.5 shrink-0" />
              <span>
                {runDetail.snapshot.meta.warnings?.[0] ||
                  '检测到当前代码快照分支与目标容器运行环境疑似不一致，建议绑定线上对应分支。'}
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
        {!runDetail ? (
          detailError ? (
            <div className="dv-card space-y-3 p-6 text-center">
              <InlineAlert message={detailError} />
              {selectedRunId && (
                <button
                  type="button"
                  onClick={() => onRetryLoadDetail(selectedRunId)}
                  className="dv-btn-secondary"
                >
                  重试加载详情
                </button>
              )}
            </div>
          ) : (
            <div className="dv-card flex min-h-[140px] items-center justify-center gap-2 p-8 text-xs text-fg-3">
              <LatticeLoader showTimer label="正在加载运行详情…" />
            </div>
          )
        ) : groupedSteps.length === 0 ? (
          <div className="dv-card p-10 text-center text-xs text-fg-3">
            本次运行暂无步骤明细，可切换到「日志聚类」或「Git 快照」查看结果
          </div>
        ) : (
          <div
            className={`relative space-y-3 transition-opacity duration-150 before:pointer-events-none before:absolute before:bottom-6 before:left-[24px] before:top-6 before:hidden before:w-[1.5px] md:before:block ${
              runDetail.run.status === 'running' ? 'before:bg-accent/45' : 'before:bg-line'
            } ${detailLoading ? 'opacity-75' : ''}`}
          >
            {groupedSteps.map((grp) => {
              const latest = grp.attempts[grp.attempts.length - 1];
              const gst = statusStyle(latest.status);
              const hasRetries = grp.attempts.length > 1;
              const grpDur = formatDuration(grp.attempts[0].startedAt, latest.finishedAt);
              const isGit = grp.stepType === 'git_snapshot';
              const isClean = grp.stepType === 'log_clean_cluster';
              const diffOpen = Boolean(expandedDiffIds[grp.stepId]);
              const { head: outputHead, rest: outputRest } = splitFirstLine(latest.outputRedacted ?? '');

              return (
                <div key={grp.stepId} className="dv-card relative overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-surface px-4 py-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                      <StatusMark status={stepStatusToMark(latest.status)} size={18} />
                      <span className="text-sm font-semibold text-fg">{grp.stepName}</span>
                      {isGit && runDetail.snapshot && (
                        <Badge tone={currentSnapAlign.tone}>{currentSnapAlign.label}</Badge>
                      )}
                      {hasRetries && <Badge tone="warning">共 {grp.attempts.length} 次尝试</Badge>}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {grpDur && <span className="font-mono-code text-xs text-fg-3">{grpDur}</span>}
                      {latest.status !== 'succeeded' && (
                        <Badge tone={statusBadgeTone(latest.status)}>{gst.label}</Badge>
                      )}
                    </div>
                  </div>

                  {isGit && !hasRetries && !latest.error ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-2/60 px-4 py-2.5 text-xs">
                      <span className="font-mono-code min-w-0 flex-1 truncate text-fg-2">
                        {outputHead || '已完成只读快照'}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        {outputRest && (
                          <button
                            type="button"
                            aria-expanded={diffOpen}
                            onClick={() => onToggleDiff(grp.stepId)}
                            className="inline-flex items-center gap-1 rounded-sm border border-line bg-surface px-2 py-1 text-xs font-medium text-fg-2 transition hover:border-accent-border hover:text-accent-fg"
                          >
                            {diffOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                            {diffOpen ? '收起 diff' : '展开 diff'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onSwitchSubTab('snapshots')}
                          className="inline-flex items-center gap-1 text-xs font-semibold text-accent-fg hover:underline"
                        >
                          <span>查看快照</span>
                          <ArrowRight className="h-3 w-3" />
                        </button>
                      </div>
                      {diffOpen && outputRest && (
                        <pre className="font-mono-code mt-1 max-h-60 w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-bg px-3 py-2.5 text-xs leading-relaxed text-fg">
                          {outputRest}
                        </pre>
                      )}
                    </div>
                  ) : isClean && !hasRetries ? (
                    <div className="space-y-3 bg-surface-2/60 px-4 py-3">
                      {(latest.outputRedacted || latest.error) && (
                        <p className="font-mono-code whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">
                          {latest.error ? `错误：${latest.error}\n` : ''}
                          {latest.outputRedacted}
                        </p>
                      )}
                      {previewClusters.length > 0 && (
                        <div className="divide-y divide-line/70 overflow-hidden rounded-md bg-surface">
                          {previewClusters.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              onClick={() => onSwitchSubTab('clusters')}
                              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition hover:bg-bg"
                            >
                              <Badge tone={severityBadgeTone(c.severity)}>
                                {severityLabel(c.severity)}
                              </Badge>
                              <span className="font-mono-code shrink-0 text-xs font-semibold text-accent-fg">
                                ×{c.count}
                              </span>
                              <span className="font-mono-code min-w-0 flex-1 truncate text-fg-2">
                                {clusterHeadline(c)}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onSwitchSubTab('clusters')}
                          className="dv-btn-tint h-8"
                        >
                          <span>查看全部聚类（{activeRunClusters.length}）</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                        {activeRunClusters.length > 0 && (
                          <button
                            type="button"
                            disabled={analyzingTarget !== null}
                            onClick={onAnalyzeRun}
                            className="dv-btn-primary h-8"
                          >
                            {analyzingTarget === '__run__' ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Sparkles className="h-3.5 w-3.5" />
                            )}
                            {aiReady ? 'AI 解读这次运行' : '配置 AI 解读'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onCopyClusterReport(activeRunClusters)}
                          className="dv-btn-secondary h-8"
                        >
                          <Copy className="h-3.5 w-3.5 text-accent-fg" />
                          复制脱敏报告
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="divide-y divide-line">
                      {grp.attempts.map((sr) => {
                        const ast = statusStyle(sr.status);
                        const adur = formatDuration(sr.startedAt, sr.finishedAt);
                        return (
                          <div key={sr.id} className={hasRetries ? 'bg-surface-2' : ''}>
                            {hasRetries && (
                              <div className="flex items-center justify-between gap-2 px-4 py-1.5 text-xs text-fg-3">
                                <div className="flex items-center gap-2">
                                  <span className="font-semibold text-fg-2">
                                    {sr.attempt === 1 ? '第 1 次尝试' : `第 ${sr.attempt - 1} 次重试`}
                                  </span>
                                  <Badge tone={statusBadgeTone(sr.status)}>{ast.label}</Badge>
                                </div>
                                <span className="font-mono-code text-fg-3">
                                  {formatDateTime(sr.startedAt)}
                                  {adur ? ` · ${adur}` : ''}
                                </span>
                              </div>
                            )}
                            {(sr.outputRedacted || sr.error) && (
                              <pre className="font-mono-code max-h-60 overflow-auto whitespace-pre-wrap break-words bg-bg px-4 py-3 text-xs leading-relaxed text-fg">
                                {sr.error ? `错误：${sr.error}\n` : ''}
                                {sr.outputRedacted}
                              </pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
