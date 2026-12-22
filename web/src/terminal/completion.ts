export interface HistorySuggestion {
  command: string;
  useCount: number;
  lastUsedAt: string;
}

export interface DirSuggestionEntry {
  name: string;
  isDir: boolean;
  isLinkDir?: boolean;
}

export interface CompletionItem {
  id: string;
  kind: 'history' | 'path' | 'command' | 'subcommand';
  label: string;
  detail: string;
  insertText: string;
  replaceLen: number;
}

export interface CompletionContext {
  segment: string;
  token: string;
  tokenStart: number;
  isCommandPos: boolean;
  baseCmd: string;
  prevToken: string;
  looksLikePath: boolean;
}

export interface PathQuery {
  dirPath: string;
  prefix: string;
  displayPrefix: string;
}

const ANSI_ESC_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const PASSWORD_PROMPT_RE =
  /(?:\[sudo\]\s*password|enter passphrase|(?:password|passphrase|pin|verification code|otp)\s*(?:for [^:\n]+)?:\s*$|\(yes\/no(?:\/\[fingerprint\])?\)\?\s*$)/i;

const PATH_COMMANDS = new Set([
  'cd',
  'ls',
  'll',
  'la',
  'cat',
  'tail',
  'head',
  'less',
  'more',
  'vim',
  'vi',
  'nano',
  'rm',
  'cp',
  'mv',
  'chmod',
  'chown',
  'tar',
  'unzip',
  'gzip',
  'gunzip',
  'grep',
  'mkdir',
  'touch',
  'stat',
  'du',
  'find',
  'scp',
  'source',
  'sh',
  'bash',
]);

const DIR_ONLY_COMMANDS = new Set(['cd', 'rmdir', 'pushd']);

export const COMMON_COMMANDS: ReadonlyArray<{ cmd: string; detail: string }> = [
  { cmd: 'docker', detail: '容器管理' },
  { cmd: 'docker compose', detail: '编排管理' },
  { cmd: 'systemctl', detail: '系统服务' },
  { cmd: 'journalctl', detail: '系统日志' },
  { cmd: 'nginx', detail: '反向代理' },
  { cmd: 'git', detail: '版本控制' },
  { cmd: 'ls', detail: '列出目录' },
  { cmd: 'll', detail: '详细列表' },
  { cmd: 'cd', detail: '切换目录' },
  { cmd: 'pwd', detail: '当前路径' },
  { cmd: 'cat', detail: '查看文件' },
  { cmd: 'tail', detail: '实时尾随日志' },
  { cmd: 'head', detail: '查看文件头' },
  { cmd: 'less', detail: '分页查看' },
  { cmd: 'grep', detail: '文本检索' },
  { cmd: 'find', detail: '查找文件' },
  { cmd: 'df', detail: '磁盘占用' },
  { cmd: 'du', detail: '目录大小' },
  { cmd: 'free', detail: '内存使用' },
  { cmd: 'top', detail: '进程监控' },
  { cmd: 'htop', detail: '增强监控' },
  { cmd: 'ps', detail: '进程列表' },
  { cmd: 'ss', detail: '端口监听' },
  { cmd: 'netstat', detail: '网络状态' },
  { cmd: 'curl', detail: 'HTTP 请求' },
  { cmd: 'wget', detail: '下载文件' },
  { cmd: 'tar', detail: '压缩解压' },
  { cmd: 'unzip', detail: '解压 zip' },
  { cmd: 'mkdir', detail: '创建目录' },
  { cmd: 'cp', detail: '复制文件' },
  { cmd: 'mv', detail: '移动重命名' },
  { cmd: 'rm', detail: '删除文件' },
  { cmd: 'chmod', detail: '修改权限' },
  { cmd: 'chown', detail: '修改属主' },
  { cmd: 'vim', detail: '编辑文件' },
  { cmd: 'nano', detail: '简易编辑' },
  { cmd: 'ip', detail: '网卡与路由' },
  { cmd: 'ping', detail: '连通测试' },
  { cmd: 'ufw', detail: '防火墙' },
  { cmd: 'pm2', detail: 'Node 进程管理' },
  { cmd: 'redis-cli', detail: 'Redis 客户端' },
  { cmd: 'mysql', detail: 'MySQL 客户端' },
  { cmd: 'psql', detail: 'PostgreSQL' },
  { cmd: 'crontab', detail: '定时任务' },
  { cmd: 'uname', detail: '内核信息' },
  { cmd: 'uptime', detail: '负载时长' },
  { cmd: 'whoami', detail: '当前用户' },
  { cmd: 'clear', detail: '清空屏幕' },
];

