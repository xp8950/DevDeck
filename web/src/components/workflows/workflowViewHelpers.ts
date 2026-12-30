import type {
  AIAnalysis,
  AIToolStep,
  AIWorkspaceView,
  ErrorCluster,
  ReleaseSnapshot,
  WorkflowItem,
  WorkflowRun,
  WorkflowRunDetail,
} from '../../types';
import {
  DEFAULT_TAIL_LINES,
  SINCE_LABELS,
  describeSnapshotAlignment,
  formatAutoIntervalShort,
  formatRunParamsLabel,
  type ClusterSevFilter,
} from '../../workflowDef';
import type { SelectOption } from '../Select';
import type { StatusMarkStatus } from '../fx/StatusMark';

export type SubTab = 'runs' | 'clusters' | 'snapshots' | 'ai';
export type ListFilter = 'all' | 'unbound' | 'write';
export type ClusterSev = ClusterSevFilter;

/** 主机绑定解析结果。 */
export interface ResolvedHostInfo {
  label: string;
  rawId?: string;
  tone: 'bound' | 'unbound' | 'missing';
}

/** 按步骤聚合后的执行及重试记录。 */
interface GroupedStepRun {
  stepId: string;
  stepName: string;
  stepType: string;
  attempts: WorkflowRunDetail['steps'];
}

export function normalizeWinPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function statusBadgeTone(
  status?: string,
): 'accent' | 'success' | 'danger' | 'warning' | 'neutral' {
  switch (status) {
    case 'running':
      return 'accent';
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'danger';
    case 'canceled':
    case 'interrupted':
      return 'warning';
    case 'skipped':
    default:
      return 'neutral';
  }
}

export function stepStatusToMark(status?: string): StatusMarkStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'succeeded':
      return 'done';
    case 'canceled':
    case 'interrupted':
    case 'skipped':
      return 'cancelled';
    case 'failed':
      return 'failed';
    default:
      return 'pending';
  }
}

export function statusStyle(status?: string): { label: string; dot: string } {
  switch (status) {
    case 'running':
      return { label: '运行中', dot: 'bg-accent dv-pulse' };
    case 'succeeded':
      return { label: '成功', dot: 'bg-success' };
    case 'failed':
      return { label: '失败', dot: 'bg-danger' };
    case 'canceled':
      return { label: '已取消', dot: 'bg-warning' };
    case 'interrupted':
      return { label: '已中断', dot: 'bg-warning' };
    case 'skipped':
      return { label: '已跳过', dot: 'bg-line-strong' };
    default:
      return { label: '未运行', dot: 'bg-line-strong' };
  }
}

export function diffBadge(
  diff?: string,
): { label: string; tone: 'danger' | 'warning' | 'success' } | null {
  switch (diff) {
    case 'new':
      return { label: '新增', tone: 'danger' };
    case 'continuing':
      return { label: '持续', tone: 'warning' };
    case 'resolved':
      return { label: '已恢复', tone: 'success' };
    default:
      return null;
  }
}

export function severityLabel(sev: string): string {
  switch (sev) {
    case 'ERR':
      return '错误';
    case 'WARN':
      return '警告';
    case 'INFO':
      return '信息';
    case 'DEBUG':
      return '调试';
    default:
      return sev;
  }
}

export function severityBadgeTone(sev: string): 'danger' | 'warning' | 'neutral' {
  switch (sev) {
    case 'ERR':
      return 'danger';
    case 'WARN':
      return 'warning';
    default:
      return 'neutral';
  }
}

