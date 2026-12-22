import type { WorkflowDefinition } from './types';

export interface WorkflowFormState {
  includeGitSnapshot: boolean;
  tail: string;
  since: string;
  dropDebug: boolean;
  noisePatternsText: string;
}

export interface ParsedRunParams {
  tail?: number;
  since?: string;
}

const SINCE_LABELS: Record<string, string> = {
  '15m': '近 15 分钟',
  '1h': '近 1 小时',
  '6h': '近 6 小时',
  '24h': '近 24 小时',
};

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

export function readWorkflowForm(def: WorkflowDefinition): WorkflowFormState {
  const collect = def.steps.find((s) => s.type === 'docker_log_collect');
  const clean = def.steps.find((s) => s.type === 'log_clean_cluster');
  return {
    includeGitSnapshot: def.steps.some((s) => s.type === 'git_snapshot'),
    tail: collect?.tail && collect.tail > 0 ? String(collect.tail) : '2000',
    since: collect?.since?.trim() ?? '',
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
    const tail = Number.isFinite(parsedTail) && parsedTail > 0 ? Math.round(parsedTail) : 2000;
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

  return { steps, edges };
}