const SUBCOMMANDS: Readonly<Record<string, ReadonlyArray<{ name: string; detail: string }>>> = {
  docker: [
    { name: 'ps', detail: '查看容器' },
    { name: 'logs', detail: '查看日志' },
    { name: 'exec', detail: '进入容器' },
    { name: 'compose', detail: '编排命令' },
    { name: 'inspect', detail: '查看详情' },
    { name: 'restart', detail: '重启容器' },
    { name: 'start', detail: '启动容器' },
    { name: 'stop', detail: '停止容器' },
    { name: 'images', detail: '镜像列表' },
    { name: 'pull', detail: '拉取镜像' },
    { name: 'stats', detail: '资源占用' },
    { name: 'system', detail: '系统与清理' },
    { name: 'network', detail: '网络管理' },
    { name: 'volume', detail: '数据卷' },
    { name: 'cp', detail: '容器文件互传' },
  ],
  'docker compose': [
    { name: 'up -d', detail: '后台启动' },
    { name: 'down', detail: '停止并移除' },
    { name: 'ps', detail: '编排状态' },
    { name: 'logs -f --tail=200', detail: '实时日志' },
    { name: 'restart', detail: '重启服务' },
    { name: 'pull', detail: '拉取镜像' },
    { name: 'build', detail: '构建镜像' },
    { name: 'exec', detail: '进入服务' },
  ],
  systemctl: [
    { name: 'status', detail: '查看状态' },
    { name: 'restart', detail: '重启服务' },
    { name: 'reload', detail: '重载配置' },
    { name: 'start', detail: '启动服务' },
    { name: 'stop', detail: '停止服务' },
    { name: 'enable', detail: '开机自启' },
    { name: 'disable', detail: '取消自启' },
    { name: 'list-units', detail: '单位列表' },
    { name: 'daemon-reload', detail: '重载 unit' },
  ],
  journalctl: [
    { name: '-u', detail: '指定服务' },
    { name: '-f', detail: '实时跟踪' },
    { name: '-n 100', detail: '最近 100 行' },
    { name: '--since "1 hour ago"', detail: '近 1 小时' },
    { name: '-p err', detail: '仅报错级别' },
  ],
  git: [
    { name: 'status', detail: '工作区状态' },
    { name: 'pull', detail: '拉取更新' },
    { name: 'log -n 10 --oneline', detail: '最近提交' },
    { name: 'diff', detail: '查看差异' },
    { name: 'branch', detail: '分支列表' },
    { name: 'checkout', detail: '切换分支' },
  ],
  nginx: [
    { name: '-t', detail: '校验配置' },
    { name: '-s reload', detail: '平滑重载' },
    { name: '-V', detail: '查看编译参数' },
  ],
  pm2: [
    { name: 'list', detail: '进程列表' },
    { name: 'logs', detail: '实时日志' },
    { name: 'restart', detail: '重启进程' },
    { name: 'reload', detail: '重载进程' },
    { name: 'monit', detail: '资源监控' },
  ],
};

/** 轻量跟踪本地命令行输入草稿；遇到光标移动或 shell 历史回溯后标记 uncertain，避免错误覆盖。 */
export class LineTracker {
  line = '';
  uncertain = false;

  reset(): void {
    this.line = '';
    this.uncertain = false;
  }

