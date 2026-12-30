/**
 * 多容器日志墙断线重连、SSH 并发通道受限识别与并发降级辅助函数。
 */

/** 首次进入日志墙默认自动勾选的容器数（低于 OpenSSH 默认 MaxSessions 10，避免打满通道引发 502）。 */
export const DEFAULT_AUTO_STREAMS = 6;

const CHANNEL_LIMIT_RE =
  /maxsessions|并发通道|administratively prohibited|channel open failed|resource shortage|\bopen failed\b/i;

export function isSSHChannelLimitError(message: string): boolean {
  if (!message) return false;
  return CHANNEL_LIMIT_RE.test(message);
}

/** 计算指数退避重连等待时间（通道受限时起始更克制，避免重试风暴进一步压垮 sshd）。 */
export function computeReconnectDelayMs(attempt: number, channelLimited: boolean): number {
  const n = Math.max(0, Math.floor(attempt));
  const base = channelLimited ? 2500 : 1200;
  return Math.min(15000, base * Math.pow(2, Math.min(n, 4)));
}

export function shouldAutoReconnect(params: {
  attempt: number;
  maxAttempts: number;
  endedCleanly: boolean;
  disposed: boolean;
  paused: boolean;
}): boolean {
  if (params.disposed || params.paused || params.endedCleanly) return false;
  return params.attempt < params.maxAttempts;
}

/** 一键降低并发流数：将当前订阅列表平滑缩减到安全区间，保留前面的高优先级容器顺序。 */
export function suggestReducedStreamIds(ids: readonly string[], preferredMax = 4): string[] {
  if (ids.length <= 2) return [...ids];
  const half = Math.max(2, Math.floor(ids.length / 2));
  const target = Math.min(preferredMax, half);
  return ids.slice(0, target);
}

/** 单个容器实时日志流的已消费水位，用于托盘休眠唤醒或断线重连时无损过滤回放的重复 tail 行。 */
export interface LogWatermark {
  lastTsKey: string;
  sameTsCounts: Map<string, number>;
}

const DOCKER_TS_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

/** 将 Docker RFC3339Nano 时间戳归一化为固定 9 位纳秒的 UTC 可比较键。 */
export function normalizeDockerTimestampKey(ts: string | undefined): string {
  const raw = (ts ?? '').trim();
  if (!raw) return '';
  const m = DOCKER_TS_RE.exec(raw);
  if (!m) return raw;
  const [, dateTimePart, fracPart = '', tzPart] = m;
  const nanos = fracPart.padEnd(9, '0');
  if (tzPart === 'Z') {
    return `${dateTimePart}.${nanos}Z`;
  }
  const secMs = Date.parse(`${dateTimePart}${tzPart}`);
  if (Number.isNaN(secMs)) {
    return `${dateTimePart}.${nanos}${tzPart}`;
  }
  const utcSec = new Date(secMs).toISOString().slice(0, 19);
  return `${utcSec}.${nanos}Z`;
}

export function createLogWatermark(): LogWatermark {
  return {
    lastTsKey: '',
    sameTsCounts: new Map<string, number>(),
  };
}

export function advanceLogWatermark(
  wm: LogWatermark,
  ts: string | undefined,
  stream: string | undefined,
  cleanLine: string,
): void {
  const tsKey = normalizeDockerTimestampKey(ts);
  if (!tsKey) return;
  const sig = `${stream ?? 'stdout'}\0${cleanLine}`;
  if (!wm.lastTsKey || tsKey > wm.lastTsKey) {
    wm.lastTsKey = tsKey;
    wm.sameTsCounts.clear();
    wm.sameTsCounts.set(sig, 1);
  } else if (tsKey === wm.lastTsKey && wm.sameTsCounts.size < 256) {
    wm.sameTsCounts.set(sig, (wm.sameTsCounts.get(sig) ?? 0) + 1);
  }
}

/**
 * 基于休眠/断线前的水位快照生成重连去重器：
 * 跳过早于水位的历史回放行、按次数精确抵消同纳秒已见行，并放行同纳秒新增行与后续实时行。
 */
export function createResumeDeduper(
  wm: LogWatermark,
): (ts: string | undefined, stream: string | undefined, cleanLine: string) => boolean {
  const resumeTsKey = wm.lastTsKey;
  const skipBudget = new Map<string, number>(wm.sameTsCounts);
  let passedWatermark = !resumeTsKey;
  return (ts: string | undefined, stream: string | undefined, cleanLine: string): boolean => {
    if (!resumeTsKey) {
      advanceLogWatermark(wm, ts, stream, cleanLine);
      return true;
    }
    const tsKey = normalizeDockerTimestampKey(ts);
    if (!tsKey) {
      return passedWatermark;
    }
    if (tsKey < resumeTsKey) {
      passedWatermark = false;
      return false;
    }
    if (tsKey === resumeTsKey) {
      const sig = `${stream ?? 'stdout'}\0${cleanLine}`;
      const rem = skipBudget.get(sig) ?? 0;
      if (rem > 0) {
        skipBudget.set(sig, rem - 1);
        passedWatermark = false;
        return false;
      }
    }
    passedWatermark = true;
    advanceLogWatermark(wm, ts, stream, cleanLine);
    return true;
  };
}
