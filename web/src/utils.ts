import type { ContainerAction, LogLevel, NotifyFn, ServerInput, ServerView, StackSummary } from './types';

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
  if (st.total === 0) return 'bg-sunken text-fg-2 ring-1 ring-inset ring-line';
  if (st.running === 0) return 'bg-danger-soft text-danger-fg ring-1 ring-inset ring-danger-border';
  if (st.running < st.total || st.abnormal > 0) return 'bg-warning-soft text-warning-fg ring-1 ring-inset ring-warning-border';
  return 'bg-success-soft text-success-fg ring-1 ring-inset ring-success-border';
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
  if (level === 'ERR') return 'bg-danger-soft text-danger-fg ring-1 ring-inset ring-danger-border';
  if (level === 'WARN') return 'bg-warning-soft text-warning-fg ring-1 ring-inset ring-warning-border';
  if (level === 'DEBUG') return 'bg-sunken text-fg-3 ring-1 ring-inset ring-line';
  return 'bg-info-soft text-info-fg ring-1 ring-inset ring-info-border';
}

export function logRowToneClass(
  level: LogLevel,
  stackTrace: boolean,
  highlighted = false,
  zebra = false,
): string {
  const gutter =
    level === 'ERR'
      ? 'border-l-danger'
      : level === 'WARN'
        ? 'border-l-warning'
        : stackTrace
          ? 'border-l-danger/35'
          : level === 'DEBUG'
            ? 'border-l-line-strong'
            : 'border-l-transparent hover:border-l-accent/50';
  const surface = highlighted
    ? 'bg-warning-soft text-fg'
    : level === 'ERR'
      ? 'bg-danger-soft/45 text-fg'
      : level === 'WARN'
        ? 'bg-warning-soft/30 text-fg'
        : level === 'DEBUG'
          ? zebra
            ? 'bg-surface/40 text-fg-3'
            : 'bg-transparent text-fg-3'
          : zebra
            ? 'bg-surface/40 text-fg'
            : 'bg-transparent text-fg';
  return `border-l-2 ${gutter} ${surface}`;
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
      dot: 'bg-danger dv-pulse',
      rail: 'bg-danger',
      badge: 'bg-danger-soft text-danger-fg border-danger-border',
    };
  }
  switch (s) {
    case 'running':
      return {
        label: '运行中',
        dot: 'bg-success',
        rail: 'bg-success',
        badge: 'bg-success-soft text-success-fg border-success-border',
      };
    case 'restarting':
      return {
        label: '重启中',
        dot: 'bg-warning dv-pulse',
        rail: 'bg-warning',
        badge: 'bg-warning-soft text-warning-fg border-warning-border',
      };
    case 'exited':
      return {
        label: '已退出',
        dot: 'bg-fg-3',
        rail: 'bg-fg-3',
        badge: 'bg-sunken text-fg-2 border-line',
      };
    case 'dead':
      return {
        label: '已死亡',
        dot: 'bg-danger',
        rail: 'bg-danger',
        badge: 'bg-danger-soft text-danger-fg border-danger-border',
      };
    case 'paused':
      return {
        label: '已暂停',
        dot: 'bg-warning',
        rail: 'bg-warning',
        badge: 'bg-warning-soft text-warning-fg border-warning-border',
      };
    default:
      return {
        label: state || '未知',
        dot: 'bg-fg-3',
        rail: 'bg-line-strong',
        badge: 'bg-sunken text-fg-2 border-line',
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

const HOST_KEY_MISMATCH_ADDR_RE = /SSH 主机指纹发生变化 \(([^()\s]+)\)/;

export function isHostKeyMismatchError(raw?: string): boolean {
  if (!raw) return false;
  return raw.includes('SSH 主机指纹发生变化') || raw.includes('known_hosts');
}

export function extractHostKeyMismatchAddr(
  raw?: string,
): { host: string; port: number; scopedKey?: string } | null {
  if (!raw) return null;
  const m = HOST_KEY_MISMATCH_ADDR_RE.exec(raw);
  if (!m) return null;
  const token = m[1].trim();
  const arrowIdx = token.indexOf('->');
  const addr = arrowIdx > 0 ? token.slice(arrowIdx + 2).trim() : token;
  const colonIdx = addr.lastIndexOf(':');
  if (colonIdx <= 0) return null;
  const host = addr.slice(0, colonIdx).replace(/^\[|\]$/g, '').trim();
  const port = Number(addr.slice(colonIdx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return arrowIdx > 0 ? { host, port, scopedKey: token } : { host, port };
}

export function findProxyDependents(servers: ServerView[], serverId: string | null | undefined): ServerView[] {
  if (!serverId) return [];
  return servers.filter((s) => s.proxyServerId === serverId);
}

export function buildProxyJumpOptions(
  servers: ServerView[],
  editingId: string | null | undefined,
  currentProxyId?: string,
): { value: string; label: string }[] {
  const opts: { value: string; label: string }[] = [{ value: '', label: '直连（不使用跳板机）' }];
  for (const srv of servers) {
    if (editingId && srv.id === editingId) continue;
    if (srv.proxyServerId && srv.id !== currentProxyId) continue;
    opts.push({
      value: srv.id,
      label: `${srv.name} (${srv.user}@${srv.host}:${srv.port})`,
    });
  }
  return opts;
}

export function cloneServerDraft(srv: ServerView): ServerInput {
  return {
    name: `${srv.name} - 副本`,
    host: '',
    port: srv.port || 22,
    user: srv.user || 'root',
    authType: srv.authType,
    password: '',
    privateKey: '',
    passphrase: '',
    socketPath: srv.socketPath || '/var/run/docker.sock',
    proxyServerId: srv.proxyServerId ?? '',
  };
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

/**
 * 先解绑 WebSocket 事件回调闭包，再对尚未关闭的连接安全调用 close，
 * 防止高延迟半死连接在 CLOSING 阶段长期钉死已卸载的终端或日志大缓冲。
 */
export function closeWebSocketCleanly(ws: WebSocket | null | undefined): void {
  if (!ws) return;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  if (ws.readyState === 0 || ws.readyState === 1) {
    try {
      ws.close();
    } catch {
      // 忽略关闭瞬间的状态竞态异常
    }
  }
}

/** 按当前日志字号计算不自动换行模式下的确定单行像素高度。 */
export function computeLogRowHeight(fontSize: number): number {
  const safeFont = Math.max(10, Math.floor(fontSize));
  return Math.ceil(safeFont * 1.6) + 6;
}

/** 计算虚拟滚动容器将目标索引行居中定位所需的纵向滚动偏移。 */
export function computeCenteredScrollTop(
  targetIndex: number,
  rowHeight: number,
  clientHeight: number,
): number {
  if (targetIndex < 0 || rowHeight <= 0) return 0;
  return Math.max(0, Math.round(targetIndex * rowHeight - Math.max(0, clientHeight) / 2));
}

export const DIR_CACHE_TTL_MS = 45_000;
export const DIR_CACHE_MAX_KEYS = 48;
export const DIR_CACHE_MAX_ENTRIES = 1000;

export interface BoundedDirCacheValue<TEntry> {
  entries: TEntry[];
  home: string;
  fetchedAt: number;
}

/** 读取有界目录补全缓存：命中未过期条目时自动刷新最近访问顺序，过期则移除。 */
export function readBoundedDirCache<TEntry>(
  cache: Map<string, BoundedDirCacheValue<TEntry>>,
  key: string,
  now = Date.now(),
  ttlMs = DIR_CACHE_TTL_MS,
): BoundedDirCacheValue<TEntry> | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (now - hit.fetchedAt > ttlMs) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

/** 写入有界目录补全缓存：清扫过期键、截断超大目录条目并按最近最少使用上限淘汰旧键。 */
export function writeBoundedDirCache<TEntry>(
  cache: Map<string, BoundedDirCacheValue<TEntry>>,
  key: string,
  value: BoundedDirCacheValue<TEntry>,
  opts?: {
    now?: number;
    ttlMs?: number;
    maxKeys?: number;
    maxEntries?: number;
  },
): void {
  const now = opts?.now ?? Date.now();
  const ttlMs = opts?.ttlMs ?? DIR_CACHE_TTL_MS;
  const maxKeys = opts?.maxKeys ?? DIR_CACHE_MAX_KEYS;
  const maxEntries = opts?.maxEntries ?? DIR_CACHE_MAX_ENTRIES;

  for (const [k, item] of cache) {
    if (now - item.fetchedAt > ttlMs) {
      cache.delete(k);
    }
  }

  const cappedEntries =
    value.entries.length > maxEntries ? value.entries.slice(0, maxEntries) : value.entries;

  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, {
    entries: cappedEntries,
    home: value.home,
    fetchedAt: value.fetchedAt,
  });

  while (cache.size > maxKeys) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

/** 清理指定主机关联的全部目录补全缓存与在途探测键。 */
export function purgeServerScopedKeys(
  cache: Map<string, unknown>,
  inFlight: Set<string>,
  serverId: string,
): void {
  if (!serverId) return;
  const prefix = `${serverId}:`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
    }
  }
  for (const key of inFlight) {
    if (key.startsWith(prefix)) {
      inFlight.delete(key);
    }
  }
}

export const MAX_RETAINED_SQL_RESULT_TABS = 3;
export const LARGE_SQL_RESULT_ROW_THRESHOLD = 200;

/** 更新 SQL 查询标签页的最近活跃顺序，过滤已关闭标签并保持非 SQL 标签切换时不丢失活跃排序。 */
export function touchSqlTabLru(
  order: readonly string[],
  activeTabId: string,
  validTabIds: readonly string[],
): string[] {
  const validSet = new Set(validTabIds);
  const next: string[] = [];
  if (validSet.has(activeTabId)) {
    next.push(activeTabId);
  }
  for (const id of order) {
    if (id !== activeTabId && validSet.has(id)) {
      next.push(id);
    }
  }
  for (const id of validTabIds) {
    if (!next.includes(id)) {
      next.push(id);
    }
  }
  return next;
}

/** 统计单次 SQL 执行结果中所有语句累计返回的数据行数。 */
export function countSqlResultTotalRows(
  execResult: { results?: ReadonlyArray<{ rows?: ReadonlyArray<unknown> | null }> } | null | undefined,
): number {
  if (!execResult || !Array.isArray(execResult.results)) return 0;
  let total = 0;
  for (const stmt of execResult.results) {
    if (Array.isArray(stmt.rows)) {
      total += stmt.rows.length;
    }
  }
  return total;
}

/** 判断排在最近活跃前 N 名之外的后台隐藏 SQL 标签页是否需要自动释放大结果集。 */
export function shouldEvictBgSqlResult(opts: {
  visible: boolean;
  keepFullResult: boolean;
  executing: boolean;
  execResult: { results?: ReadonlyArray<{ rows?: ReadonlyArray<unknown> | null }> } | null | undefined;
  rowThreshold?: number;
}): boolean {
  if (opts.visible || opts.keepFullResult || opts.executing || !opts.execResult) {
    return false;
  }
  const threshold = opts.rowThreshold ?? LARGE_SQL_RESULT_ROW_THRESHOLD;
  return countSqlResultTotalRows(opts.execResult) > threshold;
}

export const MAX_LOADED_REDIS_KEYS = 5000;

export interface MergeRedisKeysResult<T extends { key: string }> {
  keys: T[];
  hasMore: boolean;
  capped: boolean;
}

/**
 * 复用持久去重集合增量合并 Redis 扫描结果，并在触及安全上限时自动停止继续分页加载。
 */
export function mergeRedisScanBatch<T extends { key: string }>(
  prev: readonly T[],
  incoming: readonly T[],
  seen: Set<string>,
  remoteHasMore: boolean,
  maxKeys = MAX_LOADED_REDIS_KEYS,
): MergeRedisKeysResult<T> {
  if (prev.length >= maxKeys) {
    return {
      keys: prev.length === maxKeys ? (prev as T[]) : prev.slice(0, maxKeys),
      hasMore: false,
      capped: true,
    };
  }
  let next: T[] | null = null;
  let hitCap = false;
  for (const item of incoming) {
    if (seen.has(item.key)) continue;
    const curLen = next ? next.length : prev.length;
    if (curLen >= maxKeys) {
      hitCap = true;
      break;
    }
    seen.add(item.key);
    if (!next) {
      next = [...prev];
    }
    next.push(item);
  }
  const finalKeys = next ?? (prev as T[]);
  const reachedCap = hitCap || (finalKeys.length >= maxKeys && remoteHasMore);
  return {
    keys: finalKeys,
    hasMore: reachedCap ? false : remoteHasMore,
    capped: reachedCap,
  };
}