  feedInput(data: string): { submitted?: string; line: string; uncertain: boolean } {
    let submitted: string | undefined;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === '\x1b') {
        // 跳过完整的 ANSI/CSI 转义序列（方向键、Home/End、Alt 组合键等）
        this.uncertain = true;
        if (i + 1 < data.length && (data[i + 1] === '[' || data[i + 1] === 'O')) {
          i += 2;
          while (i < data.length) {
            const code = data.charCodeAt(i);
            if (code >= 0x40 && code <= 0x7e) break;
            i++;
          }
        } else if (i + 1 < data.length) {
          i++;
        }
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (!this.uncertain && this.line.trim()) {
          submitted = this.line;
        }
        this.line = '';
        this.uncertain = false;
        continue;
      }
      if (ch === '\x03' || ch === '\x15') {
        // Ctrl+C / Ctrl+U
        this.line = '';
        this.uncertain = false;
        continue;
      }
      if (ch === '\x17') {
        // Ctrl+W：删除前一个词及尾部空格
        this.line = this.line.replace(/\s+$/, '').replace(/\S+$/, '');
        continue;
      }
      if (ch === '\x7f' || ch === '\b') {
        const chars = Array.from(this.line);
        chars.pop();
        this.line = chars.join('');
        continue;
      }
      if (ch === '\t' || ch === '\x12' || ch === '\x01' || ch === '\x05') {
        // Tab / Ctrl+R / Ctrl+A / Ctrl+E 会改变光标位置或触发 shell 展开
        this.uncertain = true;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code >= 0x20) {
        this.line += ch;
      }
    }
    return { submitted, line: this.line, uncertain: this.uncertain };
  }
}

function stripAnsi(text: string): string {
  if (!text.includes('\x1b')) return text;
  return text.replace(ANSI_ESC_RE, '');
}

/** 处于全屏 TUI（alternate buffer，如 vim/htop/less）或密码提示时静默候选底栏。 */
export function shouldSuppressAutocomplete(recentOutput: string, isAltBuffer: boolean): boolean {
  if (isAltBuffer) return true;
  const cleaned = stripAnsi(recentOutput).slice(-220);
  if (!cleaned) return false;
  const tailLines = cleaned.split(/\r?\n/);
  const lastLine = tailLines[tailLines.length - 1] ?? '';
  return PASSWORD_PROMPT_RE.test(lastLine);
}

export function normalizePosixPath(p: string): string {
  const isAbs = p.startsWith('/');
  const parts = p.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length > 0) out.pop();
    } else {
      out.push(part);
    }
  }
  const joined = out.join('/');
  return isAbs ? `/${joined}` : joined || '.';
}

function unescapeShellFragment(raw: string): string {
  return raw.replace(/\\(.)/g, '$1');
}

function unquoteShellToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1);
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\([\\"$`])/g, '$1');
    }
  }
  return unescapeShellFragment(trimmed);
}

function findLastUnescapedSpace(s: string): number {
  let quote: '' | "'" | '"' = '';
  let last = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ' ') {
      last = i;
    }
  }
  return last;
}

function findLastUnescapedSlash(s: string): number {
  let quote: '' | "'" | '"' = '';
  let last = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '/') {
      last = i;
    }
  }
  return last;
}

/** 根据已执行的简单 `cd` 命令估算当前远端工作目录；遇到管道或 `cd -` 返回 null 表示未知。 */
export function updateTrackedCwd(currentCwd: string, homeDir: string, executedCmd: string): string | null {
  const trimmed = executedCmd.trim();
  if (!trimmed) return currentCwd;
  if (trimmed === 'cd' || trimmed === 'cd ~') return homeDir || '/';
  const match = /^cd\s+([^;&|]+)$/.exec(trimmed);
  if (!match) return currentCwd;
  const rawTarget = unquoteShellToken(match[1]);
  if (!rawTarget || rawTarget === '-') return null;
  const home = homeDir || '/';
  if (rawTarget === '~') return home;
  if (rawTarget.startsWith('~/')) {
    return normalizePosixPath(`${home}/${rawTarget.slice(2)}`);
  }
  if (rawTarget.startsWith('/')) {
    return normalizePosixPath(rawTarget);
  }
  const base = currentCwd && currentCwd.startsWith('/') ? currentCwd : home;
  return normalizePosixPath(`${base}/${rawTarget}`);
}

