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
