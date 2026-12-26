import { useMemo } from 'react';
import {
  Activity,
  Cpu,
  Database,
  KeyRound,
  RefreshCw,
  Server,
  Users,
} from 'lucide-react';
import type { RedisDBSlot, RedisServerSummary } from '../../types';
import { formatBytes, formatUptime } from '../../utils';
import InlineAlert from '../InlineAlert';
import LatticeLoader from '../fx/LatticeLoader';

export interface RedisSummaryTabProps {
  summary: RedisServerSummary | null;
  loading: boolean;
  error: string;
  activeDb: number;
  onSelectDb: (db: number) => void;
  onRefresh: () => void;
}

function computeHitRateDisplay(summary: RedisServerSummary): {
  valueText: string;
  subText: string;
} {
  const hits = Number.isFinite(summary.keyspaceHits) ? summary.keyspaceHits : 0;
  const misses = Number.isFinite(summary.keyspaceMisses) ? summary.keyspaceMisses : 0;
  const total = hits + misses;
  if (total > 0) {
    const pct = (hits / total) * 100;
    return {
      valueText: `${pct.toFixed(1)}%`,
      subText: `命中 ${hits.toLocaleString()} / 未命中 ${misses.toLocaleString()}`,
    };
  }
  if (Number.isFinite(summary.hitRate) && summary.hitRate > 0) {
    const pct = summary.hitRate <= 1 ? summary.hitRate * 100 : summary.hitRate;
    return {
      valueText: `${pct.toFixed(1)}%`,
      subText: '来自服务端统计',
    };
  }
  return {
    valueText: '—',
    subText: '暂无键值查询命中统计',
  };
}