export function getCompletionContext(line: string): CompletionContext {
  // 找到最后一个未加引号的分隔符（; | && ||）之后作为当前命令段
  let quote: '' | "'" | '"' = '';
  let segStart = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ';' || ch === '|') {
      segStart = i + 1;
    } else if (ch === '&' && line[i + 1] === '&') {
      segStart = i + 2;
      i++;
    }
  }

  let segment = line.slice(segStart).replace(/^\s+/, '');
  if (segment.startsWith('sudo ')) {
    segment = segment.slice(5).replace(/^\s+/, '');
  }

  const lastSpace = findLastUnescapedSpace(segment);
  const token = lastSpace === -1 ? segment : segment.slice(lastSpace + 1);
  const tokenStart = line.length - token.length;
  const beforeToken = lastSpace === -1 ? '' : segment.slice(0, lastSpace).trim();
  const parts = beforeToken ? beforeToken.split(/\s+/) : [];
  const isCommandPos = parts.length === 0;
  const baseCmd = parts[0] ?? '';
  const prevToken = parts.length > 0 ? parts[parts.length - 1] : '';
  const looksLikePath =
    !isCommandPos &&
    (token.startsWith('/') ||
      token.startsWith('./') ||
      token.startsWith('../') ||
      token.startsWith('~/') ||
      token.includes('/') ||
      PATH_COMMANDS.has(baseCmd));

  return { segment, token, tokenStart, isCommandPos, baseCmd, prevToken, looksLikePath };
}

export function resolvePathQuery(token: string, currentCwd: string, homeDir: string): PathQuery | null {
  if (token.startsWith('-') && !token.includes('/')) return null;
  const home = homeDir || '/';
  const cwd = currentCwd && currentCwd.startsWith('/') ? currentCwd : home;
  const slashIdx = findLastUnescapedSlash(token);

  if (slashIdx === -1) {
    return { dirPath: cwd, prefix: unescapeShellFragment(token), displayPrefix: '' };
  }
  const rawDirPart = token.slice(0, slashIdx + 1);
  const dirPart = unescapeShellFragment(rawDirPart);
  const prefix = unescapeShellFragment(token.slice(slashIdx + 1));
  let dirPath: string;
  if (dirPart === '/') {
    dirPath = '/';
  } else if (dirPart === '~/' || dirPart === '~') {
    dirPath = home;
  } else if (dirPart.startsWith('~/')) {
    dirPath = normalizePosixPath(`${home}/${dirPart.slice(2)}`);
  } else if (dirPart.startsWith('/')) {
    dirPath = normalizePosixPath(dirPart);
  } else {
    dirPath = normalizePosixPath(`${cwd}/${dirPart}`);
  }
  return { dirPath, prefix, displayPrefix: rawDirPart };
}

function stripControlChars(name: string): string {
  return name.replace(/[\x00-\x1f\x7f\x80-\x9f]/g, '');
}

