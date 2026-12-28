import type { ErrorCluster, ReleaseSnapshot, WorkflowDefinition } from './types';

export const DEFAULT_TAIL_LINES = 10000;

export type ClusterSevFilter = 'ALL' | 'ERR' | 'WARN' | 'INFO';
export type ClusterDiffMode = 'active' | 'spikes' | 'resolved';

export interface WorkflowFormState {
  includeGitSnapshot: boolean;
  targetRef: string;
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
    targetRef: def.targetRef?.trim() ?? '',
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
  const targetRef = form.targetRef.trim();

  return {
    ...(autoIntervalMin ? { autoIntervalMin } : {}),
    ...(targetRef ? { targetRef } : {}),
    steps,
    edges,
  };
}

export interface SnapshotAlignmentInfo {
  label: string;
  tone: 'success' | 'accent' | 'warning' | 'neutral';
  mismatch: boolean;
}

export function describeSnapshotAlignment(snap?: ReleaseSnapshot | null): SnapshotAlignmentInfo {
  if (!snap) {
    return { label: '无快照', tone: 'neutral', mismatch: false };
  }
  const meta = snap.meta;
  if (meta?.mismatch) {
    return { label: '环境疑似错位', tone: 'warning', mismatch: true };
  }
  switch (meta?.matchKind) {
    case 'exact_sha':
      return { label: '镜像 SHA 精确对齐', tone: 'success', mismatch: false };
    case 'time_anchored':
      return { label: '镜像时间回溯锚定', tone: 'accent', mismatch: false };
    case 'target_ref':
      return { label: '目标分支对齐', tone: 'accent', mismatch: false };
    default:
      return { label: '本地 HEAD 快照', tone: 'neutral', mismatch: false };
  }
}

export interface ClusterSourceRef {
  key: string;
  label: string;
  hint: string;
  line?: number;
  kind: 'stack' | 'logger';
}

const IGNORED_CLASS_PREFIXES = [
  'java.',
  'javax.',
  'jakarta.',
  'sun.',
  'jdk.',
  'kotlin.',
  'org.springframework.',
  'org.apache.catalina.',
  'org.apache.coyote.',
  'org.apache.tomcat.',
  'org.apache.ibatis.',
  'org.mybatis.',
  'com.baomidou.',
  'com.zaxxer.hikari.',
  'ch.qos.logback.',
  'org.slf4j.',
  'io.netty.',
  'io.lettuce.',
  'reactor.',
  'okhttp3.',
  'com.alibaba.druid.',
  'org.hibernate.',
  'com.fasterxml.jackson.',
  'cglib.',
];

function isFrameworkLoggerOrClass(name: string): boolean {
  const low = name.trim().toLowerCase();
  if (!low || low === 'root' || low === 'system' || low === 'stdout' || low === 'stderr') {
    return true;
  }
  return IGNORED_CLASS_PREFIXES.some((p) => low.startsWith(p));
}

export function extractClusterSourceRefs(c: ErrorCluster): ClusterSourceRef[] {
  const out: ClusterSourceRef[] = [];
  const seen = new Set<string>();
  const combined = `${c.sampleRedacted || ''}\n${c.template || ''}`;

  // 1. 提取 Java / Kotlin / Groovy / Scala 业务异常堆栈帧
  const javaRe = /(?:at\s+)?([a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+)\(([^():\s]+\.(?:java|kt|groovy|scala)):(\d+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = javaRe.exec(combined)) !== null) {
    const fqcnMethod = m[1];
    const file = m[2];
    const line = Number(m[3]);
    if (!Number.isFinite(line) || line <= 0) continue;
    if (isFrameworkLoggerOrClass(fqcnMethod)) continue;
    const key = `${file}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      label: `${file}:${line}`,
      hint: `${fqcnMethod}(${file}:${line})`,
      line,
      kind: 'stack',
    });
    if (out.length >= 3) break;
  }

  // 2. 提取 Go / TS / JS / Vue / Python / Rust 相对源码文件与行号
  if (out.length < 3) {
    const pathRe = /(?:^|[\s(["'])((?:[\w.-]+\/)+[\w.-]+\.(?:go|ts|tsx|js|jsx|vue|py|rs|cs|php|rb)):(\d+)/gm;
    while ((m = pathRe.exec(combined)) !== null) {
      const rel = m[1];
      const line = Number(m[2]);
      if (!Number.isFinite(line) || line <= 0) continue;
      if (rel.includes('node_modules/') || rel.includes('/pkg/mod/') || rel.includes('/go/src/')) {
        continue;
      }
      const base = rel.split('/').pop() || rel;
      const key = `${base}:${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        label: `${base}:${line}`,
        hint: `${rel}:${line}`,
        line,
        kind: 'stack',
      });
      if (out.length >= 3) break;
    }
  }

  // 3. 提取业务 Logger（如缩写 Logback 类名 c.e.w.f.a.c.i.ApiAccessLogInterceptor）
  const logger = c.logger?.trim() ?? '';
  if (
    logger &&
    (logger.includes('.') || logger.includes('/')) &&
    !logger.includes(' ') &&
    !isFrameworkLoggerOrClass(logger)
  ) {
    const cleanLogger = logger.replace(/\$\$.*$/, '').replace(/\$.*$/, '');
    const shortSeg = cleanLogger.split(/[./]/).pop() || cleanLogger;
    const coveredByStack = out.some((item) => item.label.startsWith(`${shortSeg}.`));
    if (!coveredByStack && /^[A-Za-z_][\w-]*$/.test(shortSeg)) {
      out.push({
        key: `logger:${cleanLogger}`,
        label: shortSeg,
        hint: cleanLogger,
        kind: 'logger',
      });
    }
  }

  return out.slice(0, 4);
}