export default function RedisSummaryTab({
  summary,
  loading,
  error,
  activeDb,
  onSelectDb,
  onRefresh,
}: RedisSummaryTabProps) {
  const dbSlots = useMemo<RedisDBSlot[]>(() => {
    const byDb = new Map<number, RedisDBSlot>();
    for (let i = 0; i < 16; i++) {
      byDb.set(i, { db: i, keys: 0, expires: 0 });
    }
    if (summary?.databases) {
      for (const slot of summary.databases) {
        if (Number.isInteger(slot.db) && slot.db >= 0) {
          byDb.set(slot.db, {
            db: slot.db,
            keys: Math.max(0, slot.keys || 0),
            expires: Math.max(0, slot.expires || 0),
          });
        }
      }
    }
    return Array.from(byDb.values()).sort((a, b) => a.db - b.db);
  }, [summary]);

  const maxSlotKeys = useMemo(
    () => dbSlots.reduce((acc, s) => Math.max(acc, s.keys), 0),
    [dbSlots],
  );

  const nonEmptyDbCount = useMemo(
    () => dbSlots.filter((s) => s.keys > 0).length,
    [dbSlots],
  );

  const hitRateInfo = useMemo(
    () => (summary ? computeHitRateDisplay(summary) : null),
    [summary],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-surface-2">
      {/* 顶部工具栏（严格 40px 高度，内部控件统一 28px / h-7） */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <Server className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
          <span className="truncate font-semibold text-fg">Redis 服务概览</span>
          {summary && (
            <>
              <span className="font-mono-code rounded-sm border border-accent-border bg-accent-soft px-1.5 py-0.5 text-xs font-semibold text-accent-fg">
                v{summary.version || '—'}
              </span>
              {summary.mode && (
                <span className="font-mono-code rounded-sm border border-line bg-surface-2 px-1.5 py-0.5 text-xs text-fg-2">
                  {summary.mode}
                </span>
              )}
              {summary.role && (
                <span className="font-mono-code rounded-sm border border-line bg-surface-2 px-1.5 py-0.5 text-xs text-fg-2">
                  {summary.role}
                </span>
              )}
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-accent-fg ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>

      {/* 主体内容滚动区 */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {error && <InlineAlert tone="error" mono={false} message={error} />}

        {loading && !summary ? (
          <div className="dv-card flex h-56 items-center justify-center gap-2.5 text-xs text-fg-3">
            <LatticeLoader />
            <span>正在采集 Redis 服务运行指标与 Keyspace 分布…</span>
          </div>
        ) : summary ? (
          <>
            {/* 核心运行指标卡片网格 */}
            <section aria-label="Redis 运行指标" className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              <div className="dv-card flex flex-col justify-between p-3.5">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-fg-3">
                  <span>版本与模式</span>
                  <Server className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                </div>
                <div className="mt-2">
                  <div className="font-mono-code truncate text-base font-semibold text-fg">
                    {summary.version || '—'}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-fg-3">
                    <span className="font-mono-code">{summary.mode || 'standalone'}</span>
                    {' · '}
                    <span className="font-mono-code">{summary.role || 'master'}</span>
                  </div>
                </div>
              </div>

              <div className="dv-card flex flex-col justify-between p-3.5">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-fg-3">
                  <span>已用内存</span>
                  <Cpu className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                </div>
                <div className="mt-2">
                  <div className="font-mono-code truncate text-base font-semibold text-fg">
                    {summary.usedMemoryHuman || formatBytes(summary.usedMemoryBytes)}
                  </div>
                  <div className="font-mono-code mt-0.5 truncate text-xs text-fg-3">
                    {summary.usedMemoryBytes.toLocaleString()} B
                  </div>
                </div>
              </div>

              <div className="dv-card flex flex-col justify-between p-3.5">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-fg-3">
                  <span>活跃连接数</span>
                  <Users className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                </div>
                <div className="mt-2">
                  <div className="font-mono-code truncate text-base font-semibold text-fg">
                    {summary.connectedClients.toLocaleString()}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-fg-3">
                    运行 {formatUptime(summary.uptimeSec)}
                  </div>
                </div>
              </div>

              <div className="dv-card flex flex-col justify-between p-3.5">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-fg-3">
                  <span>缓存命中率</span>
                  <Activity className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                </div>
                <div className="mt-2">
                  <div className="font-mono-code truncate text-base font-semibold text-accent-fg">
                    {hitRateInfo?.valueText ?? '—'}
                  </div>
                  <div
                    title={hitRateInfo?.subText}
                    className="mt-0.5 truncate text-xs text-fg-3"
                  >
                    {hitRateInfo?.subText}
                  </div>
                </div>
              </div>

              <div className="dv-card flex flex-col justify-between p-3.5">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-fg-3">
                  <span>总 Key 数</span>
                  <KeyRound className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                </div>
                <div className="mt-2">
                  <div className="font-mono-code truncate text-base font-semibold text-fg">
                    {summary.totalKeys.toLocaleString()}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-fg-3">
                    活跃于 <span className="font-mono-code">{nonEmptyDbCount}</span> 个逻辑库
                  </div>
                </div>
              </div>
            </section>

            {/* DB 0–15 分布与快捷跳转 */}
            <section aria-label="逻辑库分布" className="dv-card overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2 px-4 py-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                  <Database className="h-3.5 w-3.5 text-accent-fg" />
                  <span>逻辑库分布 ({dbSlots.length})</span>
                </div>
                <span className="text-xs text-fg-3">
                  点击任意逻辑库可立即跳转至左侧键值浏览器
                </span>
              </div>

              <div className="grid grid-cols-1 gap-2 bg-surface p-3.5 sm:grid-cols-2 xl:grid-cols-4">
                {dbSlots.map((slot) => {
                  const isActive = slot.db === activeDb;
                  const ratioPct =
                    maxSlotKeys > 0 && slot.keys > 0
                      ? Math.max(4, Math.round((slot.keys / maxSlotKeys) * 100))
                      : 0;
                  return (
                    <button
                      key={slot.db}
                      type="button"
                      onClick={() => onSelectDb(slot.db)}
                      className={`group flex flex-col gap-2 rounded-md border px-3 py-2.5 text-left transition ${
                        isActive
                          ? 'border-accent bg-accent-soft'
                          : 'border-line bg-surface hover:border-accent-border hover:bg-surface-2'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`font-mono-code text-xs font-semibold ${
                              isActive
                                ? 'text-accent-fg'
                                : slot.keys > 0
                                  ? 'text-fg'
                                  : 'text-fg-3'
                            }`}
                          >
                            db{slot.db}
                          </span>
                          {isActive && (
                            <span className="rounded bg-accent-solid px-1.5 py-0.5 text-caption font-semibold text-white">
                              当前
                            </span>
                          )}
                        </div>
                        <span
                          className={`font-mono-code text-xs font-semibold ${
                            slot.keys > 0 ? 'text-fg' : 'text-fg-3'
                          }`}
                        >
                          {slot.keys.toLocaleString()}
                        </span>
                      </div>

                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-sunken">
                        <div
                          style={{ width: `${ratioPct}%` }}
                          className={`h-full rounded-full transition-[width] duration-200 ${
                            isActive ? 'bg-accent' : 'bg-accent group-hover:bg-accent'
                          }`}
                        />
                      </div>

                      <div className="flex items-center justify-between text-xs text-fg-3">
                        <span>
                          键数 <span className="font-mono-code">{slot.keys.toLocaleString()}</span>
                        </span>
                        <span>
                          设过期 <span className="font-mono-code">{slot.expires.toLocaleString()}</span>
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          </>
        ) : (
          <div className="dv-card flex h-44 flex-col items-center justify-center gap-2 text-xs text-fg-3">
            <span>暂无 Redis 服务信息</span>
            <button type="button" onClick={onRefresh} className="dv-btn-secondary h-7 px-3 text-xs">
              重新获取
            </button>
          </div>
        )}
      </div>

      {/* 底部状态栏（40px 高度，与侧边栏 SSH 终端底栏严格齐平） */}
      <div className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-3 text-xs text-fg-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span>
            当前库 <strong className="font-mono-code text-fg">db{activeDb}</strong>
          </span>
          {summary && (
            <>
              <span className="text-fg-3">·</span>
              <span className="truncate text-fg-3">
                共 <strong className="font-mono-code text-fg">{summary.totalKeys.toLocaleString()}</strong> 个键，
                已用内存 <strong className="font-mono-code text-fg">{summary.usedMemoryHuman || formatBytes(summary.usedMemoryBytes)}</strong>
              </span>
            </>
          )}
        </div>
        <span className="font-mono-code shrink-0 text-xs text-fg-3">
          {summary ? `Redis ${summary.version}` : '—'}
        </span>
      </div>
    </div>
  );
}
