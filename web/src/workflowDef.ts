import type { ErrorCluster, WorkflowDefinition } from './types';

export const DEFAULT_TAIL_LINES = 10000;

export type ClusterSevFilter = 'ALL' | 'ERR' | 'WARN' | 'INFO';
export type ClusterDiffMode = 'active' | 'spikes' | 'resolved';

export interface WorkflowFormState {
  includeGitSnapshot: boolean;
  tail: string;
  since: string;
  autoIntervalMin: string;
  dropDebug: boolean;
  noisePatternsText: string;
}

export interface ParsedRunParams {
  tail?: number;
  since?: string;
}

export const SINCE_LABELS: Record<string, string> = {
  last_run: '自上次运行',
  '15m': '近 15 分钟',
  '1h': '近 1 小时',
  '6h': '近 6 小时',
  '24h': '近 24 小时',
};

export function hasWriteStepsInDef(def: WorkflowDefinition): boolean {
  return def.steps.some((s) => s.type === 'local_cmd' || s.type === 'ssh_cmd');
}

export function formatAutoIntervalShort(min?: number): string {
  if (!min || !Number.isFinite(min) || min <= 0) return '';
  if (min % 60 === 0) return `${min / 60}h`;
  return `${Math.round(min)}m`;
}

export function parseRunParams(paramsJson?: string): ParsedRunParams {
  if (!paramsJson) return {};
  try {
    const raw = JSON.parse(paramsJson) as { tail?: unknown; since?: unknown };
    const out: ParsedRunParams = {};
    if (typeof raw.tail === 'number' && Number.isFinite(raw.tail) && raw.tail > 0) {
      out.tail = Math.round(raw.tail);
    }
    if (typeof raw.since === 'string' && raw.since.trim()) {
      out.since = raw.since.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export function formatRunParamsLabel(paramsJson?: string): string {
  const p = parseRunParams(paramsJson);
  const parts: string[] = [];
  if (p.tail) parts.push(`${p.tail}行`);
  if (p.since) parts.push(SINCE_LABELS[p.since] ?? `近 ${p.since}`);
  return parts.join(' · ') || '默认采集';
}

export function filterClustersForView(
  clusters: ErrorCluster[],
  opts: {
    isCrossRunSearch: boolean;
    sev: ClusterSevFilter;
    diffMode: ClusterDiffMode;
  },
): ErrorCluster[] {
  return clusters.filter((c) => {
    if (opts.sev !== 'ALL' && c.severity !== opts.sev) return false;
    if (opts.isCrossRunSearch) return true;
    const isResolved = c.diffStatus === 'resolved';
    if (opts.diffMode === 'resolved') return isResolved;
    if (isResolved) return false;
    if (opts.diffMode === 'spikes') return Boolean(c.isSpike);
    return true;
  });
}

export function readWorkflowForm(def: WorkflowDefinition): WorkflowFormState {
  const collect = def.steps.find((s) => s.type === 'docker_log_collect');
  const clean = def.steps.find((s) => s.type === 'log_clean_cluster');
  const hasWrite = hasWriteStepsInDef(def);
  const autoMin =
    !hasWrite && typeof def.autoIntervalMin === 'number' && def.autoIntervalMin >= 5
      ? String(Math.round(def.autoIntervalMin))
      : '0';
  return {
    includeGitSnapshot: def.steps.some((s) => s.type === 'git_snapshot'),
    tail: collect?.tail && collect.tail > 0 ? String(collect.tail) : String(DEFAULT_TAIL_LINES),
    since: collect?.since?.trim() ?? '',
    autoIntervalMin: autoMin,
    dropDebug: clean?.dropDebug !== false,
    noisePatternsText: (clean?.noisePatterns ?? []).join('\n'),
  };
}

export function applyWorkflowForm(
  base: WorkflowDefinition,
  form: WorkflowFormState,
): WorkflowDefinition {
  const steps = base.steps.map((s) => ({
    ...s,
    ...(s.args ? { args: [...s.args] } : {}),
    ...(s.noisePatterns ? { noisePatterns: [...s.noisePatterns] } : {}),
  }));
  let edges = (base.edges ?? []).map((e) => ({ ...e }));

  const collectIdx = steps.findIndex((s) => s.type === 'docker_log_collect');
  if (collectIdx >= 0) {
    const parsedTail = Number(form.tail);
    const tail =
      Number.isFinite(parsedTail) && parsedTail > 0 ? Math.round(parsedTail) : DEFAULT_TAIL_LINES;
    const since = form.since.trim();
    steps[collectIdx] = {
      ...steps[collectIdx],
      tail,
      ...(since ? { since } : { since: undefined }),
    };
    if (!since) delete steps[collectIdx].since;
  }

  const cleanIdx = steps.findIndex((s) => s.type === 'log_clean_cluster');
  if (cleanIdx >= 0) {
    const patterns = form.noisePatternsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    steps[cleanIdx] = {
      ...steps[cleanIdx],
      dropDebug: form.dropDebug,
      ...(patterns.length > 0 ? { noisePatterns: patterns } : { noisePatterns: undefined }),
    };
    if (patterns.length === 0) delete steps[cleanIdx].noisePatterns;
  }

  const gitIdx = steps.findIndex((s) => s.type === 'git_snapshot');
  if (form.includeGitSnapshot && gitIdx < 0) {
    const usedIds = new Set(steps.map((s) => s.id));
    let gitId = 'git';
    let suffix = 2;
    while (usedIds.has(gitId)) {
      gitId = `git_${suffix++}`;
    }
    steps.unshift({
      id: gitId,
      name: '采集 Git 变更快照（只读）',
      type: 'git_snapshot',
      timeoutSec: 20,
      continueOnError: true,
    });
    const firstCollect = steps.find((s) => s.type === 'docker_log_collect');
    if (firstCollect && !edges.some((e) => e.from === gitId && e.to === firstCollect.id)) {
      edges.unshift({ from: gitId, to: firstCollect.id });
    }
  } else if (!form.includeGitSnapshot && gitIdx >= 0) {
    const removedId = steps[gitIdx].id;
    steps.splice(gitIdx, 1);
    edges = edges.filter((e) => e.from !== removedId && e.to !== removedId);
  }

  const hasWrite = steps.some((s) => s.type === 'local_cmd' || s.type === 'ssh_cmd');
  const parsedAuto = Number(form.autoIntervalMin);
  const autoIntervalMin =
    !hasWrite && Number.isFinite(parsedAuto) && parsedAuto >= 5 ? Math.round(parsedAuto) : undefined;

  return {
    ...(autoIntervalMin ? { autoIntervalMin } : {}),
    steps,
    edges,
  };
}
