import { useMemo } from 'react';
import {
  Container,
  Database,
  Eye,
  Loader2,
  Lock,
  LockOpen,
  Pencil,
  Plus,
  RefreshCw,
  Table2,
  Trash2,
} from 'lucide-react';
import { formatRedisTTL, normalizeDBEngineType, redisTypeBadgeMeta } from '../../redisHelpers';
import type {
  DBConnView,
  DBDatabaseSummary,
  DBEngineType,
  DBTableSummary,
  DiscoveredDBContainer,
  RedisKeyMeta,
  RedisServerSummary,
} from '../../types';
import { shortImage } from '../../utils';
import Badge from '../Badge';
import { AnimatedList, AnimatedListItem } from '../fx/AnimatedList';
import LatticeLoader from '../fx/LatticeLoader';
import { useFxLevel } from '../fx/useFxLevel';
import SearchInput from '../SearchInput';
import Select, { type SelectOption } from '../Select';

const REDIS_TYPE_FILTER_OPTIONS: SelectOption[] = [
  { value: '', label: '全部' },
  { value: 'string', label: 'STR' },
  { value: 'hash', label: 'HASH' },
  { value: 'list', label: 'LIST' },
  { value: 'set', label: 'SET' },
  { value: 'zset', label: 'ZSET' },
];

/**
 * 格式化连接地址摘要（Redis 无用户名时省略 user@ 前缀）。
 */
export function formatConnEndpoint(
  conn: Pick<DBConnView, 'type' | 'user' | 'host' | 'port'>,
): string {
  const engine = normalizeDBEngineType(conn.type);
  if (engine === 'redis') {
    return conn.user ? `${conn.user}@${conn.host}:${conn.port}` : `${conn.host}:${conn.port}`;
  }
  return `${conn.user}@${conn.host}:${conn.port}`;
}

/**
 * 判断两个容器 ID（支持短 ID 与完整 ID 双向前缀匹配）是否指向同一容器。
 */
