import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Columns3,
  Container,
  Database,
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
  X,
} from 'lucide-react';
import { isAbortError } from '../aiStream';
import { api } from '../api';
import { useSlidingTabIndicator } from '../hooks/useSlidingTabIndicator';
import { normalizeDBEngineType } from '../redisHelpers';
import type {
  ConfirmFn,
  DBConnView,
  DBDatabaseSummary,
  DBEngineType,
  DBSqlHistoryEntry,
  DBSqlScript,
  DBTableSummary,
  DiscoveredDBContainer,
  NotifyFn,
  RedisKeyMeta,
  RedisServerSummary,
} from '../types';
import {
  MAX_LOADED_REDIS_KEYS,
  MAX_RETAINED_SQL_RESULT_TABS,
  errorMessage,
  mergeRedisScanBatch,
  touchSqlTabLru,
} from '../utils';
import Badge from './Badge';
import DisconnectedState from './DisconnectedState';
import EmptyState from './EmptyState';
import SpecularButton from './fx/SpecularButton';
import DBConnModal from './db/DBConnModal';
import DBSidebar, { containerMatch, formatConnEndpoint } from './db/DBSidebar';
import DBSqlConsoleTab from './db/DBSqlConsoleTab';
import DBStructureTab from './db/DBStructureTab';
import DBTableDataTab from './db/DBTableDataTab';
import RedisConsoleTab from './db/RedisConsoleTab';
import RedisKeyCreateModal from './db/RedisKeyCreateModal';
import RedisKeyDetailTab from './db/RedisKeyDetailTab';
import RedisSummaryTab from './db/RedisSummaryTab';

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