export function formatDuration(start?: string, end?: string): string {
  if (!start || !end) return '';
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

export function formatWritePreview(wf: WorkflowItem): string {
  const lines: string[] = [];
  for (const s of wf.definition.steps) {
    if (s.type === 'local_cmd') {
      const cmd = [s.program ?? '', ...(s.args ?? [])].join(' ').trim();
      lines.push(`- [本地] ${s.name}: ${cmd.slice(0, 140)}`);
    } else if (s.type === 'ssh_cmd') {
      lines.push(`- [SSH] ${s.name}: ${(s.command ?? '').trim().slice(0, 140)}`);
    }
  }
  return lines.join('\n');
}

export function splitFirstLine(text: string): { head: string; rest: string } {
  const idx = text.indexOf('\n');
  if (idx < 0) return { head: text.trim(), rest: '' };
  return { head: text.slice(0, idx).trim(), rest: text.slice(idx + 1).trim() };
}

export function clusterHeadline(c: ErrorCluster): string {
  return c.logger && c.template.startsWith(`${c.logger} | `)
    ? c.template.slice(c.logger.length + 3)
    : c.template;
}

/** 将扁平的步骤执行记录按 stepId 聚合为时间线节点。 */
export function groupStepRuns(steps?: WorkflowRunDetail['steps']): GroupedStepRun[] {
  const groups: GroupedStepRun[] = [];
  const byId = new Map<string, number>();
  for (const sr of steps ?? []) {
    const idx = byId.get(sr.stepId);
    if (idx !== undefined) {
      groups[idx].attempts.push(sr);
    } else {
      byId.set(sr.stepId, groups.length);
      groups.push({
        stepId: sr.stepId,
        stepName: sr.stepName || sr.stepId,
        stepType: sr.stepType,
        attempts: [sr],
      });
    }
  }
  return groups;
}

/** 解析当前激活的 AI 工作区供应商与模型可用状态。 */
export function resolveAIWorkspaceBadge(ws: AIWorkspaceView): { active: boolean; label: string } {
  const provider = ws.providers.find((p) => p.id === ws.activeProviderId) ?? ws.providers[0];
  const modelId =
    (provider?.id === ws.activeProviderId && ws.activeModelId) ||
    provider?.models?.[0]?.id ||
    '';
  const hasCred = Boolean(provider && (provider.hasApiKey || provider.presetKey === 'custom'));
  if (provider && provider.baseUrl.trim() && hasCred && modelId) {
    return { active: true, label: modelId };
  }
  return { active: false, label: '配置 AI' };
}

/** 派生当前选中工作流的主机绑定状态与采集默认参数展示元数据。 */
export function describeWorkflowRunMeta(
  selectedWf: WorkflowItem | null,
  resolveHost: (serverId: string) => ResolvedHostInfo,
): {
  selectedHost: ResolvedHostInfo | null;
  runBlockedByHost: boolean;
  selectedAutoLabel: string;
  tailOptions: SelectOption[];
  sinceOptions: SelectOption[];
} {
  const selectedHost = selectedWf ? resolveHost(selectedWf.serverId) : null;
  const needsHost = selectedWf
    ? selectedWf.definition.steps.some((s) => s.type === 'docker_log_collect' || s.type === 'ssh_cmd')
    : false;
  const runBlockedByHost = needsHost && selectedHost?.tone !== 'bound';
  const wfCollectStep = selectedWf?.definition.steps.find((s) => s.type === 'docker_log_collect');
  const wfDefaultTail =
    wfCollectStep?.tail && wfCollectStep.tail > 0 ? wfCollectStep.tail : DEFAULT_TAIL_LINES;
  const wfDefaultSince = wfCollectStep?.since?.trim() ?? '';
  const wfDefaultSinceLabel = wfDefaultSince
    ? (SINCE_LABELS[wfDefaultSince] ?? `近 ${wfDefaultSince}`)
    : '不限时间';
  const selectedAutoLabel = formatAutoIntervalShort(
    selectedWf?.autoIntervalMin ?? selectedWf?.definition.autoIntervalMin,
  );
  return {
    selectedHost,
    runBlockedByHost,
    selectedAutoLabel,
    tailOptions: [
      { value: '', label: `默认 (${wfDefaultTail} 行)` },
      { value: '2000', label: '2000 行' },
      { value: '10000', label: '10000 行' },
      { value: '30000', label: '30000 行' },
      { value: '50000', label: '50000 行' },
    ],
    sinceOptions: [
      { value: '', label: `默认 (${wfDefaultSinceLabel})` },
      { value: 'last_run', label: '自上次运行' },
      { value: '15m', label: '近 15 分钟' },
      { value: '1h', label: '近 1 小时' },
      { value: '6h', label: '近 6 小时' },
      { value: '24h', label: '近 24 小时' },
    ],
  };
}

/** 生成用于剪贴板导出的脱敏排查报告文本。 */
export function buildClusterReportText(opts: {
  clusters: ErrorCluster[];
  workflowName: string;
  containerName: string;
  run?: WorkflowRun;
  snapshot?: ReleaseSnapshot;
  crossRunQuery?: string;
}): string {
  const snap = opts.snapshot;
  const snapAlign = describeSnapshotAlignment(snap);
  const scopeLine = opts.crossRunQuery
    ? `检索范围：跨历史运行 · 关键词「${opts.crossRunQuery}」`
    : `容器：${opts.containerName || '-'} | 采集：${formatRunParamsLabel(opts.run?.paramsJson)} | 状态：${statusStyle(opts.run?.status).label}`;
  const header = [
    `# DevDeck 排查报告：${opts.workflowName}`,
    snap
      ? `代码快照：${snap.branch} @ ${snap.headSha.slice(0, 7)}（${snapAlign.label} · 本地未提交 ${snap.dirtyCount} 处）`
      : '',
    scopeLine,
    '',
    '## 重点日志与报错聚类（已脱敏）',
  ]
    .filter(Boolean)
    .join('\n');
  const body = opts.clusters
    .slice(0, 20)
    .map((c, i) => {
      const db = diffBadge(c.diffStatus);
      const diffPart = db ? ` · ${db.label}` : '';
      const spikePart =
        c.isSpike && typeof c.spikeRatio === 'number' && c.spikeRatio > 0
          ? ` · 激增 ${c.spikeRatio}×`
          : '';
      return `${i + 1}. [${severityLabel(c.severity)} ×${c.count}${diffPart}${spikePart}] ${c.template}\n   Trace ID：${c.traceId || '-'} | Logger：${c.logger || '-'}\n   脱敏样本：${c.sampleRedacted.replace(/\n/g, '\n   ')}`;
    })
    .join('\n\n');
  return `${header}\n${body || '暂无匹配记录'}`;
}

/** 构建手动停止 AI 流式输出时的乐观会话列表补丁。 */
export function buildStoppedAnalysisPatch(opts: {
  sessionBeforeStop: AIAnalysis | null;
  workflowId: string;
  runId: string;
  preallocId: string;
  targetBeforeStop: string | null;
  promptUsed: string;
  modelUsed: string;
  partialText: string;
  completedSteps: AIToolStep[];
}): {
  expectedId: string;
  expectedMsgLen: number;
  applyToAnalyses: (prev: AIAnalysis[]) => AIAnalysis[];
} {
  const stoppedText = `${opts.partialText}\n\n*（已手动停止生成）*`;
  const nowIso = new Date().toISOString();
  const expectedId = opts.sessionBeforeStop
    ? opts.sessionBeforeStop.id
    : opts.preallocId || `ai-pending-${Date.now()}`;
  const expectedMsgLen = opts.sessionBeforeStop
    ? (opts.sessionBeforeStop.messages?.length ?? 0) + (opts.promptUsed ? 2 : 1)
    : 1;
  const clusterIdForNew =
    opts.targetBeforeStop && !opts.targetBeforeStop.startsWith('__')
      ? opts.targetBeforeStop
      : undefined;

  if (opts.sessionBeforeStop) {
    const targetSessionId = opts.sessionBeforeStop.id;
    return {
      expectedId,
      expectedMsgLen,
      applyToAnalyses: (prev) =>
        prev.map((a) =>
          a.id === targetSessionId
            ? {
                ...a,
                resultMarkdown: stoppedText,
                messages: [
                  ...(a.messages ?? []),
                  ...(opts.promptUsed
                    ? [{ role: 'user' as const, content: opts.promptUsed, createdAt: nowIso }]
                    : []),
                  {
                    role: 'assistant' as const,
                    content: stoppedText,
                    model: opts.modelUsed,
                    steps: opts.completedSteps.length > 0 ? opts.completedSteps : undefined,
                    createdAt: nowIso,
                  },
                ],
              }
            : a,
        ),
    };
  }

  const optimistic: AIAnalysis = {
    id: expectedId,
    workflowId: opts.workflowId,
    runId: opts.runId,
    clusterId: clusterIdForNew,
    providerFormat: 'openai',
    model: opts.modelUsed,
    promptSummary: '已停止的诊断会话',
    resultMarkdown: stoppedText,
    messages: [
      ...(opts.promptUsed
        ? [{ role: 'user' as const, content: opts.promptUsed, createdAt: nowIso }]
        : []),
      {
        role: 'assistant' as const,
        content: stoppedText,
        model: opts.modelUsed,
        steps: opts.completedSteps.length > 0 ? opts.completedSteps : undefined,
        createdAt: nowIso,
      },
    ],
    inputTokens: 0,
    outputTokens: 0,
    createdAt: nowIso,
  };
  return {
    expectedId,
    expectedMsgLen,
    applyToAnalyses: (prev) => [optimistic, ...prev.filter((a) => a.id !== expectedId)],
  };
}