function escapePathForDisplay(base: string, name: string, isDir: boolean): string {
  const safeName = stripControlChars(name);
  const suffix = isDir ? '/' : '';
  // 对 POSIX Shell 元字符与空白做反斜杠转义，避免远端恶意文件名直接注入命令。
  const escaped = safeName.replace(/([\\ \t'"$`;&|<>(){}*?[\]!#~])/g, '\\$1');
  return `${base}${escaped}${suffix}`;
}

export function buildCompletions(params: {
  line: string;
  history: ReadonlyArray<HistorySuggestion>;
  dirEntries: ReadonlyArray<DirSuggestionEntry>;
  dirBasePath: string;
  currentCwd: string;
  homeDir: string;
  maxItems?: number;
}): CompletionItem[] {
  const { line, history, dirEntries, dirBasePath, currentCwd, homeDir, maxItems = 8 } = params;
  const trimmed = line.replace(/^\s+/, '');
  // 避免刚输入 1 个普通字符就频繁切换补全条；路径字符 `/` 不受限。
  if (!trimmed || (trimmed.length < 2 && !trimmed.includes('/'))) return [];

  const ctx = getCompletionContext(line);
  const out: CompletionItem[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: CompletionItem) => {
    const key = `${item.replaceLen}:${item.insertText}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  // 1. 历史命令（整行前缀优先，其次子串匹配）
  const qLower = trimmed.toLowerCase();
  const exactPrefix: HistorySuggestion[] = [];
  const substrMatch: HistorySuggestion[] = [];
  for (const h of history) {
    const cmdLower = h.command.toLowerCase();
    if (cmdLower === qLower) continue;
    if (cmdLower.startsWith(qLower)) {
      exactPrefix.push(h);
    } else if (qLower.length >= 2 && cmdLower.includes(qLower)) {
      substrMatch.push(h);
    }
  }
  for (const h of [...exactPrefix, ...substrMatch]) {
    if (out.length >= maxItems) break;
    pushUnique({
      id: `hist:${h.command}`,
      kind: 'history',
      label: h.command,
      detail: h.useCount > 1 ? `历史 · ${h.useCount}次` : '历史命令',
      insertText: h.command,
      replaceLen: trimmed.length,
    });
  }

  // 2. 远端 SFTP 路径补全
  if (ctx.looksLikePath && dirEntries.length > 0 && dirBasePath) {
    const pq = resolvePathQuery(ctx.token, currentCwd, homeDir);
    if (pq && pq.dirPath === dirBasePath) {
      const prefixLower = pq.prefix.toLowerCase();
      const showDot = pq.prefix.startsWith('.');
      const dirsOnly = DIR_ONLY_COMMANDS.has(ctx.baseCmd);
      const matched = dirEntries
        .filter((e) => {
          const isDir = e.isDir || Boolean(e.isLinkDir);
          if (dirsOnly && !isDir) return false;
          if (!showDot && e.name.startsWith('.')) return false;
          return e.name.toLowerCase().startsWith(prefixLower);
        })
        .sort((a, b) => {
          const ad = a.isDir || a.isLinkDir ? 0 : 1;
          const bd = b.isDir || b.isLinkDir ? 0 : 1;
          if (ad !== bd) return ad - bd;
          return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
        });

      for (const e of matched) {
        if (out.length >= maxItems) break;
        const safeLabelName = stripControlChars(e.name);
        if (!safeLabelName) continue;
        const isDir = e.isDir || Boolean(e.isLinkDir);
        const insertText = escapePathForDisplay(pq.displayPrefix, safeLabelName, isDir);
        if (insertText === ctx.token) continue;
        pushUnique({
          id: `path:${insertText}`,
          kind: 'path',
          label: isDir ? `${safeLabelName}/` : safeLabelName,
          detail: isDir ? '目录' : '文件',
          insertText,
          replaceLen: ctx.token.length,
        });
      }
    }
  }

  // 3. 常用命令 / 子命令词典
  const tokenLower = ctx.token.toLowerCase();
  if (ctx.isCommandPos && tokenLower.length >= 1) {
    for (const c of COMMON_COMMANDS) {
      if (out.length >= maxItems) break;
      if (!c.cmd.toLowerCase().startsWith(tokenLower) || c.cmd === ctx.token) continue;
      pushUnique({
        id: `cmd:${c.cmd}`,
        kind: 'command',
        label: c.cmd,
        detail: c.detail,
        insertText: c.cmd,
        replaceLen: ctx.token.length,
      });
    }
  } else if (!ctx.isCommandPos) {
    const segWithoutToken = ctx.segment.slice(0, Math.max(0, ctx.segment.length - ctx.token.length)).trim();
    const list = SUBCOMMANDS[segWithoutToken] ?? SUBCOMMANDS[ctx.baseCmd];
    if (list) {
      for (const sub of list) {
        if (out.length >= maxItems) break;
        if (!sub.name.toLowerCase().startsWith(tokenLower) || sub.name === ctx.token) continue;
        pushUnique({
          id: `sub:${segWithoutToken}:${sub.name}`,
          kind: 'subcommand',
          label: sub.name,
          detail: sub.detail,
          insertText: sub.name,
          replaceLen: ctx.token.length,
        });
      }
    }
  }

  return out.slice(0, maxItems);
}
