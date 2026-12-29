import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Columns3,
  Container,
  Database,
  Eye,
  KeyRound,
  Loader2,
  Lock,
  LockOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  SquareTerminal,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import { isAbortError } from '../aiStream';
import { api } from '../api';
import { useSlidingTabIndicator } from '../hooks/useSlidingTabIndicator';
import { formatRedisTTL, normalizeDBEngineType, redisTypeBadgeMeta } from '../redisHelpers';
import type {
  ConfirmFn,
  DBConnView,
  DBDatabaseSummary,
  DBEngineType,
  DBTableSummary,
  DiscoveredDBContainer,
  NotifyFn,
  RedisKeyMeta,
  RedisServerSummary,
} from '../types';
import { errorMessage, shortImage } from '../utils';
import Badge from './Badge';
import DisconnectedState from './DisconnectedState';
import EmptyState from './EmptyState';
import { AnimatedList, AnimatedListItem } from './fx/AnimatedList';
import SpecularButton from './fx/SpecularButton';
import { useFxLevel } from './fx/useFxLevel';
import SearchInput from './SearchInput';
import Select, { type SelectOption } from './Select';
import DBConnModal from './db/DBConnModal';
import DBSqlConsoleTab from './db/DBSqlConsoleTab';
import DBStructureTab from './db/DBStructureTab';
import DBTableDataTab from './db/DBTableDataTab';
import RedisConsoleTab from './db/RedisConsoleTab';
import RedisKeyCreateModal from './db/RedisKeyCreateModal';
import RedisKeyDetailTab from './db/RedisKeyDetailTab';
import RedisSummaryTab from './db/RedisSummaryTab';
import LatticeLoader from './fx/LatticeLoader';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  refreshTick: number;
  initialContainerId?: string;
  intentTick?: number;
  onAddServer: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
  onOpenAISettings?: () => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

interface SqlTabItem {
  id: string;
  title: string;
  defaultTitle: string;
}

const REDIS_TYPE_FILTER_OPTIONS: SelectOption[] = [
  { value: '', label: '全部' },
  { value: 'string', label: 'STR' },
  { value: 'hash', label: 'HASH' },
  { value: 'list', label: 'LIST' },
  { value: 'set', label: 'SET' },
  { value: 'zset', label: 'ZSET' },
];