export function containerMatch(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

function redisTypeBadgeTone(
  type: string,
): 'accent' | 'info' | 'success' | 'warning' | 'neutral' {
  switch ((type ?? '').trim().toLowerCase()) {
    case 'string':
      return 'accent';
    case 'hash':
    case 'zset':
      return 'info';
    case 'list':
      return 'success';
    case 'set':
      return 'warning';
    default:
      return 'neutral';
  }
}

function formatRowEstimate(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

interface DBSidebarProps {
  // 连接与容器识别状态
  connections: DBConnView[];
  discovered: DiscoveredDBContainer[];
  unsavedDiscovered: DiscoveredDBContainer[];
  loadingSidebar: boolean;
  connectingContainerId: string | null;
  activeConn: DBConnView | null;
  activeConnId: string | null;
  activeEngine: DBEngineType | null;
  onRefreshSidebar: () => void;
  onCreateConn: () => void;
  onSelectConn: (connId: string) => void;
  onEditConn: (conn: DBConnView) => void;
  onDeleteConn: (conn: DBConnView) => void;
  onConnectDiscovered: (
    containerId: string,
    containerName?: string,
    dbType?: DBEngineType,
  ) => void;

  // MySQL 库表导航状态
  databases: DBDatabaseSummary[];
  loadingDatabases: boolean;
  databasesError: string;
  showSystemDbs: boolean;
  activeDatabase: string;
  tables: DBTableSummary[];
  loadingTables: boolean;
  tablesError: string;
  tableSearch: string;
  selectedTable: string | null;
  activeWorkspaceTab: string;
  onSelectDatabase: (dbName: string) => void;
  onToggleSystemDbs: () => void;
  onTableSearchChange: (value: string) => void;
  onSelectTable: (tableName: string) => void;

  // Redis 逻辑库与键值扫描状态
  redisSummary: RedisServerSummary | null;
  activeRedisDb: number;
  redisKeys: RedisKeyMeta[];
  redisHasMore: boolean;
  loadingRedisKeys: boolean;
  loadingMoreRedisKeys: boolean;
  redisKeysError: string;
  redisPatternInput: string;
  appliedRedisPattern: string;
  redisTypeFilter: string;
  selectedRedisKey: string | null;
  effectiveRedisTab: 'key' | 'console' | 'summary';
  onSelectRedisDb: (nextDb: number) => void;
  onRedisTypeFilterChange: (value: string) => void;
  onRedisPatternInputChange: (value: string) => void;
  onSubmitRedisPattern: () => void;
  onSelectRedisKey: (key: string) => void;
  onLoadMoreRedisKeys: () => void;
}

/**
 * 数据库工作台左侧可折叠导航栏：上方展示已保存连接与可一键接入容器，下方按引擎切换 MySQL 库表或 Redis 键值浏览器。
 */
export default function DBSidebar({
  connections,
  discovered,
  unsavedDiscovered,
  loadingSidebar,
  connectingContainerId,
  activeConn,
  activeConnId,
  activeEngine,
  onRefreshSidebar,
  onCreateConn,
  onSelectConn,
  onEditConn,
  onDeleteConn,
  onConnectDiscovered,
  databases,
  loadingDatabases,
  databasesError,
  showSystemDbs,
  activeDatabase,
  tables,
  loadingTables,
  tablesError,
  tableSearch,
  selectedTable,
  activeWorkspaceTab,
  onSelectDatabase,
  onToggleSystemDbs,
  onTableSearchChange,
  onSelectTable,
  redisSummary,
  activeRedisDb,
  redisKeys,
  redisHasMore,
  loadingRedisKeys,
  loadingMoreRedisKeys,
  redisKeysError,
  redisPatternInput,
  appliedRedisPattern,
  redisTypeFilter,
  selectedRedisKey,
  effectiveRedisTab,
  onSelectRedisDb,
  onRedisTypeFilterChange,
  onRedisPatternInputChange,
  onSubmitRedisPattern,
  onSelectRedisKey,
  onLoadMoreRedisKeys,
}: DBSidebarProps) {
  const { enabled: fxEnabled } = useFxLevel();

  const activeConnIndex = useMemo(
    () => connections.findIndex((c) => c.id === activeConnId),
    [connections, activeConnId],
  );

  const discoveredStateByConnId = useMemo(() => {
    const map = new Map<string, DiscoveredDBContainer>();
    for (const d of discovered) {
      const match = d.alreadySavedConnId
        ? connections.find((c) => c.id === d.alreadySavedConnId)
        : connections.find((c) => containerMatch(c.containerId, d.containerId));
      if (match) {
        map.set(match.id, d);
      }
    }
    return map;
  }, [connections, discovered]);

  const redisDbOptions = useMemo<SelectOption[]>(() => {
    const byDb = new Map<number, number>();
    for (let i = 0; i < 16; i++) {
      byDb.set(i, 0);
    }
    if (redisSummary?.databases) {
      for (const slot of redisSummary.databases) {
        if (Number.isInteger(slot.db) && slot.db >= 0) {
          byDb.set(slot.db, Math.max(0, slot.keys || 0));
        }
      }
    }
    if (!byDb.has(activeRedisDb)) {
      byDb.set(activeRedisDb, 0);
    }
    return Array.from(byDb.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([dbIdx, keys]) => ({
        value: String(dbIdx),
        label: keys > 0 ? `db${dbIdx} (${keys.toLocaleString()})` : `db${dbIdx}`,
      }));
  }, [redisSummary, activeRedisDb]);

  const dbSelectOptions = useMemo<SelectOption[]>(
    () =>
      databases
        .filter((d) => showSystemDbs || !d.system || d.name === activeDatabase)
        .map((d) => ({
          value: d.name,
          label: d.system ? `${d.name} (系统)` : d.name,
        })),
    [databases, showSystemDbs, activeDatabase],
  );

  const filteredTables = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter(
      (t) =>
        t.name.toLowerCase().includes(q) || (t.comment && t.comment.toLowerCase().includes(q)),
    );
  }, [tables, tableSearch]);

  return (
    <aside
      aria-label="数据库连接与库表导航"
      className="flex w-[244px] shrink-0 flex-col border-r border-line bg-surface-2 xl:w-[264px]"
    >
      {/* 44px 侧栏顶栏（与右侧连接顶栏严格等高对齐） */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-line bg-surface px-3">
        <span className="min-w-0 truncate text-xs font-semibold text-fg-2">
          数据库连接{' '}
          <span className="font-mono-code font-semibold text-fg-3">({connections.length})</span>
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onRefreshSidebar}
            disabled={loadingSidebar}
            title="刷新连接与容器识别"
            aria-label="刷新连接与容器识别"
            className="inline-flex h-7 w-7 items-center justify-center rounded-sm text-fg-3 transition hover:bg-accent-soft hover:text-accent-fg disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingSidebar ? 'animate-spin text-accent-fg' : ''}`}
            />
          </button>
          <button
            type="button"
            onClick={onCreateConn}
            title="新建数据库连接"
            aria-label="新建数据库连接"
            className="dv-btn-primary h-7 w-7 px-0"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* 上半区：统一连接列表（仅未接入的容器才出现在发现子组，绝不重复渲染） */}
        <div
          className={`shrink-0 overflow-y-auto ${
            connections.length === 0 && unsavedDiscovered.length === 0
              ? 'flex-1'
              : 'max-h-[42%] border-b border-line'
          }`}
        >
          {loadingSidebar && connections.length === 0 && unsavedDiscovered.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-fg-3">
              <LatticeLoader />
              <span>加载连接…</span>
            </div>
          ) : connections.length === 0 && unsavedDiscovered.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs text-fg-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-surface text-fg-3">
                <Database className="h-4 w-4" />
              </div>
              <p className="text-pretty leading-relaxed">
                暂无连接
                <br />
                点击左侧栏「+」新建
              </p>
            </div>
          ) : (
            <>
              {connections.length > 0 && (
                <AnimatedList
                  activeIndex={activeConnIndex}
                  indicatorClassName="rounded-md bg-surface shadow-xs ring-1 ring-inset ring-accent-border"
                  className="space-y-1 p-1.5"
                >
                  {connections.map((c, idx) => {
                    const selected = c.id === activeConnId;
                    const connEngine = normalizeDBEngineType(c.type);
                    const linkedContainer = discoveredStateByConnId.get(c.id);
                    const containerRunning = linkedContainer?.state.toLowerCase() === 'running';
                    return (
                      <AnimatedListItem key={c.id} index={idx}>
                        <div
                          className={`group relative flex items-center rounded-md transition-colors ${
                            selected
                              ? fxEnabled
                                ? ''
                                : 'bg-surface shadow-xs ring-1 ring-inset ring-accent-border'
                              : 'hover:bg-surface/75'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => onSelectConn(c.id)}
                            className="min-w-0 flex-1 rounded-md px-2.5 py-2 text-left"
                          >
                            <div className="flex items-center gap-1.5">
                              {linkedContainer ? (
                                <span
                                  title={containerRunning ? '容器运行中' : '容器未运行'}
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    containerRunning ? 'bg-success' : 'bg-line-strong'
                                  }`}
                                />
                              ) : c.readOnly ? (
                                <Lock
                                  className="h-3 w-3 shrink-0 text-success-fg"
                                  aria-label="只读保护中"
                                />
                              ) : (
                                <LockOpen
                                  className="h-3 w-3 shrink-0 text-warning-fg"
                                  aria-label="读写模式"
                                />
                              )}
                              <span
                                className={`truncate text-xs font-semibold ${
                                  selected ? 'text-accent-fg' : 'text-fg'
                                }`}
                              >
                                {c.name}
                              </span>
                              <Badge
                                tone={connEngine === 'redis' ? 'danger' : 'accent'}
                                size="xs"
                                mono
                              >
                                {connEngine === 'redis' ? 'Redis' : 'MySQL'}
                              </Badge>
                            </div>
                            <div className="font-mono-code mt-0.5 truncate pl-3 text-xs text-fg-3">
                              {formatConnEndpoint(c)}
                            </div>
                          </button>

                          {/* 悬停浮层操作键：常驻零占位，避免挤压连接名称与地址 */}
                          <div
                            className={`pointer-events-none absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-sm border border-line/80 px-0.5 py-0.5 opacity-0 shadow-xs transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 ${
                              selected ? 'bg-surface' : 'bg-surface-2'
                            }`}
                          >
                            <button
                              type="button"
                              title="编辑连接"
                              aria-label={`编辑连接 ${c.name}`}
                              onClick={() => onEditConn(c)}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 hover:bg-accent-soft hover:text-accent-fg"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              title="删除连接"
                              aria-label={`删除连接 ${c.name}`}
                              onClick={() => onDeleteConn(c)}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 hover:bg-danger-soft hover:text-danger-fg"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </AnimatedListItem>
                    );
                  })}
                </AnimatedList>
              )}

              {unsavedDiscovered.length > 0 && (
                <div className="border-t border-line bg-bg/60 px-2.5 py-2">
                  <div className="mb-1 flex items-center justify-between px-0.5 text-caption font-semibold tracking-wide text-fg-3">
                    <span className="inline-flex items-center gap-1">
                      <Container className="h-3 w-3 text-accent-fg" />
                      可一键接入 ({unsavedDiscovered.length})
                    </span>
                  </div>
                  <div className="space-y-1">
                    {unsavedDiscovered.map((d) => {
                      const busy = connectingContainerId === d.containerId;
                      const running = d.state.toLowerCase() === 'running';
                      const discEngine = normalizeDBEngineType(d.dbType);
                      return (
                        <div
                          key={d.containerId}
                          className="flex items-center justify-between gap-1.5 rounded-md border border-line bg-surface px-2 py-1.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  running ? 'bg-success' : 'bg-line-strong'
                                }`}
                              />
                              <span
                                title={`${d.containerName} (${d.image})`}
                                className="truncate font-semibold text-fg"
                              >
                                {d.containerName}
                              </span>
                              <Badge
                                tone={discEngine === 'redis' ? 'danger' : 'accent'}
                                size="xs"
                                mono
                              >
                                {discEngine === 'redis' ? 'Redis' : 'MySQL'}
                              </Badge>
                            </div>
                            <div className="font-mono-code mt-0.5 truncate pl-3 text-xs text-fg-3">
                              {shortImage(d.image).trim()} · :{d.suggestedPort}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              onConnectDiscovered(d.containerId, d.containerName, d.dbType)
                            }
                            title={
                              d.hasDetectedPassword
                                ? '自动提取容器凭据并加密直连'
                                : '一键创建并连接此容器数据库'
                            }
                            className="dv-btn-tint-xs h-6 px-2"
                          >
                            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : '接入'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* 下半区：MySQL 库表导航 或 Redis 键值浏览器 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-2.5 py-2.5">
          {!activeConn ? (
            connections.length === 0 && unsavedDiscovered.length === 0 ? null : (
              <div className="flex flex-1 items-center justify-center px-3 text-center text-xs text-fg-3">
                选择连接以浏览库表 / 键值
              </div>
            )
          ) : activeEngine === 'redis' ? (
            <>
              <div className="mb-1.5 flex items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <Select
                    size="xs"
                    fullWidth
                    mono
                    ariaLabel="选择 Redis 逻辑库"
                    value={String(activeRedisDb)}
                    options={redisDbOptions}
                    onChange={(nextVal) => onSelectRedisDb(Number(nextVal))}
                  />
                </div>
                <Select
                  size="xs"
                  align="right"
                  ariaLabel="按类型筛选 Redis 键"
                  value={redisTypeFilter}
                  options={REDIS_TYPE_FILTER_OPTIONS}
                  onChange={onRedisTypeFilterChange}
                />
              </div>

              <div
                className="mb-1.5"
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.nativeEvent.isComposing &&
                    (e.target as HTMLElement | null)?.tagName === 'INPUT'
                  ) {
                    e.preventDefault();
                    onSubmitRedisPattern();
                  }
                }}
              >
                <SearchInput
                  compact
                  value={redisPatternInput}
                  onChange={onRedisPatternInputChange}
                  placeholder="SCAN 过滤（如 user:*）…"
                  ariaLabel="SCAN 过滤 Redis 键"
                  inputClassName="bg-surface"
                />
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
                {loadingRedisKeys && redisKeys.length === 0 ? (
                  <div className="flex h-24 items-center justify-center gap-2 text-xs text-fg-3">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent-fg" />
                    <span>扫描键列表…</span>
                  </div>
                ) : redisKeysError && redisKeys.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-1.5 px-2 py-8 text-center text-xs text-fg-3">
                    <span>连接未就绪</span>
                    <span className="text-xs text-fg-3/90">请在右侧重试或核对连接地址</span>
                  </div>
                ) : redisKeys.length === 0 ? (
                  <div className="py-8 text-center text-xs text-fg-3">
                    {appliedRedisPattern || redisTypeFilter
                      ? '无匹配的键'
                      : `db${activeRedisDb} 下暂无键`}
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {redisKeys.map((k) => {
                      const active = selectedRedisKey === k.key && effectiveRedisTab === 'key';
                      const badge = redisTypeBadgeMeta(k.type);
                      const ttlText = formatRedisTTL(k.ttlSec);
                      return (
                        <button
                          key={k.key}
                          type="button"
                          title={`${k.key} (${k.type || 'key'} · TTL: ${ttlText})`}
                          onClick={() => onSelectRedisKey(k.key)}
                          className={`flex h-7 w-full items-center justify-between gap-2 rounded-sm px-2 text-left text-xs transition ${
                            active
                              ? 'bg-accent-soft font-semibold text-accent-fg ring-1 ring-inset ring-accent-border'
                              : 'text-fg-2 hover:bg-surface hover:text-fg'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <Badge
                              tone={redisTypeBadgeTone(k.type)}
                              size="xs"
                              mono
                            >
                              {badge.label}
                            </Badge>
                            <span className="font-mono-code truncate text-xs">{k.key}</span>
                          </span>
                          <span className="shrink-0 text-xs tabular-nums text-fg-3">{ttlText}</span>
                        </button>
                      );
                    })}

                    {redisHasMore && (
                      <div className="pt-1.5">
                        <button
                          type="button"
                          disabled={loadingMoreRedisKeys || loadingRedisKeys}
                          onClick={onLoadMoreRedisKeys}
                          className="dv-btn-secondary h-7 w-full justify-center text-xs"
                        >
                          {loadingMoreRedisKeys && (
                            <Loader2 className="h-3 w-3 animate-spin text-accent-fg" />
                          )}
                          <span>{loadingMoreRedisKeys ? '加载中…' : '加载更多'}</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : loadingDatabases && databases.length === 0 ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-xs text-fg-3">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent-fg" />
              <span>正在连接数据库…</span>
            </div>
          ) : databasesError && databases.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-3 text-center text-xs text-fg-3">
              <span>连接未就绪</span>
              <span className="text-xs text-fg-3/90">请在右侧重试或核对连接地址</span>
            </div>
          ) : (
            <>
              <div className="mb-1.5 flex items-center justify-between gap-1.5">
                <div className="min-w-0 flex-1">
                  {dbSelectOptions.length > 0 ? (
                    <Select
                      size="xs"
                      fullWidth
                      mono
                      ariaLabel="选择当前数据库"
                      value={activeDatabase}
                      options={dbSelectOptions}
                      onChange={onSelectDatabase}
                    />
                  ) : (
                    <div className="flex h-7 items-center rounded-md border border-line bg-surface px-2.5 text-xs text-fg-3">
                      无可用数据库
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  aria-pressed={showSystemDbs}
                  onClick={onToggleSystemDbs}
                  title={
                    showSystemDbs
                      ? '隐藏系统库（mysql / information_schema 等）'
                      : '显示系统库'
                  }
                  className={`inline-flex h-7 shrink-0 items-center rounded-sm border px-2 text-xs font-medium transition ${
                    showSystemDbs
                      ? 'dv-soft-accent-hover border-accent-border bg-accent-soft text-accent-fg'
                      : 'border-transparent text-fg-3 hover:border-line hover:bg-surface hover:text-fg-2'
                  }`}
                >
                  系统库
                </button>
              </div>

              {activeDatabase && (
                <div className="mb-1.5">
                  <SearchInput
                    compact
                    value={tableSearch}
                    onChange={onTableSearchChange}
                    placeholder={`过滤表 / 视图 (${tables.length})…`}
                    ariaLabel="过滤数据表或视图"
                    inputClassName="bg-surface"
                  />
                </div>
              )}

              <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
                {loadingTables && tables.length === 0 ? (
                  <div className="flex h-24 items-center justify-center gap-2 text-xs text-fg-3">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent-fg" />
                    <span>加载表清单…</span>
                  </div>
                ) : tablesError ? (
                  <div className="px-1 py-3 text-xs text-danger-fg">{tablesError}</div>
                ) : !activeDatabase ? (
                  <div className="py-8 text-center text-xs text-fg-3">请选择数据库</div>
                ) : filteredTables.length === 0 ? (
                  <div className="py-8 text-center text-xs text-fg-3">
                    {tables.length === 0 ? '当前库下暂无数据表' : '无匹配的数据表'}
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {filteredTables.map((t) => {
                      const active = selectedTable === t.name && activeWorkspaceTab === 'table';
                      const isView = t.type === 'VIEW';
                      return (
                        <button
                          key={t.name}
                          type="button"
                          title={`${t.name}${t.comment ? ` — ${t.comment}` : ''} (${isView ? 'VIEW' : t.engine || 'TABLE'})`}
                          onClick={() => onSelectTable(t.name)}
                          className={`flex h-7 w-full items-center justify-between gap-2 rounded-sm px-2 text-left text-xs transition ${
                            active
                              ? 'bg-accent-soft font-semibold text-accent-fg ring-1 ring-inset ring-accent-border'
                              : 'text-fg-2 hover:bg-surface hover:text-fg'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {isView ? (
                              <Eye className="h-3.5 w-3.5 shrink-0 text-info-fg" />
                            ) : (
                              <Table2
                                className={`h-3.5 w-3.5 shrink-0 ${
                                  active ? 'text-accent-fg' : 'text-fg-3'
                                }`}
                              />
                            )}
                            <span className="font-mono-code truncate text-xs">{t.name}</span>
                          </span>
                          <span className="font-mono-code tabular-nums shrink-0 text-xs text-fg-3">
                            {isView ? 'VIEW' : formatRowEstimate(t.rowsEstimate)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
