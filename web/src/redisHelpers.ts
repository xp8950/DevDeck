import { isMySQLContainerImageOrPorts, tryPrettyJson } from './sqlHelpers.ts';
import type { DBEngineType } from './types.ts';

export { tryPrettyJson };

const REDIS_EXCLUDED_IMAGE_RE = /(exporter|insight|commander|sentinel|proxy)/i;

const REDIS_SERVER_IMAGE_RE =
  /^(redis|redis-stack|redis-stack-server|valkey)(-server)?$|(?:^|[-_.])(redis|redis-stack|valkey)(?:[-_.]?\d|$)/i;

/**
 * 归一化数据库引擎类型：旧版无 type 字段的连接一律默认为 mysql，确保 100% 向后兼容。
 */
export function normalizeDBEngineType(t?: string): DBEngineType {
  return (t ?? '').trim().toLowerCase() === 'redis' ? 'redis' : 'mysql';
}

/**
 * 判断容器镜像或端口映射是否为 Redis / Valkey 实例（自动排除 exporter、insight、commander、sentinel、proxy 等周边容器）。
 */
export function isRedisContainerImageOrPorts(
  image: string,
  ports?: readonly string[],
): boolean {
  const cleanImage = (image ?? '').trim().toLowerCase();
  const withoutDigest = cleanImage.split('@')[0] ?? '';
  const lastSlash = withoutDigest.lastIndexOf('/');
  const repoAndTag = lastSlash >= 0 ? withoutDigest.slice(lastSlash + 1) : withoutDigest;
  const baseName = repoAndTag.split(':')[0] ?? '';

  const excludedByImage = Boolean(baseName && REDIS_EXCLUDED_IMAGE_RE.test(baseName));
  if (excludedByImage) {
    return false;
  }

  if (baseName && REDIS_SERVER_IMAGE_RE.test(baseName)) {
    return true;
  }

  if (Array.isArray(ports)) {
    for (const raw of ports) {
      const trimmed = (raw ?? '').trim();
      if (!trimmed) continue;
      const arrowIdx = trimmed.indexOf('->');
      if (arrowIdx >= 0) {
        const ctrSide = trimmed.slice(arrowIdx + 2).trim();
        if (/^6379(?:\/tcp)?$/i.test(ctrSide)) {
          return true;
        }
      } else if (/(?:^|:)6379(?:\/tcp)?$/i.test(trimmed)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * 判断容器是否为可接入 DevDeck 统一数据库工作台的实例（MySQL 或 Redis）。
 */
export function isDatabaseContainerImageOrPorts(
  image: string,
  ports?: readonly string[],
): boolean {
  return (
    isMySQLContainerImageOrPorts(image, ports ?? []) ||
    isRedisContainerImageOrPorts(image, ports)
  );
}

/**
 * 格式化 Redis TTL（秒）：-1 为永不过期，-2 为已过期，其余按紧凑人类可读时长展示。
 */
export function formatRedisTTL(ttlSec: number): string {
  if (!Number.isFinite(ttlSec)) return '—';
  if (ttlSec === -1) return '永不过期';
  if (ttlSec === -2 || ttlSec < 0) return '已过期';
  const total = Math.floor(ttlSec);
  if (total < 60) {
    return `${total}s`;
  }
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}m ${s}s`;
  }
  if (total < 86400) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return `${h}h ${m}m`;
  }
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  return `${d}d ${h}h`;
}

/**
 * 返回 Redis 数据类型的紧凑短标签及 Tailwind 样式（严守 DevDeck 低饱和浅色边框胶囊风格）。
 */
export function redisTypeBadgeMeta(type: string): { label: string; badgeClass: string } {
  const norm = (type ?? '').trim().toLowerCase();
  switch (norm) {
    case 'string':
      return {
        label: 'STR',
        badgeClass: 'border-accent-border bg-accent-soft text-accent-fg',
      };
    case 'hash':
      return {
        label: 'HASH',
        badgeClass: 'border-info-border bg-info-soft text-info-fg',
      };
    case 'list':
      return {
        label: 'LIST',
        badgeClass: 'border-success-border bg-success-soft text-success-fg',
      };
    case 'set':
      return {
        label: 'SET',
        badgeClass: 'border-warning-border bg-warning-soft text-warning-fg',
      };
    case 'zset':
      return {
        label: 'ZSET',
        badgeClass: 'border-info-border bg-info-soft text-info-fg',
      };
    case 'stream':
      return {
        label: 'STREAM',
        badgeClass: 'border-line bg-sunken text-fg-2',
      };
    default:
      return {
        label: norm ? norm.toUpperCase() : 'KEY',
        badgeClass: 'border-line bg-sunken text-fg-2',
      };
  }
}

/**
 * 支持双引号、单引号与反斜杠转义的 Redis 命令行分词器（与服务端解析保持一致）。
 */
export function tokenizeRedisCommand(raw: string): string[] {
  const tokens: string[] = [];
  const s = raw ?? '';
  const n = s.length;
  let i = 0;

  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) break;

    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let buf = '';
      while (i < n && s[i] !== quote) {
        if (quote === '"' && s[i] === '\\' && i + 1 < n) {
          const next = s[i + 1];
          if (next === 'n') buf += '\n';
          else if (next === 'r') buf += '\r';
          else if (next === 't') buf += '\t';
          else buf += next;
          i += 2;
        } else if (quote === "'" && s[i] === '\\' && i + 1 < n && s[i + 1] === "'") {
          buf += "'";
          i += 2;
        } else {
          buf += s[i];
          i++;
        }
      }
      if (i < n && s[i] === quote) i++;
      tokens.push(buf);
      continue;
    }

    let buf = '';
    while (i < n && !/\s/.test(s[i])) {
      buf += s[i];
      i++;
    }
    if (buf) tokens.push(buf);
  }

  return tokens;
}

const BLOCKED_REDIS_CMDS = new Set([
  'MONITOR',
  'SUBSCRIBE',
  'PSUBSCRIBE',
  'SSUBSCRIBE',
  'UNSUBSCRIBE',
  'PUNSUBSCRIBE',
  'SUNSUBSCRIBE',
  'BLPOP',
  'BRPOP',
  'BRPOPLPUSH',
  'BLMOVE',
  'BLMPOP',
  'BZPOPMIN',
  'BZPOPMAX',
  'BZMPOP',
  'SYNC',
  'PSYNC',
  'REPLCONF',
  'WAIT',
  'WAITAOF',
]);

const READONLY_REDIS_CMDS = new Set([
  // Connection & Server
  'PING',
  'ECHO',
  'TIME',
  'DBSIZE',
  'LASTSAVE',
  'ROLE',
  'INFO',
  // Keys (non-blocking)
  'EXISTS',
  'TYPE',
  'TTL',
  'PTTL',
  'EXPIRETIME',
  'PEXPIRETIME',
  'SCAN',
  'RANDOMKEY',
  'DUMP',
  // String
  'GET',
  'MGET',
  'STRLEN',
  'GETRANGE',
  'SUBSTR',
  'GETBIT',
  'BITCOUNT',
  'BITPOS',
  'BITFIELD_RO',
  'LCS',
  // Hash
  'HGET',
  'HMGET',
  'HGETALL',
  'HKEYS',
  'HVALS',
  'HLEN',
  'HEXISTS',
  'HSTRLEN',
  'HRANDFIELD',
  'HSCAN',
  // List
  'LLEN',
  'LRANGE',
  'LINDEX',
  'LPOS',
  // Set
  'SMEMBERS',
  'SCARD',
  'SISMEMBER',
  'SMISMEMBER',
  'SRANDMEMBER',
  'SINTER',
  'SUNION',
  'SDIFF',
  'SSCAN',
  'SINTERCARD',
  // ZSet
  'ZRANGE',
  'ZREVRANGE',
  'ZRANGEBYSCORE',
  'ZREVRANGEBYSCORE',
  'ZRANGEBYLEX',
  'ZREVRANGEBYLEX',
  'ZCARD',
  'ZCOUNT',
  'ZLEXCOUNT',
  'ZSCORE',
  'ZMSCORE',
  'ZRANK',
  'ZREVRANK',
  'ZSCAN',
  'ZRANDMEMBER',
  // HyperLogLog / Geo / Stream
  'PFCOUNT',
  'GEOPOS',
  'GEODIST',
  'GEOHASH',
  'GEOSEARCH',
  'GEORADIUS_RO',
  'GEORADIUSBYMEMBER_RO',
  'XRANGE',
  'XREVRANGE',
  'XLEN',
  'XPENDING',
]);

const SUBCOMMAND_READONLY: Readonly<Record<string, ReadonlySet<string>>> = {
  CLIENT: new Set(['LIST', 'GETNAME', 'ID', 'INFO', 'GETREDIR']),
  ACL: new Set(['LIST', 'USERS', 'WHOAMI', 'GETUSER', 'CAT']),
  CLUSTER: new Set([
    'INFO',
    'NODES',
    'SLOTS',
    'SHARDS',
    'KEYSLOT',
    'COUNTKEYSINSLOT',
    'GETKEYSINSLOT',
    'LINKS',
    'MYID',
    'MYSHARDID',
  ]),
  CONFIG: new Set(['GET']),
  MEMORY: new Set(['USAGE', 'STATS', 'DOCTOR', 'MALLOC-STATS']),
  OBJECT: new Set(['ENCODING', 'FREQ', 'IDLETIME', 'REFCOUNT', 'HELP']),
  SLOWLOG: new Set(['GET', 'LEN']),
  COMMAND: new Set(['COUNT', 'INFO', 'LIST', 'DOCS', 'GETKEYS']),
  LATENCY: new Set(['LATEST', 'HISTORY', 'DOCTOR', 'GRAPH']),
  PUBSUB: new Set(['CHANNELS', 'NUMSUB', 'NUMPAT', 'SHARDCHANNELS', 'SHARDNUMSUB']),
  XINFO: new Set(['STREAM', 'GROUPS', 'CONSUMERS']),
  MODULE: new Set(['LIST']),
  SCRIPT: new Set(['EXISTS']),
  FUNCTION: new Set(['LIST', 'STATS']),
};

// 除显式只读子命令外，其余子命令一律视为高危管理操作（与服务端 guard.go 对齐）
const SUBCOMMAND_DANGEROUS_OTHERS = new Set([
  'ACL',
  'CLUSTER',
  'CONFIG',
  'MODULE',
  'SCRIPT',
  'FUNCTION',
]);

const SUBCOMMAND_DANGEROUS: Readonly<Record<string, ReadonlySet<string>>> = {
  CLIENT: new Set(['KILL', 'PAUSE']),
  SLOWLOG: new Set(['RESET']),
  MEMORY: new Set(['PURGE']),
};

/**
 * 前端 Redis 命令安全预检（与服务端 guard.go 规则对齐）：
 * 区分阻断命令（阻塞/订阅流）、高危确认命令（FLUSHDB/FLUSHALL/SHUTDOWN/CONFIG SET/EVAL/KEYS/DEBUG 等）、普通写命令与只读命令。
 */
export function detectClientDangerousRedisCmd(raw: string): {
  isWrite: boolean;
  isDangerous: boolean;
  isBlocked: boolean;
  reason?: string;
  command: string;
} {
  const tokens = tokenizeRedisCommand(raw);
  if (tokens.length === 0) {
    return { isWrite: false, isDangerous: false, isBlocked: false, command: '' };
  }

  const cmd = tokens[0].toUpperCase();
  const sub = tokens.length > 1 ? tokens[1].toUpperCase() : '';
  const compound = sub ? `${cmd} ${sub}` : cmd;

  if (BLOCKED_REDIS_CMDS.has(cmd)) {
    return {
      isWrite: false,
      isDangerous: false,
      isBlocked: true,
      reason: `命令 ${cmd} 为阻塞或订阅流式命令，不支持在单次命令控制台中执行`,
      command: cmd,
    };
  }

  // XREAD / XREADGROUP 携带 BLOCK 参数时为阻塞读取
  if (
    (cmd === 'XREAD' || cmd === 'XREADGROUP') &&
    tokens.slice(1).some((t) => t.toUpperCase() === 'BLOCK')
  ) {
    return {
      isWrite: cmd === 'XREADGROUP',
      isDangerous: false,
      isBlocked: true,
      reason: `命令 ${cmd} 携带 BLOCK 阻塞参数，不支持在单次命令控制台中执行`,
      command: cmd,
    };
  }

  if (cmd === 'XREAD') {
    return { isWrite: false, isDangerous: false, isBlocked: false, command: cmd };
  }

  // 无条件高危写/运维命令
  if (cmd === 'FLUSHDB' || cmd === 'FLUSHALL') {
    return {
      isWrite: true,
      isDangerous: true,
      isBlocked: false,
      reason: `检测到 ${cmd} 清库命令，将永久清空数据且不可恢复`,
      command: cmd,
    };
  }
  if (cmd === 'SHUTDOWN') {
    return {
      isWrite: true,
      isDangerous: true,
      isBlocked: false,
      reason: '检测到 SHUTDOWN 命令，将直接关闭 Redis 服务进程',
      command: cmd,
    };
  }
  if (cmd === 'DEBUG') {
    return {
      isWrite: true,
      isDangerous: true,
      isBlocked: false,
      reason: '检测到 DEBUG 底层调试命令，可能导致主线程阻塞或服务异常退出',
      command: compound,
    };
  }
  if (cmd === 'KEYS') {
    return {
      isWrite: true,
      isDangerous: true,
      isBlocked: false,
      reason: '检测到 KEYS 全库扫描命令，数据量大时会阻塞 Redis 主线程，建议使用 SCAN 替代',
      command: cmd,
    };
  }
  if (cmd === 'EVAL' || cmd === 'EVALSHA' || cmd === 'FCALL') {
    return {
      isWrite: true,
      isDangerous: true,
      isBlocked: false,
      reason: `检测到脚本执行命令 ${cmd}，可能修改数据或长时间阻塞主线程`,
      command: cmd,
    };
  }
  if (cmd === 'EVAL_RO' || cmd === 'EVALSHA_RO' || cmd === 'FCALL_RO') {
    return {
      isWrite: true,
      isDangerous: true,
      isBlocked: false,
      reason: `检测到只读脚本执行命令 ${cmd}，复杂脚本可能阻塞 Redis 主线程`,
      command: cmd,
    };
  }
  if (
    cmd === 'SWAPDB' ||
    cmd === 'SLAVEOF' ||
    cmd === 'REPLICAOF' ||
    cmd === 'FAILOVER' ||
    cmd === 'MIGRATE' ||
    cmd === 'RESTORE' ||
    cmd === 'RESTORE-ASKING' ||
    cmd === 'SAVE' ||
    cmd === 'BGSAVE' ||
    cmd === 'BGREWRITEAOF'
  ) {
    return {
      isWrite: true,
      isDangerous: true,
      isBlocked: false,
      reason: `检测到高危运维命令 ${cmd}，可能影响数据一致性或阻塞主线程`,
      command: cmd,
    };
  }

  // 带子命令的运维/配置命令族
  if (Object.prototype.hasOwnProperty.call(SUBCOMMAND_READONLY, cmd)) {
    const roSubs = SUBCOMMAND_READONLY[cmd];
    const dangerSubs = SUBCOMMAND_DANGEROUS[cmd];
    if (sub && roSubs.has(sub)) {
      return { isWrite: false, isDangerous: false, isBlocked: false, command: compound };
    }
    if ((sub && dangerSubs?.has(sub)) || SUBCOMMAND_DANGEROUS_OTHERS.has(cmd)) {
      return {
        isWrite: true,
        isDangerous: true,
        isBlocked: false,
        reason: `检测到高危管理命令 ${compound}，将修改运行时配置或服务状态`,
        command: compound,
      };
    }
    // 未显式归类到只读的子命令保守按写命令处理
    return { isWrite: true, isDangerous: false, isBlocked: false, command: compound };
  }

  if (READONLY_REDIS_CMDS.has(cmd)) {
    return { isWrite: false, isDangerous: false, isBlocked: false, command: cmd };
  }

  // 默认 fail-closed 为写命令（SET/DEL/UNLINK/HSET/LPUSH/SADD/ZADD/EXPIRE 等）
  return { isWrite: true, isDangerous: false, isBlocked: false, command: cmd };
}
