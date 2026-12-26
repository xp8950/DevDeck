import type { LogLevel } from './types.ts';

export interface DiagnosableLogLine {
  id: number;
  ts?: string;
  line: string;
  level: LogLevel;
  stackTrace: boolean;
}

export interface DiagnosticLogSnapshot {
  lines: string[];
  previewLines: string[];
  lineCount: number;
  errCount: number;
  warnCount: number;
  filterDesc: string;
}

const MAX_FILTERED_CAPTURE = 140;
const MAX_AUTO_CAPTURE = 150;
const TAIL_CONTEXT_LINES = 40;
const INLINE_TS_RE = /^\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}/;

const URL_CRED_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+(@)/g;
const PEM_INLINE_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_BODY_RE = /^(?:(?:Proc-Type|DEK-Info):.*|[A-Za-z0-9+/=]{16,160})$/;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const TOKEN_PREFIX_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/g;
const SECRET_KV_RE =
  /(\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|token)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/gi;
const MOBILE_RE = /\b(1[3-9]\d)\d{4}(\d{4})\b/g;

/** 前端本地日志样本预览脱敏（后端发送给大模型前仍会执行完整二次脱敏）。 */
export function redactPreviewLine(text: string): string {
  if (!text) return '';
  return text
    .replace(PEM_INLINE_RE, '[REDACTED_PRIVATE_KEY]')
    .replace( PEM_END_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(URL_CRED_RE, '$1***$2')
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(TOKEN_PREFIX_RE, '[REDACTED_TOKEN]')
    .replace(SECRET_KV_RE, '$1***')
    .replace(MOBILE_RE, '$1****$2');
}

function formatLineWithTS(entry: DiagnosableLogLine): string {
  const raw = entry.line.trimEnd();
  if (!raw) return '';
  if (entry.stackTrace || !entry.ts || INLINE_TS_RE.test(raw)) {
    return raw;
  }
  const d = new Date(entry.ts);
  if (Number.isNaN(d.getTime())) return raw;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `[${hh}:${mm}:${ss}] ${raw}`;
}

/**
 * 从容器实时日志缓冲中提取最高信噪比的排障上下文：
 * - 若用户已开启级别/流/关键词过滤，直接尊重当前筛选视图；
 * - 否则自动剔除 DEBUG 噪声，优先完整保留报错/告警及其多行堆栈与前后文，并合并最新尾部运行态。
 */
export function selectDiagnosticLogs(
  entries: readonly DiagnosableLogLine[],
  filtered: readonly DiagnosableLogLine[],
  opts: {
    levelFilter: 'all' | 'ERR' | 'WARN';
    streamFilter: 'all' | 'stdout' | 'stderr';
    search: string;
  },
): DiagnosticLogSnapshot {
  const filterTags: string[] = [];
  if (opts.levelFilter === 'ERR') filterTags.push('仅错误');
  else if (opts.levelFilter === 'WARN') filterTags.push('仅警告');
  if (opts.streamFilter !== 'all') filterTags.push(`流=${opts.streamFilter}`);
  if (opts.search.trim()) filterTags.push(`搜索="${opts.search.trim().slice(0, 40)}"`);

  const hasActiveFilter = filterTags.length > 0;
  let chosen: DiagnosableLogLine[] = [];

  if (hasActiveFilter) {
    const nonEmpty = filtered.filter((e) => e.line.trim().length > 0);
    chosen = nonEmpty.slice(-MAX_FILTERED_CAPTURE);
  } else {
    // 跳过 DEBUG 及紧随 DEBUG 的堆栈行，保留 INFO/WARN/ERR 与异常堆栈
    const clean: DiagnosableLogLine[] = [];
    let lastWasDebug = false;
    for (const e of entries) {
      if (!e.line.trim()) continue;
      if (e.stackTrace) {
        if (!lastWasDebug) clean.push(e);
        continue;
      }
      if (e.level === 'DEBUG') {
        lastWasDebug = true;
        continue;
      }
      lastWasDebug = false;
      clean.push(e);
    }

    const hasIssues = clean.some((e) => e.level === 'ERR' || e.level === 'WARN');
    if (!hasIssues) {
      chosen = clean.slice(-100);
    } else {
      const pickedIdx = new Set<number>();
      // 先钉住最新尾部日志，确保 AI 了解容器当前最新状态
      const tailStart = Math.max(0, clean.length - TAIL_CONTEXT_LINES);
      for (let i = tailStart; i < clean.length; i++) {
        pickedIdx.add(i);
      }
      // 从后向前抓取最近的 ERR/WARN 块（含前 2 行上下文 + 完整多行堆栈 + 后 1 行）
      for (let i = clean.length - 1; i >= 0 && pickedIdx.size < MAX_AUTO_CAPTURE; i--) {
        const cur = clean[i];
        if (cur.level !== 'ERR' && cur.level !== 'WARN') continue;
        const start = Math.max(0, i - 2);
        let end = i;
        while (end + 1 < clean.length && clean[end + 1].stackTrace) {
          end++;
        }
        end = Math.min(clean.length - 1, end + 1);
        for (let k = start; k <= end && pickedIdx.size < MAX_AUTO_CAPTURE; k++) {
          pickedIdx.add(k);
        }
      }
      const sortedIdx = Array.from(pickedIdx).sort((a, b) => a - b);
      chosen = sortedIdx.slice(-MAX_AUTO_CAPTURE).map((idx) => clean[idx]);
    }
  }

  let errCount = 0;
  let warnCount = 0;
  const lines: string[] = [];
  const previewLines: string[] = [];
  let inPem = false;

  for (const item of chosen) {
    const rawTrimmed = item.line.trim();
    if (inPem) {
      if (PEM_END_RE.test(rawTrimmed)) {
        inPem = false;
        continue;
      }
      if (PEM_BODY_RE.test(rawTrimmed)) {
        continue;
      }
      inPem = false;
    }
    let itemToFormat = item;
    if (PEM_BEGIN_RE.test(rawTrimmed) && !PEM_END_RE.test(rawTrimmed)) {
      inPem = true;
      itemToFormat = {
        ...item,
        line: item.line.replace(PEM_BEGIN_RE, '[REDACTED_PRIVATE_KEY]'),
      };
    }

    if (itemToFormat.level === 'ERR') errCount++;
    else if (itemToFormat.level === 'WARN') warnCount++;
    const formatted = formatLineWithTS(itemToFormat);
    if (formatted) {
      const safeLine = redactPreviewLine(formatted);
      lines.push(safeLine);
      previewLines.push(safeLine);
    }
  }

  const filterDesc = hasActiveFilter
    ? `当前筛选视图（${filterTags.join(' · ')}）`
    : errCount > 0 || warnCount > 0
      ? '自动提取报错堆栈与最近实时日志'
      : '最近实时日志窗口';

  return {
    lines,
    previewLines,
    lineCount: lines.length,
    errCount,
    warnCount,
    filterDesc,
  };
}
