import type { TunnelView } from './types.ts';

export interface ContainerForwardTarget {
  key: string;
  displayHost: string;
  displayContainer: string;
  remoteHost: string;
  remotePort: number;
}

const PUBLISHED_TCP_RE = /^(?:(.+):)?(\d+)->(\d+\/tcp)$/i;
const EXPOSED_TCP_RE = /^(\d+)\/tcp$/i;

const NON_HTTP_PORTS = new Set<number>([
  21, 22, 23, 25, 53, 110, 143, 389, 445, 465, 587, 636, 993, 995,
  1433, 1521, 2181, 2379, 3306, 3389, 5432, 5672, 6379, 6380, 9042, 9092, 11211, 27017, 27018,
]);

/**
 * 将远端监听绑定地址归一化为 SSH 转发目标地址：
 * 通配地址（0.0.0.0、::、[::]、*、::ffff:0.0.0.0）与环回地址（127.0.0.1、::1）统一归一化为 127.0.0.1。
 */
export function normalizeForwardRemoteHost(bindAddr: string): string {
  const clean = (bindAddr ?? '').trim().replace(/^\[|\]$/g, '');
  const lower = clean.toLowerCase();
  if (
    !lower ||
    lower === '0.0.0.0' ||
    lower === '::' ||
    lower === '*' ||
    lower === '::ffff:0.0.0.0' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '::ffff:127.0.0.1' ||
    lower === 'localhost'
  ) {
    return '127.0.0.1';
  }
  return clean;
}

export function findActiveTunnel(
  tunnels: readonly TunnelView[],
  serverId: string,
  remoteHost: string,
  remotePort: number,
): TunnelView | undefined {
  const targetHost = normalizeForwardRemoteHost(remoteHost).toLowerCase();
  return tunnels.find(
    (t) =>
      t.serverId === serverId &&
      t.remotePort === remotePort &&
      normalizeForwardRemoteHost(t.remoteHost).toLowerCase() === targetHost,
  );
}

export function isLikelyHttpPort(port: number): boolean {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return !NON_HTTP_PORTS.has(port);
}

/**
 * 启动时决定激活的主机 ID：
 * - 若本地已记住上次连接的主机且仍在列表中（含用户主动选择的 'local'），直接恢复；
 * - 若无记录或旧记录主机已删除，且存在远程 SSH 主机，优先自动连第一台远程主机，避免落到未启动的本机 Docker。
 */
export function resolveInitialServerId(
  savedId: string | null | undefined,
  servers: readonly { id: string }[],
  localId: string,
): string {
  const trimmed = (savedId ?? '').trim();
  if (trimmed === localId) return localId;
  if (trimmed && servers.some((s) => s.id === trimmed)) return trimmed;
  if (servers.length > 0) return servers[0].id;
  return localId;
}

/**
 * 从容器端口列表与首个容器内网 IP 提取可通过 SSH 转发到本机 127.0.0.1 的 TCP 目标。
 * - 已映射宿主机端口（0.0.0.0:48080->8080/tcp、:::48080->8080/tcp、127.0.0.1:6379->6379/tcp）统一按宿主机 127.0.0.1:<hostPort> 去重；
 * - 未暴露宿主机端口但有容器网桥 IP 的 TCP 端口（如 3306/tcp），直接通过远端宿主机转发至 <containerIp>:3306。
 */
export function extractContainerForwardTargets(
  ports: readonly string[],
  firstNetworkIp?: string,
): ContainerForwardTarget[] {
  const out: ContainerForwardTarget[] = [];
  const seen = new Set<string>();
  const cleanIp = (firstNetworkIp ?? '').trim();

  for (const raw of ports) {
    const trimmed = raw.trim();
    const pub = PUBLISHED_TCP_RE.exec(trimmed);
    if (pub) {
      const hostBind = (pub[1] ?? '').trim() || '0.0.0.0';
      const hostPort = Number(pub[2]);
      const ctrSide = pub[3].toLowerCase();
      if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) continue;
      // IPv6 通配 :::port 与 0.0.0.0:port 指向宿主机同一监听端口，统一走远端 127.0.0.1:hostPort
      const remoteHost = normalizeForwardRemoteHost(hostBind);
      const key = `${remoteHost}:${hostPort}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        displayHost: `${hostBind}:${hostPort}`,
        displayContainer: ctrSide,
        remoteHost,
        remotePort: hostPort,
      });
      continue;
    }

    const exp = EXPOSED_TCP_RE.exec(trimmed);
    if (exp && cleanIp) {
      const ctrPort = Number(exp[1]);
      if (!Number.isInteger(ctrPort) || ctrPort < 1 || ctrPort > 65535) continue;
      const key = `${cleanIp}:${ctrPort}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        displayHost: `容器内网 ${cleanIp}`,
        displayContainer: `${ctrPort}/tcp`,
        remoteHost: cleanIp,
        remotePort: ctrPort,
      });
    }
  }
  return out;
}