function parseRedisDbIndex(raw?: string): number {
  const parsed = Number.parseInt(raw || '0', 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * 统一数据库工作台（MySQL / Redis）：协调连接管理、左侧库表/键值导航与右侧多标签主工作区。
 */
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
  const [recentSqlTabIds, setRecentSqlTabIds] = useState<string[]>([]);
  const [activeWorkspaceTab, setActiveWorkspaceTab] = useState<string>('table');
  const [schemaRefreshTick, setSchemaRefreshTick] = useState(0);
  const [connReloadTick, setConnReloadTick] = useState(0);

  // 连接级共享 SQL 脚本库、执行历史与表字段补全缓存（单份维护下发给全部 SQL 标签页）
  const [sqlScripts, setSqlScripts] = useState<DBSqlScript[]>([]);
  const [loadingSqlScripts, setLoadingSqlScripts] = useState(false);
  const [sqlHistory, setSqlHistory] = useState<DBSqlHistoryEntry[]>([]);
  const [loadingSqlHistory, setLoadingSqlHistory] = useState(false);
  const [sqlColumnsByTable, setSqlColumnsByTable] = useState<Record<string, string[]>>({});
  const inflightSqlColsRef = useRef<Set<string>>(new Set());
  const sqlConnScopeRef = useRef('');
  const sqlDbScopeRef = useRef('');

  // Redis 工作台专属状态
  const [redisSummary, setRedisSummary] = useState<RedisServerSummary | null>(null);
  const [loadingRedisSummary, setLoadingRedisSummary] = useState(false);
  const [redisSummaryError, setRedisSummaryError] = useState('');
  const [activeRedisDb, setActiveRedisDb] = useState(0);
  const [redisKeys, setRedisKeys] = useState<RedisKeyMeta[]>([]);
  const [redisCursor, setRedisCursor] = useState(0);
  const [redisHasMore, setRedisHasMore] = useState(false);
  const [redisKeysCapped, setRedisKeysCapped] = useState(false);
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
  const sqlDirtyByTabRef = useRef<Record<string, boolean>>({});
  const redisSeenKeysRef = useRef<Set<string>>(new Set());
  const redisKeysRef = useRef<RedisKeyMeta[]>([]);

  const canAccessDB = isLocal || connected;

  const handleTableDirtyChange = useCallback((dirty: boolean) => {
    tableDataDirtyRef.current = dirty;
  }, []);

  const handleSqlTabDirtyChange = useCallback((tabId: string, dirty: boolean) => {
    if (dirty) {
      sqlDirtyByTabRef.current[tabId] = true;
    } else {
      delete sqlDirtyByTabRef.current[tabId];
    }
  }, []);

  const confirmDiscardTableEdits = useCallback(async (): Promise<boolean> => {
    if (!tableDataDirtyRef.current) return true;
    return onConfirm(
      '放弃未提交修改',
      '当前表存在未提交的新增、修改或删除记录，切换后将丢失，是否继续？',
      { danger: true, confirmLabel: '放弃并切换' },
    );
  }, [onConfirm]);

  const confirmDiscardConnectionEdits = useCallback(async (): Promise<boolean> => {
    if (!(await confirmDiscardTableEdits())) return false;
    if (!Object.values(sqlDirtyByTabRef.current).some(Boolean)) return true;
    return onConfirm(
      '放弃未保存的 SQL 脚本修改',
      '当前连接存在已绑定脚本的未保存修改，切换连接后将丢失，是否继续？',
      { danger: true, confirmLabel: '放弃并切换' },
    );
  }, [confirmDiscardTableEdits, onConfirm]);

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
    setRecentSqlTabIds([]);
    setActiveWorkspaceTab('table');
    setSqlScripts([]);
    setLoadingSqlScripts(false);
    setSqlHistory([]);
    setLoadingSqlHistory(false);
    setSqlColumnsByTable({});
    inflightSqlColsRef.current.clear();
    setRedisSummary(null);
    setLoadingRedisSummary(false);
    setRedisSummaryError('');
    setActiveRedisDb(0);
    redisSeenKeysRef.current.clear();
    redisKeysRef.current = [];
    setRedisKeys([]);
    setRedisCursor(0);
    setRedisHasMore(false);
    setRedisKeysCapped(false);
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
    sqlDirtyByTabRef.current = {};
  }, [serverId]);

  const activateConnection = useCallback((connId: string | null, connHint?: DBConnView | null) => {
    if (connId === activeConnIdRef.current) return;
    tableDataDirtyRef.current = false;
    sqlDirtyByTabRef.current = {};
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
    setRecentSqlTabIds([]);
    setActiveWorkspaceTab('table');
    setSqlScripts([]);
    setLoadingSqlScripts(false);
    setSqlHistory([]);
    setLoadingSqlHistory(false);
    setSqlColumnsByTable({});
    inflightSqlColsRef.current.clear();
    setRedisSummary(null);
    setLoadingRedisSummary(false);
    setRedisSummaryError('');
    setActiveRedisDb(nextRedisDb);
    redisSeenKeysRef.current.clear();
    redisKeysRef.current = [];
    setRedisKeys([]);
    setRedisCursor(0);
    setRedisHasMore(false);
    setRedisKeysCapped(false);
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
        if (connsRes.status === 'rejected') {
          if (!isAbortError(connsRes.reason) && !opts?.silent) {
            onNotify(false, errorMessage(connsRes.reason, '加载数据库连接失败'));
          }
          if (!isAbortError(connsRes.reason) && discRes.status === 'fulfilled') {
            setDiscovered(discRes.value);
          }
          return;
        }
        let conns = connsRes.value;
        const disc = discRes.status === 'fulfilled' ? discRes.value : [];
        // 若 discover 侧刚把旧版不可达网桥 IP 自动修正为宿主机 127.0.0.1 映射端口，立即刷新一次连接列表拿到最新地址。
        const endpointHealed = disc.some((d) => {
          if (!d.alreadySavedConnId) return false;
          const saved = conns.find((c) => c.id === d.alreadySavedConnId);
          return Boolean(
            saved && (saved.host !== d.suggestedHost || saved.port !== d.suggestedPort),
          );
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
        if (
          opts?.signal?.aborted ||
          reqId !== sidebarReqRef.current ||
          activeServerRef.current !== targetServer
        ) {
          return;
        }
        setConnections(conns);
        if (discRes.status === 'fulfilled') {
          setDiscovered(disc);
        }
        setSidebarLoadedFor(targetServer);
        const curId = activeConnIdRef.current;
        const nextConn =
          (curId ? conns.find((c) => c.id === curId) : undefined) ?? conns[0] ?? null;
        if ((nextConn?.id ?? null) !== curId) {
          activateConnection(nextConn?.id ?? null, nextConn);
        }
      } finally {
        if (reqId === sidebarReqRef.current) {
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
      const targetServer = serverId;
      if (!(await confirmDiscardConnectionEdits())) return;
      if (activeServerRef.current !== targetServer) return;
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
    [serverId, onNotify, activateConnection, confirmDiscardConnectionEdits],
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

  const selectConnection = useCallback(
    (connId: string) => {
      if (connId === activeConnIdRef.current) return;
      const targetServer = serverId;
      void (async () => {
        if (!(await confirmDiscardConnectionEdits())) return;
        if (activeServerRef.current !== targetServer || connId === activeConnIdRef.current) {
          return;
        }
        const target = connectionsRef.current.find((c) => c.id === connId) ?? null;
        if (!target) return;
        activateConnection(connId, target);
      })();
    },
    [serverId, confirmDiscardConnectionEdits, activateConnection],
  );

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
        if (reqId === dbReqRef.current) {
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
  }, [
    canAccessDB,
    serverId,
    activeConn?.id,
    activeEngine,
    connReloadTick,
    refreshTick,
    loadDatabases,
  ]);

  // 加载当前选中数据库的表与视图清单。
  const loadTables = useCallback(
    async (connId: string, dbName: string, opts?: { silent?: boolean; signal?: AbortSignal }) => {
      if (!dbName) {
        setTables([]);
        setTablesError('');
        setSelectedTable(null);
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
        if (reqId === tablesReqRef.current) {
          setLoadingTables(false);
        }
      }
    },
    [serverId],
  );

  useEffect(() => {
    if (!canAccessDB || !activeConnId || activeEngine !== 'mysql' || !activeDatabase) {
      setTables([]);
      setTablesError('');
      setSelectedTable(null);
      return;
    }
    const controller = new AbortController();
    void loadTables(activeConnId, activeDatabase, { signal: controller.signal });
    return () => controller.abort();
  }, [canAccessDB, serverId, activeConnId, activeEngine, activeDatabase, refreshTick, loadTables]);

  // 连接级单次加载持久化 SQL 脚本库与执行历史，避免同连接多个 SQL 标签页重复发请求与多份缓存
  const sqlConnScope =
    activeConn && activeEngine === 'mysql' ? `${serverId}\0${activeConn.id}` : '';
  sqlConnScopeRef.current = sqlConnScope;

  useEffect(() => {
    if (!canAccessDB || !activeConn || activeEngine !== 'mysql') {
      setSqlScripts([]);
      setLoadingSqlScripts(false);
      setSqlHistory([]);
      setLoadingSqlHistory(false);
      return;
    }
    const capturedScope = `${serverId}\0${activeConn.id}`;
    const ctrl = new AbortController();
    setLoadingSqlScripts(true);
    setLoadingSqlHistory(true);

    api
      .listDBSqlScripts(serverId, activeConn.id, ctrl.signal)
      .then((list) => {
        if (!ctrl.signal.aborted && sqlConnScopeRef.current === capturedScope) {
          setSqlScripts(list);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!ctrl.signal.aborted && sqlConnScopeRef.current === capturedScope) {
          setLoadingSqlScripts(false);
        }
      });

    api
      .listDBSqlHistory(serverId, activeConn.id, ctrl.signal)
      .then((list) => {
        if (!ctrl.signal.aborted && sqlConnScopeRef.current === capturedScope) {
          setSqlHistory(list);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!ctrl.signal.aborted && sqlConnScopeRef.current === capturedScope) {
          setLoadingSqlHistory(false);
        }
      });

    return () => ctrl.abort();
  }, [canAccessDB, serverId, activeConn?.id, activeEngine, connReloadTick]);

  // 库级共享列补全字典：切换库或执行 DDL 后自动重置并按需单次拉取
  const sqlDbScope =
    activeConn && activeEngine === 'mysql' && activeDatabase
      ? `${serverId}\0${activeConn.id}\0${activeDatabase}\0${schemaRefreshTick}`
      : '';
  sqlDbScopeRef.current = sqlDbScope;

  useEffect(() => {
    inflightSqlColsRef.current.clear();
    setSqlColumnsByTable({});
  }, [sqlDbScope]);

  const ensureSqlTableColumns = useCallback(
    (targetTables: readonly string[]) => {
      if (
        !activeConnId ||
        activeEngine !== 'mysql' ||
        !activeDatabase ||
        targetTables.length === 0
      ) {
        return;
      }
      const capturedScope = sqlDbScopeRef.current;
      const targetConnId = activeConnId;
      const targetDb = activeDatabase;
      for (const tbl of targetTables) {
        if (inflightSqlColsRef.current.has(tbl)) continue;
        inflightSqlColsRef.current.add(tbl);
        api
          .inspectDBTable(serverId, targetConnId, targetDb, tbl)
          .then((detail) => {
            if (sqlDbScopeRef.current !== capturedScope) return;
            const cols = detail.columns.map((c) => c.name);
            setSqlColumnsByTable((prev) => (prev[tbl] ? prev : { ...prev, [tbl]: cols }));
          })
          .catch(() => {
            if (sqlDbScopeRef.current === capturedScope) {
              inflightSqlColsRef.current.delete(tbl);
            }
          });
      }
    },
    [serverId, activeConnId, activeEngine, activeDatabase],
  );

  // 维护 SQL 标签页最近活跃顺序，保留最近活跃的 3 个标签完整结果集
  const sqlTabIdList = useMemo(() => sqlTabs.map((t) => t.id), [sqlTabs]);

  useEffect(() => {
    setRecentSqlTabIds((prev) => {
      const next = touchSqlTabLru(prev, activeWorkspaceTab, sqlTabIdList);
      return next.length === prev.length && next.every((id, idx) => id === prev[idx])
        ? prev
        : next;
    });
  }, [activeWorkspaceTab, sqlTabIdList]);

  const retainedSqlTabSet = useMemo(() => {
    const synced = touchSqlTabLru(recentSqlTabIds, activeWorkspaceTab, sqlTabIdList);
    return new Set(synced.slice(0, MAX_RETAINED_SQL_RESULT_TABS));
  }, [recentSqlTabIds, activeWorkspaceTab, sqlTabIdList]);

  // 无选中表但已有打开的 SQL 标签页时自动聚焦首个 SQL 标签，避免标签栏出现零选中态
  useEffect(() => {
    if ((!selectedTable || !activeDatabase) && activeWorkspaceTab === 'table' && sqlTabs.length > 0) {
      setActiveWorkspaceTab(sqlTabs[0].id);
    }
  }, [selectedTable, activeDatabase, activeWorkspaceTab, sqlTabs]);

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
        if (reqId === redisSummaryReqRef.current) {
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
        redisSeenKeysRef.current.clear();
        const merged = mergeRedisScanBatch(
          [],
          res.keys,
          redisSeenKeysRef.current,
          res.hasMore,
          MAX_LOADED_REDIS_KEYS,
        );
        redisKeysRef.current = merged.keys;
        setRedisKeys(merged.keys);
        setRedisCursor(merged.capped ? 0 : res.nextCursor);
        setRedisHasMore(merged.hasMore);
        setRedisKeysCapped(merged.capped);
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
        redisSeenKeysRef.current.clear();
        redisKeysRef.current = [];
        setRedisKeys([]);
        setRedisCursor(0);
        setRedisHasMore(false);
        setRedisKeysCapped(false);
        setRedisKeysError(errorMessage(err, '扫描 Redis 键列表失败'));
      } finally {
        if (reqId === redisScanReqRef.current) {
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
    redisSeenKeysRef.current.clear();
    redisKeysRef.current = [];
    setRedisKeys([]);
    setRedisCursor(0);
    setRedisHasMore(false);
    setRedisKeysCapped(false);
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
      const merged = mergeRedisScanBatch(
        redisKeysRef.current,
        res.keys,
        redisSeenKeysRef.current,
        res.hasMore,
        MAX_LOADED_REDIS_KEYS,
      );
      redisKeysRef.current = merged.keys;
      setRedisKeys(merged.keys);
      setRedisCursor(merged.capped ? 0 : res.nextCursor);
      setRedisHasMore(merged.hasMore);
      setRedisKeysCapped(merged.capped);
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

  const handleSubmitRedisPattern = useCallback(() => {
    const trimmed = redisPatternInput.trim();
    if (trimmed !== appliedRedisPattern) {
      setAppliedRedisPattern(trimmed);
    } else if (activeConn && activeEngine === 'redis') {
      void loadRedisKeys(activeConn.id, activeRedisDb, trimmed, redisTypeFilter);
    }
  }, [
    redisPatternInput,
    appliedRedisPattern,
    activeConn,
    activeEngine,
    activeRedisDb,
    redisTypeFilter,
    loadRedisKeys,
  ]);

  const handleSelectRedisKey = useCallback((key: string) => {
    setSelectedRedisKey(key);
    setRedisWorkspaceTab('key');
  }, []);

  const handleSelectDatabase = useCallback(
    (nextDb: string) => {
      if (nextDb === activeDbRef.current) return;
      const targetServer = serverId;
      const targetConnId = activeConnIdRef.current;
      void (async () => {
        if (!(await confirmDiscardTableEdits())) return;
        if (
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== targetConnId ||
          nextDb === activeDbRef.current
        ) {
          return;
        }
        tableDataDirtyRef.current = false;
        tablesReqRef.current++;
        activeDbRef.current = nextDb;
        setActiveDatabase(nextDb);
        setTables([]);
        setTablesError('');
        setTableSearch('');
        setSelectedTable(null);
      })();
    },
    [serverId, confirmDiscardTableEdits],
  );

  const handleToggleSystemDbs = useCallback(() => {
    setShowSystemDbs((v) => !v);
  }, []);

  const handleSelectTable = useCallback(
    (tableName: string) => {
      if (selectedTable === tableName) {
        setActiveWorkspaceTab('table');
        return;
      }
      const targetServer = serverId;
      const targetConnId = activeConnIdRef.current;
      const targetDb = activeDbRef.current;
      void (async () => {
        if (!(await confirmDiscardTableEdits())) return;
        if (
          activeServerRef.current !== targetServer ||
          activeConnIdRef.current !== targetConnId ||
          activeDbRef.current !== targetDb
        ) {
          return;
        }
        tableDataDirtyRef.current = false;
        setSelectedTable(tableName);
        setActiveWorkspaceTab('table');
      })();
    },
    [serverId, selectedTable, confirmDiscardTableEdits],
  );

  const handleCreateConn = useCallback(() => {
    setEditingConn(null);
    setConnModalOpen(true);
  }, []);

  const handleEditConn = useCallback((conn: DBConnView) => {
    setEditingConn(conn);
    setConnModalOpen(true);
  }, []);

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
    const targetServer = activeServerRef.current;
    if (saved.serverId && saved.serverId !== targetServer) return;
    const wasActive = saved.id === activeConnIdRef.current;
    const prevConn = connectionsRef.current.find((c) => c.id === saved.id);
    setConnections((prev) => {
      const exists = prev.some((c) => c.id === saved.id);
      return exists ? prev.map((c) => (c.id === saved.id ? saved : c)) : [saved, ...prev];
    });
    setConnModalOpen(false);
    setEditingConn(null);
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
      void (async () => {
        if (!(await confirmDiscardConnectionEdits())) return;
        if (activeServerRef.current !== targetServer) return;
        activateConnection(saved.id, saved);
      })();
    }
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

  const handleCloseSqlTab = async (tabId: string) => {
    if (sqlDirtyByTabRef.current[tabId]) {
      const capturedServer = activeServerRef.current;
      const capturedConn = activeConnIdRef.current;
      const targetTab = sqlTabs.find((t) => t.id === tabId);
      const ok = await onConfirm(
        '关闭 SQL 标签页',
        `标签页「${targetTab?.title ?? 'SQL 查询'}」绑定的脚本有未保存的修改，关闭后将丢失，确认关闭吗？`,
        { danger: true, confirmLabel: '放弃并关闭' },
      );
      if (!ok || activeServerRef.current !== capturedServer || activeConnIdRef.current !== capturedConn) {
        return;
      }
    }
    delete sqlDirtyByTabRef.current[tabId];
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

  // 已保存过的容器不再重复出现在“发现容器”分组中，避免同一数据库上下重复占屏。
  const unsavedDiscovered = useMemo(
    () =>
      discovered.filter((d) => {
        const linked = d.alreadySavedConnId
          ? connections.some((c) => c.id === d.alreadySavedConnId)
          : connections.some((c) => containerMatch(c.containerId, d.containerId));
        return !linked;
      }),
    [discovered, connections],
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

  const redisBannerError = redisSummaryError || redisKeysError;

  return (
    <div className="flex h-full overflow-hidden bg-surface">
      {/* 左侧可折叠导航栏（与容器/工作流页保持一致的 44px 顶栏 + 扁平列表风格） */}
      {sidebarOpen && (
        <DBSidebar
          connections={connections}
          discovered={discovered}
          unsavedDiscovered={unsavedDiscovered}
          loadingSidebar={loadingSidebar}
          connectingContainerId={connectingContainerId}
          activeConn={activeConn}
          activeConnId={activeConnId}
          activeEngine={activeEngine}
          onRefreshSidebar={() => void loadSidebarData()}
          onCreateConn={handleCreateConn}
          onSelectConn={selectConnection}
          onEditConn={handleEditConn}
          onDeleteConn={(conn) => void handleDeleteConn(conn)}
          onConnectDiscovered={(cid, name, dbType) =>
            void handleConnectDiscovered(cid, name, dbType)
          }
          databases={databases}
          loadingDatabases={loadingDatabases}
          databasesError={databasesError}
          showSystemDbs={showSystemDbs}
          activeDatabase={activeDatabase}
          tables={tables}
          loadingTables={loadingTables}
          tablesError={tablesError}
          tableSearch={tableSearch}
          selectedTable={selectedTable}
          activeWorkspaceTab={activeWorkspaceTab}
          onSelectDatabase={handleSelectDatabase}
          onToggleSystemDbs={handleToggleSystemDbs}
          onTableSearchChange={setTableSearch}
          onSelectTable={handleSelectTable}
          redisSummary={redisSummary}
          activeRedisDb={activeRedisDb}
          redisKeys={redisKeys}
          redisHasMore={redisHasMore}
          loadingRedisKeys={loadingRedisKeys}
          loadingMoreRedisKeys={loadingMoreRedisKeys}
          redisKeysError={redisKeysError}
          redisPatternInput={redisPatternInput}
          appliedRedisPattern={appliedRedisPattern}
          redisTypeFilter={redisTypeFilter}
          selectedRedisKey={selectedRedisKey}
          effectiveRedisTab={effectiveRedisTab}
          onSelectRedisDb={handleSelectRedisDb}
          onRedisTypeFilterChange={setRedisTypeFilter}
          onRedisPatternInputChange={setRedisPatternInput}
          onSubmitRedisPattern={handleSubmitRedisPattern}
          onSelectRedisKey={handleSelectRedisKey}
          onLoadMoreRedisKeys={() => void handleLoadMoreRedisKeys()}
        />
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
                              size="xs"
                              mono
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
                  onClick={handleCreateConn}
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
                  onClick={() => handleEditConn(activeConn)}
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
                        onClick={() => handleEditConn(activeConn)}
                        className="dv-btn-secondary h-7 px-2.5 text-xs"
                      >
                        修改配置
                      </button>
                    </div>
                  </div>
                )}

                {/* Redis 36px 底线滑动工作区标签栏 */}
                {redisKeysCapped && (
                  <div
                    role="status"
                    className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-3.5 py-1.5 text-xs text-fg-2"
                  >
                    <span className="truncate">
                      已加载达 {MAX_LOADED_REDIS_KEYS.toLocaleString()} 个键安全上限，请在左侧输入前缀通配符（如{' '}
                      <code className="font-mono-code text-fg">user:*</code>）缩小检索范围
                    </span>
                  </div>
                )}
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
                          redisSeenKeysRef.current.delete(deletedKey);
                          setRedisKeys((prev) => {
                            const next = prev.filter((k) => k.key !== deletedKey);
                            redisKeysRef.current = next;
                            return next;
                          });
                          setSelectedRedisKey((cur) => (cur === deletedKey ? null : cur));
                          setRedisWorkspaceTab((cur) => (cur === 'key' ? 'summary' : cur));
                        }}
                        onKeyRenamed={(oldKey, newKey) => {
                          redisSeenKeysRef.current.delete(oldKey);
                          redisSeenKeysRef.current.add(newKey);
                          setRedisKeys((prev) => {
                            const next = prev.map((k) =>
                              k.key === oldKey ? { ...k, key: newKey } : k,
                            );
                            redisKeysRef.current = next;
                            return next;
                          });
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
                        onClick={() => handleEditConn(activeConn)}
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
                          <span className="font-mono-code max-w-[160px] truncate">
                            {selectedTable}
                          </span>
                        </button>
                        <button
                          ref={sqlWorkspaceTabs.setTabRef('table:structure')}
                          type="button"
                          role="tab"
                          aria-selected={
                            activeWorkspaceTab === 'table' && tableSubView === 'structure'
                          }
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
                            onClick={() => void handleCloseSqlTab(tab.id)}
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
                          visible={activeWorkspaceTab === 'table' && tableSubView === 'data'}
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
                        visible={activeWorkspaceTab === tab.id}
                        keepFullResult={retainedSqlTabSet.has(tab.id)}
                        scripts={sqlScripts}
                        loadingScripts={loadingSqlScripts}
                        onScriptsChange={setSqlScripts}
                        history={sqlHistory}
                        loadingHistory={loadingSqlHistory}
                        onHistoryChange={setSqlHistory}
                        columnsByTable={sqlColumnsByTable}
                        onEnsureTableColumns={ensureSqlTableColumns}
                        onDirtyChange={(dirty) => handleSqlTabDirtyChange(tab.id, dirty)}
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