function parseRedisDbIndex(raw?: string): number {
  const parsed = Number.parseInt(raw || '0', 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function formatConnEndpoint(conn: Pick<DBConnView, 'type' | 'user' | 'host' | 'port'>): string {
  const engine = normalizeDBEngineType(conn.type);
  if (engine === 'redis') {
    return conn.user ? `${conn.user}@${conn.host}:${conn.port}` : `${conn.host}:${conn.port}`;
  }
  return `${conn.user}@${conn.host}:${conn.port}`;
}

function redisTypeBadgeTone(type: string): 'accent' | 'info' | 'success' | 'warning' | 'neutral' {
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

function containerMatch(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

export default function DatabaseView({
  serverId,
  isLocal,
  connecting = false,
  retrying = false,
  connected,
  connError,
  refreshTick,
  initialContainerId,
  intentTick = 0,
  onAddServer,
  onRetry,
  onResetHostKey,
  onOpenAISettings,
  onNotify,
  onConfirm,
}: Props) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [connections, setConnections] = useState<DBConnView[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredDBContainer[]>([]);
  const [loadingSidebar, setLoadingSidebar] = useState(false);
  const [sidebarLoadedFor, setSidebarLoadedFor] = useState<string | null>(null);
  const [connectingContainerId, setConnectingContainerId] = useState<string | null>(null);

  const [activeConnId, setActiveConnId] = useState<string | null>(null);
  const [togglingReadOnly, setTogglingReadOnly] = useState(false);

  const [databases, setDatabases] = useState<DBDatabaseSummary[]>([]);
  const [loadingDatabases, setLoadingDatabases] = useState(false);
  const [databasesError, setDatabasesError] = useState('');
  const [showSystemDbs, setShowSystemDbs] = useState(false);
  const [activeDatabase, setActiveDatabase] = useState('');

  const [tables, setTables] = useState<DBTableSummary[]>([]);
  const [loadingTables, setLoadingTables] = useState(false);
  const [tablesError, setTablesError] = useState('');
  const [tableSearch, setTableSearch] = useState('');
  const [selectedTable, setSelectedTable] = useState<string | null>(null);

  const [tableSubView, setTableSubView] = useState<'data' | 'structure'>('data');
  const [sqlTabs, setSqlTabs] = useState<SqlTabItem[]>([]);
  const [activeWorkspaceTab, setActiveWorkspaceTab] = useState<string>('table');
  const [schemaRefreshTick, setSchemaRefreshTick] = useState(0);
  const [connReloadTick, setConnReloadTick] = useState(0);

  // Redis 工作台专属状态
  const [redisSummary, setRedisSummary] = useState<RedisServerSummary | null>(null);
  const [loadingRedisSummary, setLoadingRedisSummary] = useState(false);
  const [redisSummaryError, setRedisSummaryError] = useState('');
  const [activeRedisDb, setActiveRedisDb] = useState(0);
  const [redisKeys, setRedisKeys] = useState<RedisKeyMeta[]>([]);
  const [redisCursor, setRedisCursor] = useState(0);
  const [redisHasMore, setRedisHasMore] = useState(false);
  const [loadingRedisKeys, setLoadingRedisKeys] = useState(false);
  const [loadingMoreRedisKeys, setLoadingMoreRedisKeys] = useState(false);
  const [redisKeysError, setRedisKeysError] = useState('');
  const [redisPatternInput, setRedisPatternInput] = useState('');
  const [appliedRedisPattern, setAppliedRedisPattern] = useState('');
  const [redisTypeFilter, setRedisTypeFilter] = useState('');
  const [selectedRedisKey, setSelectedRedisKey] = useState<string | null>(null);
  const [redisWorkspaceTab, setRedisWorkspaceTab] = useState<'key' | 'console' | 'summary'>(
    'summary',
  );
  const [redisConsoleMounted, setRedisConsoleMounted] = useState(false);
  const [redisCreateOpen, setRedisCreateOpen] = useState(false);
  const [redisRefreshTick, setRedisRefreshTick] = useState(0);

  const [connModalOpen, setConnModalOpen] = useState(false);
  const [editingConn, setEditingConn] = useState<DBConnView | null>(null);
  const tableDataDirtyRef = useRef(false);

  const canAccessDB = isLocal || connected;

  const handleTableDirtyChange = useCallback((dirty: boolean) => {
    tableDataDirtyRef.current = dirty;
  }, []);

  const confirmDiscardTableEdits = useCallback(async (): Promise<boolean> => {
    if (!tableDataDirtyRef.current) return true;
    const ok = await onConfirm(
      '放弃未提交修改',
      '当前表存在未提交的新增、修改或删除记录，切换后将丢失，是否继续？',
      { danger: true, confirmLabel: '放弃并切换' },
    );
    if (ok) {
      tableDataDirtyRef.current = false;
    }
    return ok;
  }, [onConfirm]);

  const activeServerRef = useRef(serverId);
  activeServerRef.current = serverId;
  const connectionsRef = useRef<DBConnView[]>(connections);
  connectionsRef.current = connections;
  const activeConnIdRef = useRef<string | null>(activeConnId);
  activeConnIdRef.current = activeConnId;
  const activeDbRef = useRef<string>(activeDatabase);
  activeDbRef.current = activeDatabase;
  const activeRedisDbRef = useRef<number>(activeRedisDb);
  activeRedisDbRef.current = activeRedisDb;

  const sidebarReqRef = useRef(0);
  const dbReqRef = useRef(0);
  const tablesReqRef = useRef(0);
  const redisSummaryReqRef = useRef(0);
  const redisScanReqRef = useRef(0);
  const redisLoadMoreAbortRef = useRef<AbortController | null>(null);
  const sqlSeqRef = useRef(0);
  const handledIntentRef = useRef('');

  useEffect(() => {
    return () => {
      if (redisLoadMoreAbortRef.current) {
        redisLoadMoreAbortRef.current.abort();
        redisLoadMoreAbortRef.current = null;
      }
    };
  }, []);

  // 切换主机时立即隔离并清空上一台主机的所有连接、表、Redis 与弹窗状态。
  useEffect(() => {
    sidebarReqRef.current++;
    dbReqRef.current++;
    tablesReqRef.current++;
    redisSummaryReqRef.current++;
    redisScanReqRef.current++;
    if (redisLoadMoreAbortRef.current) {
      redisLoadMoreAbortRef.current.abort();
      redisLoadMoreAbortRef.current = null;
    }
    sqlSeqRef.current = 0;
    activeConnIdRef.current = null;
    activeDbRef.current = '';
    activeRedisDbRef.current = 0;
    setConnections([]);
    setDiscovered([]);
    setSidebarLoadedFor(null);
    setConnectingContainerId(null);
    setActiveConnId(null);
    setTogglingReadOnly(false);
    setDatabases([]);
    setDatabasesError('');
    setShowSystemDbs(false);
    setActiveDatabase('');
    setTables([]);
    setTablesError('');
    setTableSearch('');
    setSelectedTable(null);
    setTableSubView('data');
    setSqlTabs([]);
    setActiveWorkspaceTab('table');
    setRedisSummary(null);
    setLoadingRedisSummary(false);
    setRedisSummaryError('');
    setActiveRedisDb(0);
    setRedisKeys([]);
    setRedisCursor(0);
    setRedisHasMore(false);
    setLoadingRedisKeys(false);
    setLoadingMoreRedisKeys(false);
    setRedisKeysError('');
    setRedisPatternInput('');
    setAppliedRedisPattern('');
    setRedisTypeFilter('');
    setSelectedRedisKey(null);
    setRedisWorkspaceTab('summary');
    setRedisConsoleMounted(false);
    setRedisCreateOpen(false);
    setConnModalOpen(false);
    setEditingConn(null);
    tableDataDirtyRef.current = false;
  }, [serverId]);

  const activateConnection = useCallback((connId: string | null, connHint?: DBConnView | null) => {
    if (connId === activeConnIdRef.current) return;
    tableDataDirtyRef.current = false;
    dbReqRef.current++;
    tablesReqRef.current++;
    redisSummaryReqRef.current++;
    redisScanReqRef.current++;
    if (redisLoadMoreAbortRef.current) {
      redisLoadMoreAbortRef.current.abort();
      redisLoadMoreAbortRef.current = null;
    }
    sqlSeqRef.current = 0;
    const targetConn =
      connHint ?? (connId ? connectionsRef.current.find((c) => c.id === connId) ?? null : null);
    const nextRedisDb =
      targetConn && normalizeDBEngineType(targetConn.type) === 'redis'
        ? parseRedisDbIndex(targetConn.defaultDatabase)
        : 0;
    activeConnIdRef.current = connId;
    activeDbRef.current = '';
    activeRedisDbRef.current = nextRedisDb;
    setActiveConnId(connId);
    setDatabases([]);
    setDatabasesError('');
    setActiveDatabase('');
    setTables([]);
    setTablesError('');
    setTableSearch('');
    setSelectedTable(null);
    setTableSubView('data');
    setSqlTabs([]);
    setActiveWorkspaceTab('table');
    setRedisSummary(null);
    setLoadingRedisSummary(false);
    setRedisSummaryError('');
    setActiveRedisDb(nextRedisDb);
    setRedisKeys([]);
    setRedisCursor(0);
    setRedisHasMore(false);
    setLoadingRedisKeys(false);
    setLoadingMoreRedisKeys(false);
    setRedisKeysError('');
    setRedisPatternInput('');
    setAppliedRedisPattern('');
    setRedisTypeFilter('');
    setSelectedRedisKey(null);
    setRedisWorkspaceTab('summary');
    setRedisConsoleMounted(false);
    setRedisCreateOpen(false);
  }, []);

  const loadSidebarData = useCallback(
    async (opts?: { silent?: boolean; signal?: AbortSignal }) => {
      if (!canAccessDB) return;
      const targetServer = serverId;
      const reqId = ++sidebarReqRef.current;
      if (!opts?.silent) setLoadingSidebar(true);
      try {
        const [connsRes, discRes] = await Promise.allSettled([
          api.listDBConnections(targetServer, opts?.signal),
          connected ? api.discoverDBContainers(targetServer, opts?.signal) : Promise.resolve([]),
        ]);
        if (
          opts?.signal?.aborted ||
          reqId !== sidebarReqRef.current ||
          activeServerRef.current !== targetServer
        ) {
          return;
        }
        let conns = connsRes.status === 'fulfilled' ? connsRes.value : [];
        const disc = discRes.status === 'fulfilled' ? discRes.value : [];
        if (connsRes.status === 'rejected' && !isAbortError(connsRes.reason) && !opts?.silent) {
          onNotify(false, errorMessage(connsRes.reason, '加载数据库连接列表失败'));
        }
        // 若 discover 侧刚把旧版不可达网桥 IP 自动修正为宿主机 127.0.0.1 映射端口，立即刷新一次连接列表拿到最新地址。
        const endpointHealed = disc.some((d) => {
          if (!d.alreadySavedConnId) return false;
          const saved = conns.find((c) => c.id === d.alreadySavedConnId);
          return Boolean(saved && (saved.host !== d.suggestedHost || saved.port !== d.suggestedPort));
        });
        if (endpointHealed) {
          try {
            const refreshed = await api.listDBConnections(targetServer, opts?.signal);
            if (
              !opts?.signal?.aborted &&
              reqId === sidebarReqRef.current &&
              activeServerRef.current === targetServer
            ) {
              conns = refreshed;
            }
          } catch {
            // 保持已有列表
          }
        }
        setConnections(conns);
        setDiscovered(disc);
        setSidebarLoadedFor(targetServer);
        const curId = activeConnIdRef.current;
        const nextConn =
          (curId ? conns.find((c) => c.id === curId) : undefined) ?? conns[0] ?? null;
        if ((nextConn?.id ?? null) !== curId) {
          activateConnection(nextConn?.id ?? null, nextConn);
        }
      } finally {
        if (!opts?.signal?.aborted && reqId === sidebarReqRef.current) {
          setLoadingSidebar(false);
        }
      }
    },
    [canAccessDB, connected, serverId, onNotify, activateConnection],
  );

  useEffect(() => {
    if (!canAccessDB) return;
    const controller = new AbortController();
    void loadSidebarData({ signal: controller.signal });
    return () => controller.abort();
  }, [canAccessDB, connected, serverId, refreshTick, loadSidebarData]);

  const handleConnectDiscovered = useCallback(
    async (cid: string, containerLabel?: string, dbType?: DBEngineType) => {
      if (!(await confirmDiscardTableEdits())) return;
      const targetServer = serverId;
      setConnectingContainerId(cid);
      try {
        const saved = await api.connectDiscoveredDBContainer(targetServer, cid, {
          readOnly: true,
          dbType,
        });
        if (activeServerRef.current !== targetServer) return;
        setConnections((prev) => {
          const exists = prev.some((c) => c.id === saved.id);
          return exists ? prev.map((c) => (c.id === saved.id ? saved : c)) : [saved, ...prev];
        });
        setDiscovered((prev) =>
          prev.map((d) =>
            containerMatch(d.containerId, cid) ? { ...d, alreadySavedConnId: saved.id } : d,
          ),
        );
        activateConnection(saved.id, saved);
        onNotify(
          true,
          `已直连容器数据库「${containerLabel || saved.name}」（默认开启只读保护）`,
        );
      } catch (err) {
        if (activeServerRef.current === targetServer) {
          onNotify(false, errorMessage(err, '自动直连容器数据库失败，请手动配置用户名或密码'));
        }
      } finally {
        if (activeServerRef.current === targetServer) {
          setConnectingContainerId((cur) => (cur === cid ? null : cur));
        }
      }
    },
    [serverId, onNotify, activateConnection, confirmDiscardTableEdits],
  );

  // 响应从容器概览「打开数据库」跳入的 initialContainerId，自动匹配或一键免密创建连接。
  useEffect(() => {
    if (!connected || !initialContainerId || sidebarLoadedFor !== serverId) return;
    const intentKey = `${serverId}::${intentTick}::${initialContainerId}`;
    if (handledIntentRef.current === intentKey) return;
    handledIntentRef.current = intentKey;

    const existing = connections.find((c) => containerMatch(c.containerId, initialContainerId));
    if (existing) {
      activateConnection(existing.id, existing);
      return;
    }
    const discItem = discovered.find((d) => containerMatch(d.containerId, initialContainerId));
    if (discItem?.alreadySavedConnId) {
      const linked = connections.find((c) => c.id === discItem.alreadySavedConnId);
      if (linked) {
        activateConnection(linked.id, linked);
        return;
      }
    }
    void handleConnectDiscovered(initialContainerId, discItem?.containerName, discItem?.dbType);
  }, [
    connected,
    initialContainerId,
    intentTick,
    sidebarLoadedFor,
    serverId,
    connections,
    discovered,
    activateConnection,
    handleConnectDiscovered,
  ]);

  const activeConn = useMemo(
    () => connections.find((c) => c.id === activeConnId) ?? null,
    [connections, activeConnId],
  );
  const activeEngine: DBEngineType | null = activeConn
    ? normalizeDBEngineType(activeConn.type)
    : null;

  const selectConnection = (connId: string) => {
    if (connId === activeConnIdRef.current) return;
    void (async () => {
      if (!(await confirmDiscardTableEdits())) return;
      const target = connectionsRef.current.find((c) => c.id === connId) ?? null;
      activateConnection(connId, target);
    })();
  };

  // 加载当前连接下的数据库列表。
  const loadDatabases = useCallback(
    async (conn: DBConnView, opts?: { silent?: boolean; signal?: AbortSignal }) => {
      const targetServer = serverId;
      const targetConnId = conn.id;
      const reqId = ++dbReqRef.current;
      if (!opts?.silent) {
        setLoadingDatabases(true);
        setDatabasesError('');
      }
      try {
        const list = await api.listDatabases(targetServer, targetConnId, opts?.signal);
        if (
          opts?.signal?.aborted ||
          reqId !== dbReqRef.current ||
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== targetConnId
        ) {
          return;
        }
        setDatabases(list);
        setDatabasesError('');
        setActiveDatabase((cur) => {
          if (cur && list.some((d) => d.name === cur)) return cur;
          if (conn.defaultDatabase && list.some((d) => d.name === conn.defaultDatabase)) {
            return conn.defaultDatabase;
          }
          const firstUserDb = list.find((d) => !d.system);
          return firstUserDb?.name ?? list[0]?.name ?? '';
        });
      } catch (err) {
        if (
          opts?.signal?.aborted ||
          isAbortError(err) ||
          reqId !== dbReqRef.current ||
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== targetConnId
        ) {
          return;
        }
        setDatabases([]);
        setDatabasesError(errorMessage(err, '连接数据库实例失败'));
      } finally {
        if (!opts?.signal?.aborted && reqId === dbReqRef.current) {
          setLoadingDatabases(false);
        }
      }
    },
    [serverId],
  );

  useEffect(() => {
    if (!canAccessDB || !activeConn || activeEngine !== 'mysql') return;
    const controller = new AbortController();
    void loadDatabases(activeConn, { signal: controller.signal });
    return () => controller.abort();
  }, [canAccessDB, serverId, activeConn?.id, activeEngine, connReloadTick, refreshTick, loadDatabases]);

  // 加载当前选中数据库的表与视图清单。
  const loadTables = useCallback(
    async (connId: string, dbName: string, opts?: { silent?: boolean; signal?: AbortSignal }) => {
      if (!dbName) {
        setTables([]);
        setTablesError('');
        return;
      }
      const targetServer = serverId;
      const reqId = ++tablesReqRef.current;
      if (!opts?.silent) {
        setLoadingTables(true);
        setTablesError('');
      }
      try {
        const list = await api.listDBTables(targetServer, connId, dbName, opts?.signal);
        if (
          opts?.signal?.aborted ||
          reqId !== tablesReqRef.current ||
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== connId ||
          activeDbRef.current !== dbName
        ) {
          return;
        }
        setTables(list);
        setTablesError('');
        setSelectedTable((cur) => {
          if (cur && list.some((t) => t.name === cur)) return cur;
          return list[0]?.name ?? null;
        });
      } catch (err) {
        if (
          opts?.signal?.aborted ||
          isAbortError(err) ||
          reqId !== tablesReqRef.current ||
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== connId ||
          activeDbRef.current !== dbName
        ) {
          return;
        }
        setTables([]);
        setTablesError(errorMessage(err, '加载数据表列表失败'));
      } finally {
        if (!opts?.signal?.aborted && reqId === tablesReqRef.current) {
          setLoadingTables(false);
        }
      }
    },
    [serverId],
  );

  useEffect(() => {
    if (!canAccessDB || !activeConnId || activeEngine !== 'mysql' || !activeDatabase) {
      setTables([]);
      return;
    }
    const controller = new AbortController();
    void loadTables(activeConnId, activeDatabase, { signal: controller.signal });
    return () => controller.abort();
  }, [canAccessDB, serverId, activeConnId, activeEngine, activeDatabase, refreshTick, loadTables]);

  // Redis：SCAN 过滤关键词 300ms 防抖
  useEffect(() => {
    const trimmed = redisPatternInput.trim();
    if (trimmed === appliedRedisPattern) return;
    const timer = window.setTimeout(() => {
      setAppliedRedisPattern(trimmed);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [redisPatternInput, appliedRedisPattern]);

  // Redis：加载服务端运行摘要与 DB0–15 分布
  const loadRedisSummary = useCallback(
    async (connId: string, opts?: { silent?: boolean; signal?: AbortSignal }) => {
      const targetServer = serverId;
      const reqId = ++redisSummaryReqRef.current;
      if (!opts?.silent) {
        setLoadingRedisSummary(true);
        setRedisSummaryError('');
      }
      try {
        const summary = await api.getRedisSummary(targetServer, connId, opts?.signal);
        if (
          opts?.signal?.aborted ||
          reqId !== redisSummaryReqRef.current ||
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== connId
        ) {
          return;
        }
        setRedisSummary(summary);
        setRedisSummaryError('');
      } catch (err) {
        if (
          opts?.signal?.aborted ||
          isAbortError(err) ||
          reqId !== redisSummaryReqRef.current ||
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== connId
        ) {
          return;
        }
        setRedisSummaryError(errorMessage(err, '连接 Redis 实例失败'));
      } finally {
        if (!opts?.signal?.aborted && reqId === redisSummaryReqRef.current) {
          setLoadingRedisSummary(false);
        }
      }
    },
    [serverId],
  );

  useEffect(() => {
    if (!canAccessDB || !activeConn || activeEngine !== 'redis') return;
    const controller = new AbortController();
    void loadRedisSummary(activeConn.id, { signal: controller.signal });
    return () => controller.abort();
  }, [
    canAccessDB,
    serverId,
    activeConn?.id,
    activeEngine,
    connReloadTick,
    refreshTick,
    redisRefreshTick,
    loadRedisSummary,
  ]);

  // Redis：增量 SCAN 当前逻辑库键清单
  const loadRedisKeys = useCallback(
    async (
      connId: string,
      db: number,
      pattern: string,
      typeFilter: string,
      opts?: { silent?: boolean; signal?: AbortSignal },
    ) => {
      const targetServer = serverId;
      if (redisLoadMoreAbortRef.current) {
        redisLoadMoreAbortRef.current.abort();
        redisLoadMoreAbortRef.current = null;
      }
      setLoadingMoreRedisKeys(false);
      const reqId = ++redisScanReqRef.current;
      if (!opts?.silent) {
        setLoadingRedisKeys(true);
        setRedisKeysError('');
      }
      try {
        const res = await api.scanRedisKeys(
          targetServer,
          connId,
          {
            db,
            pattern: pattern || '*',
            cursor: 0,
            count: 100,
            typeFilter: typeFilter || undefined,
          },
          opts?.signal,
        );
        if (
          opts?.signal?.aborted ||
          reqId !== redisScanReqRef.current ||
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== connId ||
          activeRedisDbRef.current !== db
        ) {
          return;
        }
        setRedisKeys(res.keys);
        setRedisCursor(res.nextCursor);
        setRedisHasMore(res.hasMore);
        setRedisKeysError('');
      } catch (err) {
        if (
          opts?.signal?.aborted ||
          isAbortError(err) ||
          reqId !== redisScanReqRef.current ||
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== connId ||
          activeRedisDbRef.current !== db
        ) {
          return;
        }
        setRedisKeys([]);
        setRedisCursor(0);
        setRedisHasMore(false);
        setRedisKeysError(errorMessage(err, '扫描 Redis 键列表失败'));
      } finally {
        if (!opts?.signal?.aborted && reqId === redisScanReqRef.current) {
          setLoadingRedisKeys(false);
        }
      }
    },
    [serverId],
  );

  useEffect(() => {
    if (!canAccessDB || !activeConn || activeEngine !== 'redis') return;
    const controller = new AbortController();
    void loadRedisKeys(
      activeConn.id,
      activeRedisDb,
      appliedRedisPattern,
      redisTypeFilter,
      { signal: controller.signal },
    );
    return () => controller.abort();
  }, [
    canAccessDB,
    serverId,
    activeConn?.id,
    activeEngine,
    activeRedisDb,
    appliedRedisPattern,
    redisTypeFilter,
    connReloadTick,
    refreshTick,
    redisRefreshTick,
    loadRedisKeys,
  ]);

  const handleSelectRedisDb = useCallback((nextDb: number) => {
    if (nextDb === activeRedisDbRef.current) return;
    if (redisLoadMoreAbortRef.current) {
      redisLoadMoreAbortRef.current.abort();
      redisLoadMoreAbortRef.current = null;
    }
    redisScanReqRef.current++;
    activeRedisDbRef.current = nextDb;
    setActiveRedisDb(nextDb);
    setRedisKeys([]);
    setRedisCursor(0);
    setRedisHasMore(false);
    setRedisKeysError('');
    setLoadingMoreRedisKeys(false);
    setSelectedRedisKey(null);
    setRedisWorkspaceTab((cur) => (cur === 'key' ? 'summary' : cur));
  }, []);

  const handleLoadMoreRedisKeys = useCallback(async () => {
    if (
      !activeConn ||
      activeEngine !== 'redis' ||
      !redisHasMore ||
      loadingRedisKeys ||
      loadingMoreRedisKeys
    ) {
      return;
    }
    const targetServer = serverId;
    const targetConnId = activeConn.id;
    const targetDb = activeRedisDb;
    const scanSeq = redisScanReqRef.current;

    if (redisLoadMoreAbortRef.current) {
      redisLoadMoreAbortRef.current.abort();
    }
    const ctrl = new AbortController();
    redisLoadMoreAbortRef.current = ctrl;
    setLoadingMoreRedisKeys(true);
    try {
      const res = await api.scanRedisKeys(
        targetServer,
        targetConnId,
        {
          db: targetDb,
          pattern: appliedRedisPattern || '*',
          cursor: redisCursor,
          count: 100,
          typeFilter: redisTypeFilter || undefined,
        },
        ctrl.signal,
      );
      if (
        ctrl.signal.aborted ||
        scanSeq !== redisScanReqRef.current ||
        activeServerRef.current !== targetServer ||
        activeConnIdRef.current !== targetConnId ||
        activeRedisDbRef.current !== targetDb
      ) {
        return;
      }
      setRedisKeys((prev) => {
        const seen = new Set(prev.map((k) => k.key));
        const merged = [...prev];
        for (const item of res.keys) {
          if (!seen.has(item.key)) {
            seen.add(item.key);
            merged.push(item);
          }
        }
        return merged;
      });
      setRedisCursor(res.nextCursor);
      setRedisHasMore(res.hasMore);
    } catch (err) {
      if (
        ctrl.signal.aborted ||
        isAbortError(err) ||
        scanSeq !== redisScanReqRef.current ||
        activeServerRef.current !== targetServer ||
        activeConnIdRef.current !== targetConnId ||
        activeRedisDbRef.current !== targetDb
      ) {
        return;
      }
      onNotify(false, errorMessage(err, '加载更多 Redis 键失败'));
    } finally {
      if (
        redisLoadMoreAbortRef.current === ctrl &&
        scanSeq === redisScanReqRef.current &&
        activeServerRef.current === targetServer
      ) {
        redisLoadMoreAbortRef.current = null;
        setLoadingMoreRedisKeys(false);
      }
    }
  }, [
    activeConn,
    activeEngine,
    redisHasMore,
    loadingRedisKeys,
    loadingMoreRedisKeys,
    serverId,
    activeRedisDb,
    appliedRedisPattern,
    redisCursor,
    redisTypeFilter,
    onNotify,
  ]);

  const handleRedisDataMutated = useCallback(() => {
    if (!activeConn || activeEngine !== 'redis') return;
    void loadRedisSummary(activeConn.id, { silent: true });
    void loadRedisKeys(
      activeConn.id,
      activeRedisDbRef.current,
      appliedRedisPattern,
      redisTypeFilter,
      { silent: true },
    );
  }, [
    activeConn,
    activeEngine,
    appliedRedisPattern,
    redisTypeFilter,
    loadRedisSummary,
    loadRedisKeys,
  ]);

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

  const visibleDatabases = useMemo(
    () =>
      databases.filter(
        (d) => showSystemDbs || !d.system || d.name === activeDatabase,
      ),
    [databases, showSystemDbs, activeDatabase],
  );

  const dbSelectOptions = useMemo(
    () =>
      visibleDatabases.map((d) => ({
        value: d.name,
        label: d.system ? `${d.name} (系统)` : d.name,
      })),
    [visibleDatabases],
  );

  const filteredTables = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter(
      (t) => t.name.toLowerCase().includes(q) || (t.comment && t.comment.toLowerCase().includes(q)),
    );
  }, [tables, tableSearch]);

  const selectedTableSummary = useMemo(
    () => tables.find((t) => t.name === selectedTable) ?? null,
    [tables, selectedTable],
  );

  const handleToggleReadOnly = async () => {
    if (!activeConn || togglingReadOnly) return;
    const targetServer = serverId;
    const targetConnId = activeConn.id;
    const nextReadOnly = !activeConn.readOnly;
    setTogglingReadOnly(true);
    try {
      const updated = await api.setDBConnectionReadOnly(targetServer, targetConnId, nextReadOnly);
      if (activeServerRef.current !== targetServer) return;
      setConnections((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      onNotify(
        true,
        updated.readOnly
          ? `已开启「${updated.name}」只读保护锁`
          : `已解除「${updated.name}」只读锁，现允许编辑与写入`,
      );
    } catch (err) {
      if (activeServerRef.current === targetServer) {
        onNotify(false, errorMessage(err, '切换只读状态失败'));
      }
    } finally {
      if (activeServerRef.current === targetServer) {
        setTogglingReadOnly(false);
      }
    }
  };

  const handleDeleteConn = async (conn: DBConnView) => {
    const targetServer = serverId;
    const ok = await onConfirm(
      '删除数据库连接',
      `确定删除连接配置「${conn.name}」(${formatConnEndpoint(conn)}) 吗？此操作不会影响远端数据库数据。`,
      { confirmLabel: '删除配置', danger: true },
    );
    if (!ok || activeServerRef.current !== targetServer) return;
    try {
      await api.deleteDBConnection(targetServer, conn.id);
      if (activeServerRef.current !== targetServer) return;
      const remaining = connectionsRef.current.filter((c) => c.id !== conn.id);
      setConnections(remaining);
      if (activeConnIdRef.current === conn.id) {
        activateConnection(remaining[0]?.id ?? null, remaining[0] ?? null);
      }
      setDiscovered((prev) =>
        prev.map((d) =>
          d.alreadySavedConnId === conn.id ? { ...d, alreadySavedConnId: undefined } : d,
        ),
      );
      onNotify(true, `已删除连接「${conn.name}」`);
    } catch (err) {
      if (activeServerRef.current === targetServer) {
        onNotify(false, errorMessage(err, '删除连接失败'));
      }
    }
  };

  const handleConnSaved = (saved: DBConnView) => {
    if (saved.serverId && saved.serverId !== activeServerRef.current) return;
    const wasActive = saved.id === activeConnIdRef.current;
    const prevConn = connectionsRef.current.find((c) => c.id === saved.id);
    setConnections((prev) => {
      const exists = prev.some((c) => c.id === saved.id);
      return exists ? prev.map((c) => (c.id === saved.id ? saved : c)) : [saved, ...prev];
    });
    if (wasActive) {
      if (
        normalizeDBEngineType(saved.type) === 'redis' &&
        prevConn &&
        saved.defaultDatabase !== prevConn.defaultDatabase
      ) {
        handleSelectRedisDb(parseRedisDbIndex(saved.defaultDatabase));
      }
      setConnReloadTick((t) => t + 1);
    } else {
      activateConnection(saved.id, saved);
    }
    setConnModalOpen(false);
    setEditingConn(null);
  };

  const handleOpenNewSqlTab = () => {
    const nextNum = ++sqlSeqRef.current;
    const defaultTitle = `SQL 查询 #${nextNum}`;
    const tab: SqlTabItem = {
      id: `sql-${nextNum}`,
      title: defaultTitle,
      defaultTitle,
    };
    setSqlTabs((prev) => [...prev, tab]);
    setActiveWorkspaceTab(tab.id);
  };

  const handleRenameSqlTab = useCallback((tabId: string, nextTitle: string | null) => {
    const trimmed = nextTitle?.trim() ?? '';
    setSqlTabs((prev) =>
      prev.map((item) => {
        if (item.id !== tabId) return item;
        const resolved = trimmed || item.defaultTitle;
        return item.title === resolved ? item : { ...item, title: resolved };
      }),
    );
  }, []);

  const handleCloseSqlTab = (tabId: string) => {
    setSqlTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      if (activeWorkspaceTab === tabId) {
        const fallback = next[Math.max(0, idx - 1)]?.id ?? 'table';
        setActiveWorkspaceTab(fallback);
      }
      return next;
    });
  };

  const handleSchemaMaybeChanged = useCallback(() => {
    setSchemaRefreshTick((t) => t + 1);
    if (activeConn && activeEngine === 'mysql') {
      void loadDatabases(activeConn, { silent: true });
      if (activeDatabase) {
        void loadTables(activeConn.id, activeDatabase, { silent: true });
      }
    }
  }, [activeConn, activeEngine, activeDatabase, loadDatabases, loadTables]);

  const { enabled: fxEnabled } = useFxLevel();
  const effectiveRedisTab: 'key' | 'console' | 'summary' =
    redisWorkspaceTab === 'key' && !selectedRedisKey ? 'summary' : redisWorkspaceTab;
  const activeSqlTabKey =
    activeWorkspaceTab === 'table' ? `table:${tableSubView}` : activeWorkspaceTab;
  const sqlTabIdsKey = sqlTabs.map((t) => `${t.id}:${t.title}`).join(',');

  const redisTabs = useSlidingTabIndicator<'key' | 'console' | 'summary'>(effectiveRedisTab, [
    isLocal,
    connected,
    activeConnId,
    activeEngine,
    selectedRedisKey,
    sidebarOpen,
  ]);

  const sqlWorkspaceTabs = useSlidingTabIndicator<string>(activeSqlTabKey, [
    isLocal,
    connected,
    activeConnId,
    activeEngine,
    selectedTable,
    activeDatabase,
    sqlTabIdsKey,
    sidebarOpen,
  ]);

  const activeConnIndex = useMemo(
    () => connections.findIndex((c) => c.id === activeConnId),
    [connections, activeConnId],
  );

  if (!isLocal && !connected) {
    return (
      <DisconnectedState
        isLocal={isLocal}
        connecting={connecting}
        retrying={retrying}
        connError={connError}
        onAddServer={onAddServer}
        onRetry={onRetry}
        onResetHostKey={onResetHostKey}
      />
    );
  }

  // 已保存过的容器不再重复出现在“发现容器”分组中，避免同一数据库上下重复占屏。
  const unsavedDiscovered = discovered.filter((d) => {
    const linked = d.alreadySavedConnId
      ? connections.some((c) => c.id === d.alreadySavedConnId)
      : connections.some((c) => containerMatch(c.containerId, d.containerId));
    return !linked;
  });

  const discoveredStateByConnId = new Map<string, DiscoveredDBContainer>();
  for (const d of discovered) {
    const match = d.alreadySavedConnId
      ? connections.find((c) => c.id === d.alreadySavedConnId)
      : connections.find((c) => containerMatch(c.containerId, d.containerId));
    if (match) {
      discoveredStateByConnId.set(match.id, d);
    }
  }

  const redisBannerError = redisSummaryError || redisKeysError;

  return (
    <div className="flex h-full overflow-hidden bg-surface">
      {/* 左侧可折叠导航栏（与容器/工作流页保持一致的 44px 顶栏 + 扁平列表风格） */}
      {sidebarOpen && (
        <aside
          aria-label="数据库连接与库表导航"
          className="flex w-[244px] shrink-0 flex-col border-r border-line bg-surface-2 xl:w-[264px]"
        >
          {/* 44px 侧栏顶栏（与右侧连接顶栏严格等高对齐） */}
          <div className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-line bg-surface px-3">
            <span className="min-w-0 truncate text-xs font-semibold text-fg-2">
              数据库连接{' '}
              <span className="font-mono-code font-semibold text-fg-3">
                ({connections.length})
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => void loadSidebarData()}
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
                onClick={() => {
                  setEditingConn(null);
                  setConnModalOpen(true);
                }}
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
            <div className={`shrink-0 overflow-y-auto ${connections.length === 0 && unsavedDiscovered.length === 0 ? 'flex-1' : 'max-h-[42%] border-b border-line'}`}>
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
                        const containerRunning =
                          linkedContainer?.state.toLowerCase() === 'running';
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
                                onClick={() => selectConnection(c.id)}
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
                                    mono
                                    className="h-[18px] px-1.5"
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
                                  onClick={() => {
                                    setEditingConn(c);
                                    setConnModalOpen(true);
                                  }}
                                  className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 hover:bg-accent-soft hover:text-accent-fg"
                                >
                                  <Pencil className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  title="删除连接"
                                  aria-label={`删除连接 ${c.name}`}
                                  onClick={() => void handleDeleteConn(c)}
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
                                    mono
                                    className="h-[18px] px-1.5"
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
                                  void handleConnectDiscovered(
                                    d.containerId,
                                    d.containerName,
                                    d.dbType,
                                  )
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
                        onChange={(nextVal) => handleSelectRedisDb(Number(nextVal))}
                      />
                    </div>
                    <Select
                      size="xs"
                      align="right"
                      ariaLabel="按类型筛选 Redis 键"
                      value={redisTypeFilter}
                      options={REDIS_TYPE_FILTER_OPTIONS}
                      onChange={setRedisTypeFilter}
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
                        const trimmed = redisPatternInput.trim();
                        if (trimmed !== appliedRedisPattern) {
                          setAppliedRedisPattern(trimmed);
                        } else {
                          setRedisRefreshTick((t) => t + 1);
                        }
                      }
                    }}
                  >
                    <SearchInput
                      compact
                      value={redisPatternInput}
                      onChange={setRedisPatternInput}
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
                        <span className="text-xs text-fg-3/90">
                          请在右侧重试或核对连接地址
                        </span>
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
                          const active =
                            selectedRedisKey === k.key && effectiveRedisTab === 'key';
                          const badge = redisTypeBadgeMeta(k.type);
                          const ttlText = formatRedisTTL(k.ttlSec);
                          return (
                            <button
                              key={k.key}
                              type="button"
                              title={`${k.key} (${k.type || 'key'} · TTL: ${ttlText})`}
                              onClick={() => {
                                setSelectedRedisKey(k.key);
                                setRedisWorkspaceTab('key');
                              }}
                              className={`flex h-7 w-full items-center justify-between gap-2 rounded-sm px-2 text-left text-xs transition ${
                                active
                                  ? 'bg-accent-soft font-semibold text-accent-fg ring-1 ring-inset ring-accent-border'
                                  : 'text-fg-2 hover:bg-surface hover:text-fg'
                              }`}
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <Badge
                                  tone={redisTypeBadgeTone(k.type)}
                                  mono
                                  className="h-[18px] px-1.5"
                                >
                                  {badge.label}
                                </Badge>
                                <span className="font-mono-code truncate text-xs">{k.key}</span>
                              </span>
                              <span className="shrink-0 text-xs tabular-nums text-fg-3">
                                {ttlText}
                              </span>
                            </button>
                          );
                        })}

                        {redisHasMore && (
                          <div className="pt-1.5">
                            <button
                              type="button"
                              disabled={loadingMoreRedisKeys || loadingRedisKeys}
                              onClick={() => void handleLoadMoreRedisKeys()}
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
                          onChange={(nextDb) => {
                            if (nextDb === activeDatabase) return;
                            void (async () => {
                              if (!(await confirmDiscardTableEdits())) return;
                              tableDataDirtyRef.current = false;
                              tablesReqRef.current++;
                              activeDbRef.current = nextDb;
                              setActiveDatabase(nextDb);
                              setTables([]);
                              setTablesError('');
                              setTableSearch('');
                              setSelectedTable(null);
                            })();
                          }}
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
                      onClick={() => setShowSystemDbs((v) => !v)}
                      title={showSystemDbs ? '隐藏系统库（mysql / information_schema 等）' : '显示系统库'}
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
                        onChange={setTableSearch}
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
                          const active =
                            selectedTable === t.name && activeWorkspaceTab === 'table';
                          const isView = t.type === 'VIEW';
                          return (
                            <button
                              key={t.name}
                              type="button"
                              title={`${t.name}${t.comment ? ` — ${t.comment}` : ''} (${isView ? 'VIEW' : t.engine || 'TABLE'})`}
                              onClick={() => {
                                if (selectedTable === t.name) {
                                  setActiveWorkspaceTab('table');
                                  return;
                                }
                                void (async () => {
                                  if (!(await confirmDiscardTableEdits())) return;
                                  tableDataDirtyRef.current = false;
                                  setSelectedTable(t.name);
                                  setActiveWorkspaceTab('table');
                                })();
                              }}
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
      )}

      {/* 右侧主工作台 */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-surface">
        {!activeConn ? (
          <div className="flex h-full flex-col items-center justify-center bg-bg p-6">
            {!sidebarOpen && (
              <div className="mb-4">
                <button
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  className="dv-btn-secondary h-7 px-2.5 text-xs"
                >
                  <PanelLeftOpen className="h-3.5 w-3.5" />
                  展开连接侧栏
                </button>
              </div>
            )}
            <EmptyState
              variant="stage"
              icon={<Database className="h-5 w-5" />}
              title="MySQL / Redis 工作台"
              description={
                isLocal
                  ? '直连本机或本地隧道中的 MySQL / Redis，凭据加密存储并默认只读保护。'
                  : '复用当前 SSH 隧道访问内网 MySQL / Redis，无需对外开放公网端口。'
              }
              tags={['SSH 隧道直连', '默认只读保护', 'AES-256 加密']}
              extra={
                unsavedDiscovered.length > 0 ? (
                  <div className="rounded-lg border border-line bg-surface-2/80 p-3 text-left">
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-fg-2">
                      <Container className="h-3.5 w-3.5 text-accent-fg" />
                      检测到 {unsavedDiscovered.length} 个数据库容器，可一键接入
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {unsavedDiscovered.slice(0, 4).map((d) => {
                        const discEngine = normalizeDBEngineType(d.dbType);
                        return (
                          <button
                            key={d.containerId}
                            type="button"
                            disabled={connectingContainerId === d.containerId}
                            onClick={() =>
                              void handleConnectDiscovered(d.containerId, d.containerName, d.dbType)
                            }
                            className="dv-btn-secondary h-7 px-2.5 text-xs"
                          >
                            {connectingContainerId === d.containerId ? (
                              <Loader2 className="h-3 w-3 animate-spin text-accent-fg" />
                            ) : (
                              <Database className="h-3 w-3 text-accent-fg" />
                            )}
                            <span>{d.containerName}</span>
                            <Badge
                              tone={discEngine === 'redis' ? 'danger' : 'accent'}
                              mono
                              className="h-[18px] px-1.5"
                            >
                              {discEngine === 'redis' ? 'Redis' : 'MySQL'}
                            </Badge>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : undefined
              }
              action={
                <SpecularButton
                  type="button"
                  onClick={() => {
                    setEditingConn(null);
                    setConnModalOpen(true);
                  }}
                  className="h-8 px-4 text-xs"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>新建连接</span>
                </SpecularButton>
              }
            />
          </div>
        ) : (
          <>
            {/* 44px 顶部连接栏（与左侧顶栏严格等高，全 28px 控件，零 Emoji、零重复徽标） */}
            <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3">
              <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                <button
                  type="button"
                  onClick={() => setSidebarOpen((v) => !v)}
                  title={sidebarOpen ? '收起数据库侧栏' : '展开数据库侧栏'}
                  aria-label={sidebarOpen ? '收起数据库侧栏' : '展开数据库侧栏'}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-fg-3 transition hover:bg-accent-soft hover:text-accent-fg"
                >
                  {sidebarOpen ? (
                    <PanelLeftClose className="h-4 w-4" />
                  ) : (
                    <PanelLeftOpen className="h-4 w-4" />
                  )}
                </button>

                <span
                  title={activeConn.name}
                  className="max-w-[180px] shrink-0 truncate text-sm font-semibold text-fg"
                >
                  {activeConn.name}
                </span>
                <span
                  title={formatConnEndpoint(activeConn)}
                  className="font-mono-code hidden min-w-0 flex-1 truncate text-xs text-fg-3 sm:inline"
                >
                  {formatConnEndpoint(activeConn)}
                </span>
                {activeEngine === 'redis' && (
                  <Badge tone="danger" mono>
                    Redis
                  </Badge>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  role="switch"
                  aria-checked={activeConn.readOnly}
                  disabled={togglingReadOnly}
                  onClick={() => void handleToggleReadOnly()}
                  title={
                    activeConn.readOnly
                      ? '只读保护已开启（拦截一切写操作），点击切换为读写模式'
                      : '当前为读写模式，点击可立即开启只读保护'
                  }
                  className={`inline-flex h-7 items-center gap-1.5 rounded-sm border px-2.5 text-xs font-semibold transition ${
                    activeConn.readOnly
                      ? 'dv-soft-success-hover border-success-border bg-success-soft text-success-fg'
                      : 'dv-soft-warning-hover border-warning-border bg-warning-soft text-warning-fg'
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  {togglingReadOnly ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : activeConn.readOnly ? (
                    <Lock className="h-3 w-3 shrink-0" />
                  ) : (
                    <LockOpen className="h-3 w-3 shrink-0" />
                  )}
                  <span>{activeConn.readOnly ? '只读保护' : '读写模式'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setEditingConn(activeConn);
                    setConnModalOpen(true);
                  }}
                  title="修改连接配置"
                  aria-label="修改连接配置"
                  className="dv-btn-secondary h-7 px-2.5 text-xs"
                >
                  <Pencil className="h-3.5 w-3.5 text-accent-fg" />
                  <span>编辑</span>
                </button>

                {activeEngine === 'redis' ? (
                  <>
                    <button
                      type="button"
                      disabled={activeConn.readOnly}
                      onClick={() => setRedisCreateOpen(true)}
                      title={
                        activeConn.readOnly
                          ? '只读保护已开启，请先切换为读写模式后再新建键'
                          : `在 db${activeRedisDb} 中新建 Redis 键`
                      }
                      className="dv-btn-secondary h-7 px-2.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Plus className="h-3.5 w-3.5 text-accent-fg" />
                      <span>Key</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRedisConsoleMounted(true);
                        setRedisWorkspaceTab('console');
                      }}
                      title="打开 Redis 命令控制台"
                      className="dv-btn-secondary h-7 px-2.5 text-xs"
                    >
                      <SquareTerminal className="h-3.5 w-3.5 text-accent-fg" />
                      <span>命令</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={handleOpenNewSqlTab}
                    className="dv-btn-secondary h-7 px-2.5 text-xs"
                  >
                    <Plus className="h-3.5 w-3.5 text-accent-fg" />
                    SQL
                  </button>
                )}
              </div>
            </div>

            {activeEngine === 'redis' ? (
              <>
                {redisBannerError && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-danger-border bg-danger-soft px-3.5 py-2 text-xs">
                    <div className="flex min-w-0 flex-1 items-center gap-2 text-danger-fg">
                      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-danger-fg" />
                      <span className="truncate font-medium" title={redisBannerError}>
                        Redis 连接失败：{redisBannerError}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setRedisRefreshTick((t) => t + 1)}
                        className="dv-btn-secondary h-7 px-2.5 text-xs"
                      >
                        <RefreshCw className="h-3 w-3" />
                        重试
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingConn(activeConn);
                          setConnModalOpen(true);
                        }}
                        className="dv-btn-secondary h-7 px-2.5 text-xs"
                      >
                        修改配置
                      </button>
                    </div>
                  </div>
                )}

                {/* Redis 36px 底线滑动工作区标签栏 */}
                <div
                  ref={redisTabs.containerRef}
                  role="tablist"
                  aria-label="Redis 工作区标签"
                  className="dv-no-scrollbar relative flex h-9 shrink-0 items-stretch gap-4 overflow-x-auto border-b border-line bg-surface-2 px-3.5"
                >
                  {selectedRedisKey && (
                    <>
                      <button
                        ref={redisTabs.setTabRef('key')}
                        type="button"
                        role="tab"
                        aria-selected={effectiveRedisTab === 'key'}
                        title={`键值详情：${selectedRedisKey}`}
                        onClick={() => setRedisWorkspaceTab('key')}
                        className={`relative inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold transition ${
                          effectiveRedisTab === 'key'
                            ? 'text-accent-fg'
                            : 'text-fg-3 hover:text-fg'
                        }`}
                      >
                        <KeyRound className="h-3.5 w-3.5 shrink-0" />
                        <span className="font-mono-code max-w-[200px] truncate">
                          {selectedRedisKey}
                        </span>
                      </button>
                      <span className="my-2 w-px shrink-0 bg-line" aria-hidden="true" />
                    </>
                  )}

                  <button
                    ref={redisTabs.setTabRef('console')}
                    type="button"
                    role="tab"
                    aria-selected={effectiveRedisTab === 'console'}
                    onClick={() => {
                      setRedisConsoleMounted(true);
                      setRedisWorkspaceTab('console');
                    }}
                    className={`relative inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold transition ${
                      effectiveRedisTab === 'console'
                        ? 'text-accent-fg'
                        : 'text-fg-3 hover:text-fg'
                    }`}
                  >
                    <SquareTerminal className="h-3.5 w-3.5 shrink-0" />
                    <span>命令控制台</span>
                  </button>

                  <button
                    ref={redisTabs.setTabRef('summary')}
                    type="button"
                    role="tab"
                    aria-selected={effectiveRedisTab === 'summary'}
                    onClick={() => setRedisWorkspaceTab('summary')}
                    className={`relative inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold transition ${
                      effectiveRedisTab === 'summary'
                        ? 'text-accent-fg'
                        : 'text-fg-3 hover:text-fg'
                    }`}
                  >
                    <Server className="h-3.5 w-3.5 shrink-0" />
                    <span>服务信息</span>
                  </button>

                  {redisTabs.indicator.ready && (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-accent ${
                        redisTabs.animate
                          ? 'transition-[transform,width] duration-[240ms] ease-[var(--ease-spring)] motion-reduce:transition-none'
                          : ''
                      }`}
                      style={{
                        width: `${redisTabs.indicator.width}px`,
                        transform: `translate3d(${redisTabs.indicator.left}px, 0, 0)`,
                      }}
                    />
                  )}
                </div>

                {/* Redis 主内容区 */}
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {selectedRedisKey && effectiveRedisTab === 'key' && (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                      <RedisKeyDetailTab
                        serverId={serverId}
                        conn={activeConn}
                        db={activeRedisDb}
                        keyName={selectedRedisKey}
                        refreshKey={refreshTick + redisRefreshTick + connReloadTick}
                        onKeyDeleted={(deletedKey) => {
                          setRedisKeys((prev) => prev.filter((k) => k.key !== deletedKey));
                          setSelectedRedisKey((cur) => (cur === deletedKey ? null : cur));
                          setRedisWorkspaceTab((cur) => (cur === 'key' ? 'summary' : cur));
                        }}
                        onKeyRenamed={(oldKey, newKey) => {
                          setRedisKeys((prev) =>
                            prev.map((k) => (k.key === oldKey ? { ...k, key: newKey } : k)),
                          );
                          setSelectedRedisKey((cur) => (cur === oldKey ? newKey : cur));
                        }}
                        onDataMutated={handleRedisDataMutated}
                        onConfirm={onConfirm}
                        onNotify={onNotify}
                      />
                    </div>
                  )}

                  {(redisConsoleMounted || effectiveRedisTab === 'console') && (
                    <div
                      key={`${serverId}:${activeConn.id}:redis-console`}
                      className={
                        effectiveRedisTab === 'console'
                          ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                          : 'hidden'
                      }
                    >
                      <RedisConsoleTab
                        serverId={serverId}
                        conn={activeConn}
                        db={activeRedisDb}
                        onDataMutated={handleRedisDataMutated}
                        onConfirm={onConfirm}
                        onNotify={onNotify}
                      />
                    </div>
                  )}

                  {effectiveRedisTab === 'summary' && (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                      <RedisSummaryTab
                        summary={redisSummary}
                        loading={loadingRedisSummary}
                        error=""
                        activeDb={activeRedisDb}
                        onSelectDb={(nextDb) => {
                          setSidebarOpen(true);
                          handleSelectRedisDb(nextDb);
                        }}
                        onRefresh={() => setRedisRefreshTick((t) => t + 1)}
                      />
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                {databasesError && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-danger-border bg-danger-soft px-3.5 py-2 text-xs">
                <div className="flex min-w-0 flex-1 items-center gap-2 text-danger-fg">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 text-danger-fg" />
                  <span className="truncate font-medium" title={databasesError}>
                    数据库连接失败：{databasesError}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void loadDatabases(activeConn)}
                    className="dv-btn-secondary h-7 px-2.5 text-xs"
                  >
                    <RefreshCw className="h-3 w-3" />
                    重试
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingConn(activeConn);
                      setConnModalOpen(true);
                    }}
                    className="dv-btn-secondary h-7 px-2.5 text-xs"
                  >
                    修改配置
                  </button>
                </div>
              </div>
            )}

            {/* DevDeck 底线滑动工作区标签栏 */}
            {(selectedTable || sqlTabs.length > 0) && (
              <div
                ref={sqlWorkspaceTabs.containerRef}
                role="tablist"
                aria-label="数据库工作区标签"
                className="dv-no-scrollbar relative flex h-9 shrink-0 items-stretch gap-4 overflow-x-auto border-b border-line bg-surface-2 px-3.5"
              >
                {selectedTable && activeDatabase && (
                  <>
                    <button
                      ref={sqlWorkspaceTabs.setTabRef('table:data')}
                      type="button"
                      role="tab"
                      aria-selected={activeWorkspaceTab === 'table' && tableSubView === 'data'}
                      onClick={() => {
                        setActiveWorkspaceTab('table');
                        setTableSubView('data');
                      }}
                      className={`inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold transition ${
                        activeWorkspaceTab === 'table' && tableSubView === 'data'
                          ? 'text-accent-fg'
                          : 'text-fg-3 hover:text-fg'
                      }`}
                    >
                      <Table2 className="h-3.5 w-3.5 shrink-0" />
                      <span className="font-mono-code max-w-[160px] truncate">{selectedTable}</span>
                    </button>
                    <button
                      ref={sqlWorkspaceTabs.setTabRef('table:structure')}
                      type="button"
                      role="tab"
                      aria-selected={activeWorkspaceTab === 'table' && tableSubView === 'structure'}
                      onClick={() => {
                        setActiveWorkspaceTab('table');
                        setTableSubView('structure');
                      }}
                      className={`inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold transition ${
                        activeWorkspaceTab === 'table' && tableSubView === 'structure'
                          ? 'text-accent-fg'
                          : 'text-fg-3 hover:text-fg'
                      }`}
                    >
                      <Columns3 className="h-3.5 w-3.5 shrink-0" />
                      <span>表结构</span>
                    </button>
                    {sqlTabs.length > 0 && (
                      <span className="my-2 w-px shrink-0 bg-line" aria-hidden="true" />
                    )}
                  </>
                )}

                {sqlTabs.map((tab) => {
                  const active = activeWorkspaceTab === tab.id;
                  return (
                    <div
                      key={tab.id}
                      className={`group inline-flex shrink-0 items-center gap-1 text-xs transition ${
                        active
                          ? 'font-semibold text-accent-fg'
                          : 'font-medium text-fg-3 hover:text-fg'
                      }`}
                    >
                      <button
                        ref={sqlWorkspaceTabs.setTabRef(tab.id)}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        title={tab.title}
                        onClick={() => setActiveWorkspaceTab(tab.id)}
                        className="inline-flex h-full items-center gap-1.5"
                      >
                        <SquareTerminal className="h-3.5 w-3.5 shrink-0" />
                        <span className="max-w-[160px] truncate">{tab.title}</span>
                      </button>
                      <button
                        type="button"
                        title={`关闭 ${tab.title}`}
                        aria-label={`关闭 ${tab.title}`}
                        onClick={() => handleCloseSqlTab(tab.id)}
                        className="inline-flex h-4 w-4 items-center justify-center rounded-sm text-fg-3 transition hover:bg-line/70 hover:text-fg-2"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}

                {sqlWorkspaceTabs.indicator.ready && (
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-accent ${
                      sqlWorkspaceTabs.animate
                        ? 'transition-[transform,width] duration-[240ms] ease-[var(--ease-spring)] motion-reduce:transition-none'
                        : ''
                    }`}
                    style={{
                      width: `${sqlWorkspaceTabs.indicator.width}px`,
                      transform: `translate3d(${sqlWorkspaceTabs.indicator.left}px, 0, 0)`,
                    }}
                  />
                )}
              </div>
            )}

            {/* 主内容面板区域 */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {selectedTable && activeDatabase && (
                <>
                  {/* 保持当前表的数据页挂载，切换至表结构或 SQL 标签时不丢失未提交草稿、WHERE 与分页 */}
                  <div
                    className={
                      activeWorkspaceTab === 'table' && tableSubView === 'data'
                        ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                        : 'hidden'
                    }
                  >
                    <DBTableDataTab
                      serverId={serverId}
                      conn={activeConn}
                      database={activeDatabase}
                      table={selectedTable}
                      tableType={selectedTableSummary?.type}
                      refreshKey={refreshTick + schemaRefreshTick}
                      onDirtyChange={handleTableDirtyChange}
                      onConfirm={onConfirm}
                      onDataMutated={() =>
                        void loadTables(activeConn.id, activeDatabase, { silent: true })
                      }
                      onNotify={onNotify}
                    />
                  </div>
                  {activeWorkspaceTab === 'table' && tableSubView === 'structure' && (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                      <DBStructureTab
                        serverId={serverId}
                        connId={activeConn.id}
                        database={activeDatabase}
                        table={selectedTable}
                        refreshKey={refreshTick + schemaRefreshTick}
                        onNotify={onNotify}
                      />
                    </div>
                  )}
                </>
              )}

              {/* 保持已打开的 SQL 控制台标签页挂载，切换标签不丢失脚本与结果 */}
              {sqlTabs.map((tab) => (
                <div
                  key={`${serverId}:${activeConn.id}:${tab.id}`}
                  className={
                    activeWorkspaceTab === tab.id
                      ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                      : 'hidden'
                  }
                >
                  <DBSqlConsoleTab
                    serverId={serverId}
                    conn={activeConn}
                    activeDatabase={activeDatabase}
                    tables={tables}
                    onTitleChange={(nextTitle) => handleRenameSqlTab(tab.id, nextTitle)}
                    onOpenAISettings={onOpenAISettings}
                    onSchemaMaybeChanged={handleSchemaMaybeChanged}
                    onConfirm={onConfirm}
                    onNotify={onNotify}
                  />
                </div>
              ))}

              {activeWorkspaceTab === 'table' && (!selectedTable || !activeDatabase) && (
                <div className="dv-grid-bg flex h-full items-center justify-center p-6">
                  <div className="dv-card max-w-md px-6 py-6 text-center">
                    <Table2 className="mx-auto mb-2.5 h-6 w-6 text-accent-fg" />
                    <p className="text-sm font-semibold text-fg">
                      {activeDatabase
                        ? `当前库「${activeDatabase}」共 ${tables.length} 张表 / 视图`
                        : '从左侧选择数据库与数据表'}
                    </p>
                    <p className="mt-1 text-xs text-fg-3">
                      在左侧列表点击任一数据表浏览与筛选数据，或直接打开 SQL 查询控制台执行脚本。
                    </p>
                    <div className="mt-4 flex justify-center">
                      <button
                        type="button"
                        onClick={handleOpenNewSqlTab}
                        className="dv-btn-primary"
                      >
                        <SquareTerminal className="h-3.5 w-3.5" />
                        新建 SQL 查询
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
              </>
            )}
          </>
        )}
      </main>

      <DBConnModal
        open={connModalOpen}
        serverId={serverId}
        isLocal={isLocal}
        editingConn={editingConn}
        onClose={() => {
          setConnModalOpen(false);
          setEditingConn(null);
        }}
        onSaved={handleConnSaved}
        onNotify={onNotify}
      />

      {activeConn && activeEngine === 'redis' && (
        <RedisKeyCreateModal
          open={redisCreateOpen}
          serverId={serverId}
          connId={activeConn.id}
          db={activeRedisDb}
          onClose={() => setRedisCreateOpen(false)}
          onCreated={(newKey) => {
            setSelectedRedisKey(newKey);
            setRedisWorkspaceTab('key');
            setRedisRefreshTick((t) => t + 1);
          }}
          onNotify={onNotify}
        />
      )}
    </div>
  );
}
