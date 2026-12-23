import type { ContainerAction, LogLevel, NotifyFn, StackSummary } from './types';

export function errorMessage(err: unknown, fallback = '操作失败'): string {
  const raw = err instanceof Error && err.message ? err.message : typeof err === 'string' && err ? err : '';
  if (raw) {
    const lower = raw.toLowerCase();
    if (lower === 'failed to fetch' || lower.includes('networkerror when attempting to fetch')) {
      return '无法连接本地 DevDeck 服务，请确认程序仍在运行后重试';
    }
    return raw;
  }
  return fallback;
}

export function formatUnixDate(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '-';
  return new Date(sec * 1000).toLocaleDateString('zh-CN');
}

let reducedMotionQuery: MediaQueryList | undefined;
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  if (!reducedMotionQuery) {
    reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  }
  return reducedMotionQuery.matches;
}

export function hashString(value: string): number {
  let h = 0;
  for (let i = 0; i < value.length; i++) {
    h = (h * 31 + value.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

export function formatShortTime(ts?: string): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function extractLogDate(ts?: string): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function parseLogTimeMs(ts?: string): number {
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

export function formatDateTime(ts?: string): string {
  if (!ts || ts.startsWith('0001-01-01')) return '-';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function shortImage(image: string): string {
  const parts = image.split('/');
  return parts[parts.length - 1] || image;
}

export function firstPortLabel(ports: string[] | null | undefined): string {
  if (!ports || ports.length === 0) return '';
  const p = ports[0];
  const arrow = p.indexOf('->');
  if (arrow !== -1) {
    const left = p.slice(0, arrow);
    const portOnly = left.includes(':') ? left.slice(left.lastIndexOf(':') + 1) : left;
    return `:${portOnly}`;
  }
  return p.replace('/tcp', '').replace('/udp', '');
}

export function friendlyConnError(raw: string, isLocal: boolean): string {
  if (!raw) return isLocal ? '本机 Docker 未启动' : '无法连接到远程主机';
  if (isHostKeyMismatchError(raw)) {
    return raw;
  }
  if (
    isLocal &&
    (raw.includes('docker_engine') ||
      raw.includes('docker.sock') ||
      raw.includes('cannot find the file'))
  ) {
    return '本机未启动 Docker Desktop（不影响连接远程 SSH 主机）';
  }
  const lower = raw.toLowerCase();
  if (lower.includes('handshake') || lower.includes('unable to authenticate')) {
    return 'SSH 认证失败，请检查用户名、密码或私钥是否正确';
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return '连接超时，请检查主机 IP、SSH 端口及安全组是否已放行';
  }
  if (lower.includes('connection refused')) {
    return '连接被拒绝，请确认目标主机 SSH 服务已启动';
  }
  return raw;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 回退至 textarea + execCommand，兼容非 HTTPS 或受限剪贴板环境。
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export async function copyWithNotify(text: string, okMsg: string, onNotify: NotifyFn): Promise<void> {
  const ok = await copyToClipboard(text);
  onNotify(ok, ok ? okMsg : '复制失败，请手动复制');
}

export function stackRatioBadgeClass(st: Pick<StackSummary, 'total' | 'running' | 'abnormal'>): string {
  if (st.total === 0) return 'bg-slate-100 text-slate-600';
  if (st.running === 0) return 'bg-rose-50 text-rose-700';
  if (st.running < st.total || st.abnormal > 0) return 'bg-amber-50 text-amber-700';
  return 'bg-emerald-50 text-emerald-700';
}

export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export function actionLabel(action: ContainerAction | 'remove'): string {
  switch (action) {
    case 'start':
      return '启动';
    case 'stop':
      return '停止';
    case 'restart':
      return '重启';
    case 'remove':
      return '删除';
  }
}

const SENSITIVE_KEY_RE =
  /(pass|passwd|pwd|secret|token|key|auth|credential|dsn|cookie|database_url|_uri$|_url$|connection_string|cert|session|bearer|webhook|_pat$|^pat$)/i;

const SENSITIVE_VAL_RE = /(^[a-z][a-z0-9+.-]*:\/\/[^:\s/]+:[^@\s/]+@|^eyJ[A-Za-z0-9_-]{10,}\.)/i;

export function isSensitiveEnv(key: string, value: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_VAL_RE.test(value);
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** 剥离日志文本中的 ANSI CSI/OSC 控制序列（前端防线，无 ESC 字符时直接原样返回）。 */
export function stripAnsi(text: string): string {
  if (!text.includes('\x1b')) return text;
  return text.replace(ANSI_ESCAPE_RE, '');
}

const LOGBACK_PIPE_LEVEL_RE =
  /^\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?\s*\|\s*(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\b/i;
const SPRING_STD_LEVEL_RE =
  /^\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\s+(?:\[[^\]]*\]\s+)?(?:\[\s*)?(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)(?:\s*\])?(?:\s|\||:|-|$)/i;
const PREFIX_LEVEL_RE =
  /^[\[(]?(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)[\])]?(?:\s*[:|\]]|\s+-|\s+)/i;
const JSON_LEVEL_RE =
  /"(?:level|severity)"\s*:\s*"(trace|debug|info|warn|warning|error|fatal|critical)"/i;
const LOGFMT_LEVEL_RE =
  /(?:^|\s)level=(trace|debug|info|warn|warning|error|fatal|critical)\b/i;

const ERROR_LINE_RE =
  /\b(error|exception|fatal|panic|traceback|failed|failure|oom|segfault|denied|timeout|timed out|refused|no such file|address already in use|incorrect datetime|cannot|unable to|unhandled|uncaught|critical|severe|syntaxerror|typeerror|referenceerror|keyerror|valueerror)\b/i;
const FALSE_ERROR_RE = /\b(0|no)\s+errors?\b/gi;
const WARN_LINE_RE = /\b(warn|warning|deprecated|retry|slow)\b/i;
const STACKTRACE_LINE_RE =
  /^(\s+at\s+|\t+at\s+|Caused by:|Suppressed:|\s*\.\.\.\s+\d+\s+more|\s+File\s+".+",\s+line\s+\d+|goroutine\s+\d+)/;

function normalizeLogLevel(token: string): LogLevel {
  switch (token.toUpperCase()) {
    case 'TRACE':
    case 'DEBUG':
      return 'DEBUG';
    case 'WARN':
    case 'WARNING':
      return 'WARN';
    case 'ERROR':
    case 'FATAL':
    case 'CRITICAL':
      return 'ERR';
    default:
      return 'INFO';
  }
}

/**
 * 优先解析结构化日志级别（Logback / Spring Boot / Nginx / Python / JSON / logfmt），
 * 避免 DEBUG SQL 的 error_code 字段或 INFO 文本中的 Error 字样被误报为 ERR；
 * 仅在无显式级别时回退关键词判断。
 */
export function detectLogLevel(line: string): LogLevel {
  const trimmed = stripAnsi(line).trim();
  if (!trimmed) return 'INFO';
  const structured =
    LOGBACK_PIPE_LEVEL_RE.exec(trimmed) ??
    SPRING_STD_LEVEL_RE.exec(trimmed) ??
    PREFIX_LEVEL_RE.exec(trimmed) ??
    JSON_LEVEL_RE.exec(trimmed) ??
    LOGFMT_LEVEL_RE.exec(trimmed);
  if (structured) {
    return normalizeLogLevel(structured[1]);
  }
  if (ERROR_LINE_RE.test(trimmed.replace(FALSE_ERROR_RE, ' '))) return 'ERR';
  if (WARN_LINE_RE.test(trimmed)) return 'WARN';
  return 'INFO';
}

export function isStackTraceLine(line: string): boolean {
  return STACKTRACE_LINE_RE.test(line);
}

export function logLevelBadgeClass(level: LogLevel): string {
  if (level === 'ERR') return 'bg-rose-100 text-rose-700';
  if (level === 'WARN') return 'bg-amber-100 text-amber-700';
  if (level === 'DEBUG') return 'bg-slate-100 text-slate-500';
  return 'bg-blue-50/75 text-blue-700/80';
}

export function logRowToneClass(
  level: LogLevel,
  stackTrace: boolean,
  highlighted = false,
  zebra = false,
): string {
  const gutter =
    level === 'ERR'
      ? 'border-l-rose-500'
      : level === 'WARN'
        ? 'border-l-amber-400'
        : stackTrace
          ? 'border-l-rose-200'
          : level === 'DEBUG'
            ? 'border-l-slate-200/80'
            : 'border-l-transparent hover:border-l-blue-400';
  const surface = highlighted
    ? 'bg-amber-100/90'
    : level === 'ERR'
      ? 'bg-rose-50/70 text-rose-950'
      : level === 'WARN'
        ? 'bg-amber-50/55 text-amber-950'
        : level === 'DEBUG'
          ? zebra
            ? 'bg-[#F8FAFC] text-slate-500'
            : 'bg-white text-slate-500'
          : zebra
            ? 'bg-[#FAFCFF] text-slate-800'
            : 'bg-white text-slate-800';
  return `border-l-[3px] ${gutter} ${surface}`;
}

const MAX_SEARCH_REGEX_LEN = 200;
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+)/;
const BACKREF_RE = /\\[1-9]/;

export function compileSearchRegex(
  query: string,
  useRegex: boolean,
  flags = 'i',
): { re: RegExp | null; invalid: boolean } {
  const q = query.trim();
  if (!q) return { re: null, invalid: false };
  if (useRegex && (q.length > MAX_SEARCH_REGEX_LEN || NESTED_QUANTIFIER_RE.test(q) || BACKREF_RE.test(q))) {
    return { re: null, invalid: true };
  }
  try {
    const pattern = useRegex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { re: new RegExp(pattern, flags), invalid: false };
  } catch {
    return { re: null, invalid: true };
  }
}

export function stateBadge(state: string, status = ''): {
  label: string;
  dot: string;
  rail: string;
  badge: string;
} {
  const s = state.toLowerCase();
  const unhealthy = status.toLowerCase().includes('(unhealthy)');
  if (s === 'running' && unhealthy) {
    return {
      label: '不健康',
      dot: 'bg-rose-500 dv-pulse',
      rail: 'bg-rose-500',
      badge: 'bg-rose-50 text-rose-700 border-rose-200',
    };
  }
  switch (s) {
    case 'running':
      return {
        label: '运行中',
        dot: 'bg-emerald-500',
        rail: 'bg-emerald-500',
        badge: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      };
    case 'restarting':
      return {
        label: '重启中',
        dot: 'bg-amber-500 dv-pulse',
        rail: 'bg-amber-500',
        badge: 'bg-amber-50 text-amber-700 border-amber-200',
      };
    case 'exited':
      return {
        label: '已退出',
        dot: 'bg-rose-500',
        rail: 'bg-rose-500',
        badge: 'bg-rose-50 text-rose-700 border-rose-200',
      };
    case 'dead':
      return {
        label: '已死亡',
        dot: 'bg-rose-600',
        rail: 'bg-rose-600',
        badge: 'bg-rose-50 text-rose-800 border-rose-300',
      };
    case 'paused':
      return {
        label: '已暂停',
        dot: 'bg-amber-500',
        rail: 'bg-amber-400',
        badge: 'bg-amber-50 text-amber-700 border-amber-200',
      };
    default:
      return {
        label: state || '未知',
        dot: 'bg-slate-400',
        rail: 'bg-slate-300',
        badge: 'bg-slate-100 text-slate-600 border-slate-200',
      };
  }
}

export function transportLabel(transport?: string): string {
  switch (transport) {
    case 'ssh-streamlocal':
      return 'SSH 直连';
    case 'ssh-dial-stdio':
      return 'SSH 通道';
    case 'local-npipe':
      return '本机管道';
    case 'local-unix':
      return '本机套接字';
    default:
      return transport || '-';
  }
}

export function isHostKeyMismatchError(raw?: string): boolean {
  if (!raw) return false;
  return raw.includes('SSH 主机指纹发生变化') || raw.includes('known_hosts');
}

export function formatUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const totalMin = Math.floor(sec / 60);
  if (totalMin < 1) return '< 1 分钟';
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  }
  return `${mins} 分钟`;
}

export interface PermGroupBits {
  r: boolean;
  w: boolean;
  x: boolean;
}

export interface PermBits {
  owner: PermGroupBits;
  group: PermGroupBits;
  other: PermGroupBits;
}

const OCTAL_PERM_RE = /^0?([0-7])([0-7])([0-7])$/;

function digitToGroup(d: number): PermGroupBits {
  return { r: (d & 4) !== 0, w: (d & 2) !== 0, x: (d & 1) !== 0 };
}

function groupToDigit(g: PermGroupBits): number {
  return (g.r ? 4 : 0) + (g.w ? 2 : 0) + (g.x ? 1 : 0);
}

function groupToRwx(g: PermGroupBits): string {
  return `${g.r ? 'r' : '-'}${g.w ? 'w' : '-'}${g.x ? 'x' : '-'}`;
}

export function parseOctalPermBits(raw: string): PermBits | null {
  const m = OCTAL_PERM_RE.exec(raw.trim());
  if (!m) return null;
  return {
    owner: digitToGroup(Number(m[1])),
    group: digitToGroup(Number(m[2])),
    other: digitToGroup(Number(m[3])),
  };
}

export function formatPermBits(bits: PermBits): { octal: string; rwx: string } {
  const octal = `${groupToDigit(bits.owner)}${groupToDigit(bits.group)}${groupToDigit(bits.other)}`;
  const rwx = `${groupToRwx(bits.owner)}${groupToRwx(bits.group)}${groupToRwx(bits.other)}`;
  return { octal, rwx };
}
