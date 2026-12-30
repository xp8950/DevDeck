import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Moon,
  RefreshCw,
  Search,
  Settings,
  Sun,
} from 'lucide-react';
import { api } from './api';
import { createConfirmQueue, type ConfirmQueueController } from './confirmQueue';
import { resolveInitialServerId } from './portForward';
import {
  applyFxLevel,
  persistFxLevelPreference,
  readFxLevelPreference,
  type FxLevel,
} from './fxLevel';
import {
  matchPetByProvider,
  persistPetPrefs,
  readPetPrefs,
  type PetId,
  type PetPrefs,
} from './petConfig';
import {
  applyTheme,
  persistThemePreference,
  readThemePreference,
  resolveTheme,
  getSystemPrefersDark,
  type ResolvedTheme,
  type ThemePreference,
} from './theme';
import {
  LOCAL_SERVER_ID,
  type AutoRefreshSec,
  type ConfirmFn,
  type ContainerSummary,
  type Module,
  type NavIntent,
  type ServerInfo,
  type ServerView,
  type SettingsTab,
  type Tab,
  type TunnelCreateInput,
  type TunnelView,
} from './types';
import { errorMessage, extractHostKeyMismatchAddr, isHostKeyMismatchError } from './utils';
import AppSidebar from './components/AppSidebar';
import ConfirmDialog, { type ConfirmState } from './components/ConfirmDialog';
import ContainersView from './components/ContainersView';
import DevDeckLogo from './components/DevDeckLogo';
import WindowControls from './components/WindowControls';
import {
  installDesktopExternalLinkHandler,
  isDesktopWindow,
  persistCloseToTrayPreference,
  readCloseToTrayPreference,
  startDesktopWindowDrag,
  startDesktopWindowResize,
  subscribeDesktopAlertNavigation,
  subscribeDesktopMaximized,
  syncDesktopCloseToTray,
  toggleMaximizeDesktopWindow,
} from './desktopWindow';
import ErrorBoundary from './components/ErrorBoundary';
import HeaderTransferPopover from './components/HeaderTransferPopover';
import HeaderTunnelsPopover from './components/HeaderTunnelsPopover';
import HostSwitcher from './components/HostSwitcher';
import Modal from './components/Modal';
import Select from './components/Select';
import FpsBadge from './components/fx/FpsBadge';
import { setFxOccluded } from './components/fx/fxOcclusion';
import LatticeLoader from './components/fx/LatticeLoader';
import SwipeToast from './components/fx/SwipeToast';
import WarmTooltip, { WarmTooltipGroup } from './components/fx/WarmTooltip';
import { useFileTransferManager } from './hooks/useFileTransferManager';

// 按需拆分子视图与低频弹窗代码，精简首屏打包体积。
const DashboardView = lazy(() => import('./components/DashboardView'));
const LogsView = lazy(() => import('./components/LogsView'));
const StacksView = lazy(() => import('./components/StacksView'));
const ImagesView = lazy(() => import('./components/ImagesView'));
const VolumesView = lazy(() => import('./components/VolumesView'));
const NetworksView = lazy(() => import('./components/NetworksView'));
const FilesView = lazy(() => import('./components/FilesView'));
const DatabaseView = lazy(() => import('./components/DatabaseView'));
const WorkflowsView = lazy(() => import('./components/WorkflowsView'));
const HostTerminalDrawer = lazy(() => import('./components/HostTerminalDrawer'));
const AboutModal = lazy(() => import('./components/AboutModal'));
const ServerModal = lazy(() => import('./components/ServerModal'));
const CommandPalette = lazy(() => import('./components/CommandPalette'));
const CreateContainerModal = lazy(() => import('./components/CreateContainerModal'));
const DesktopPet = lazy(() => import('./components/DesktopPet'));

const ACTIVE_SERVER_STORAGE_KEY = 'devdeck_active_server_id';
const SIDEBAR_STORAGE_KEY = 'devdeck_sidebar_collapsed';
const FPS_STORAGE_KEY = 'devdeck_show_fps';
const AUTO_REFRESH_STORAGE_KEY = 'devdeck_auto_refresh_sec';

function readSavedServerId(): string | null {
  try {
    const raw = localStorage.getItem(ACTIVE_SERVER_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function readInitialAutoRefresh(): AutoRefreshSec {
  try {
    const raw = Number(localStorage.getItem(AUTO_REFRESH_STORAGE_KEY));
    if (raw === 10 || raw === 30) return raw;
  } catch {
    // 忽略本地存储异常
  }
  return 0;
}

function readInitialShowFps(): boolean {
  try {
    return localStorage.getItem(FPS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function readInitialSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function ViewFallback() {
  return (
    <div className="flex h-full items-center justify-center gap-2.5 bg-bg text-xs text-fg-3">
      <LatticeLoader />
      <span>正在加载视图…</span>
    </div>
  );
}

export default function App() {
  const [servers, setServers] = useState<ServerView[]>([]);
  const [serversLoaded, setServersLoaded] = useState(false);
  const [activeServerId, setActiveServerId] = useState<string>(() => readSavedServerId() ?? LOCAL_SERVER_ID);
  const [module, setModule] = useState<Module>('containers');
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null);
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  const [loadedServerId, setLoadedServerId] = useState<string | null>(null);
  const [loadingContainers, setLoadingContainers] = useState(false);
  const [connError, setConnError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const serversReqRef = useRef(0);

  const [tunnels, setTunnels] = useState<TunnelView[]>([]);
  const [tunnelPopoverOpen, setTunnelPopoverOpen] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('logs');
  const [serverModalOpen, setServerModalOpen] = useState(false);
  const [serverModalMode, setServerModalMode] = useState<'create' | 'manage'>('manage');
  const [aboutOpen, setAboutOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('about');
  const [aiTick, setAiTick] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [termDrawerOpen, setTermDrawerOpen] = useState(false);
  const [termMaximized, setTermMaximized] = useState(false);
  const [termSessionCount, setTermSessionCount] = useState(0);
  const [fileCwd, setFileCwd] = useState('');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readInitialSidebarCollapsed);
  const [showFps, setShowFps] = useState<boolean>(readInitialShowFps);
  const [autoRefreshSec, setAutoRefreshSec] = useState<AutoRefreshSec>(readInitialAutoRefresh);
  const [themePref, setThemePref] = useState<ThemePreference>(readThemePreference);
  const [fxPref, setFxPref] = useState<FxLevel>(readFxLevelPreference);
  const [fxEffective, setFxEffective] = useState<FxLevel>(() => applyFxLevel(readFxLevelPreference()));
  const [petPrefs, setPetPrefs] = useState<PetPrefs>(readPetPrefs);
  const [activeAIPetId, setActiveAIPetId] = useState<PetId>('Gemini');
  const [refreshSpinKey, setRefreshSpinKey] = useState(0);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(readThemePreference(), getSystemPrefersDark()),
  );
  const [navState, setNavState] = useState<{
    intent?: NavIntent;
    tick: number;
    serverId?: string;
  }>({ tick: 0 });
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [toast, setToast] = useState<{ id: number; ok: boolean; text: string } | null>(null);

  const activeServerIdRef = useRef<string>(activeServerId);
  const serversLoadedOnceRef = useRef(false);
  const manualServerSelectedRef = useRef(false);

  const selectServer = useCallback((id: string) => {
    manualServerSelectedRef.current = true;
    setActiveServerId(id);
  }, []);
  const hostReqRef = useRef(0);
  const hostInFlightRef = useRef(false);
  const hostSyncedRef = useRef<{ serverId: string | null; hasData: boolean }>({
    serverId: null,
    hasData: false,
  });
  const resettingHostKeyRef = useRef(false);
  const toastSeqRef = useRef(0);
  const confirmQueueCtrlRef = useRef<ConfirmQueueController | null>(null);
  if (confirmQueueCtrlRef.current === null) {
    confirmQueueCtrlRef.current = createConfirmQueue(setConfirmState);
  }

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarCollapsed ? '1' : '0');
    } catch {
      // 忽略本地存储异常
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    try {
      localStorage.setItem(FPS_STORAGE_KEY, showFps ? '1' : '0');
    } catch {
      // 忽略本地存储异常
    }
  }, [showFps]);

  useEffect(() => {
    try {
      localStorage.setItem(AUTO_REFRESH_STORAGE_KEY, String(autoRefreshSec));
    } catch {
      // 忽略本地存储异常
    }
  }, [autoRefreshSec]);

  const handleChangePetPrefs = useCallback((next: PetPrefs) => {
    setPetPrefs(next);
    persistPetPrefs(next);
  }, []);

  // 同步当前激活的 AI 供应商以自动切换对应 AI 娘桌宠
  useEffect(() => {
    let cancelled = false;
    api
      .getAIWorkspace()
      .then((ws) => {
        if (cancelled) return;
        const active =
          ws.providers.find((p) => p.id === ws.activeProviderId) ??
          ws.providers.find((p) => p.enabled) ??
          ws.providers[0];
        if (active) {
          setActiveAIPetId(matchPetByProvider(active.presetKey, active.name, active.baseUrl));
        }
      })
      .catch(() => {
        // AI 配置读取失败不影响主流程，保持默认角色
      });
    return () => {
      cancelled = true;
    };
  }, [aiTick]);

  useEffect(() => {
    setResolvedTheme(applyTheme(themePref));
    if (themePref !== 'system' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setResolvedTheme(applyTheme('system'));
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [themePref]);

  useEffect(() => {
    setFxEffective(applyFxLevel(fxPref));
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setFxEffective(applyFxLevel(fxPref));
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [fxPref]);

  const handleChangeFxLevel = useCallback((next: FxLevel) => {
    setFxPref(next);
    persistFxLevelPreference(next);
    setFxEffective(applyFxLevel(next));
  }, []);

  const handleChangeTheme = useCallback(
    (next: ThemePreference, origin?: { x: number; y: number }) => {
      setThemePref(next);
      persistThemePreference(next);
      setResolvedTheme(applyTheme(next, { animate: true, origin }));
    },
    [],
  );

  const handleQuickToggleTheme = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      handleChangeTheme(resolvedTheme === 'dark' ? 'light' : 'dark', {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      });
    },
    [resolvedTheme, handleChangeTheme],
  );

  useEffect(() => {
    activeServerIdRef.current = activeServerId;
    if (!serversLoadedOnceRef.current) return;
    try {
      localStorage.setItem(ACTIVE_SERVER_STORAGE_KEY, activeServerId);
    } catch {
      // 忽略本地存储异常
    }
  }, [activeServerId]);

  const notify = useCallback((ok: boolean, text: string) => {
    setToast({ id: ++toastSeqRef.current, ok, text });
  }, []);

  const fileTransfer = useFileTransferManager(notify);
  const cancelForMissingServersRef = useRef(fileTransfer.cancelForMissingServers);
  cancelForMissingServersRef.current = fileTransfer.cancelForMissingServers;

  useEffect(() => {
    if (fileTransfer.conflictDialog) {
      setPaletteOpen(false);
    }
  }, [fileTransfer.conflictDialog]);

  const confirm: ConfirmFn = useCallback(
    (title, message, opts) => confirmQueueCtrlRef.current!.enqueue(title, message, opts),
    [],
  );

  useEffect(() => {
    return () => {
      confirmQueueCtrlRef.current?.dispose();
    };
  }, []);

  const openServers = (mode: 'create' | 'manage') => {
    setServerModalMode(mode);
    setServerModalOpen(true);
  };

  const openSettings = (targetTab: SettingsTab = 'about') => {
    setSettingsTab(targetTab);
    setAboutOpen(true);
  };

  const openCreateContainer = () => {
    setCreateOpen(true);
  };

  const openPalette = () => {
    setPaletteOpen(true);
  };

  const navigateModule = (m: Module, intent?: NavIntent, targetServerId?: string) => {
    const forServer = targetServerId ?? activeServerIdRef.current;
    setNavState((s) => ({
      intent,
      tick: s.tick + 1,
      serverId: intent ? forServer : undefined,
    }));
    setModule(m);
  };

  const openContainer = useCallback((cid: string, targetTab: Tab = 'logs') => {
    setNavState((s) =>
      s.intent ? { intent: undefined, tick: s.tick + 1, serverId: undefined } : s,
    );
    setSelectedId(cid);
    setTab(targetTab);
    setModule('containers');
  }, []);

  const toggleHostTerminal = useCallback(() => {
    setTermDrawerOpen((v) => !v);
  }, []);

  const loadTunnels = useCallback(async () => {
    try {
      const list = await api.listTunnels();
      setTunnels(list);
    } catch {
      // 静默忽略端口转发状态轮询异常
    }
  }, []);

  const handleCreateTunnel = useCallback(
    async (srvId: string, input: TunnelCreateInput): Promise<TunnelView> => {
      const created = await api.createTunnel(srvId, input);
      setTunnels((prev) => {
        const idx = prev.findIndex((t) => t.id === created.id);
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = created;
          return copy;
        }
        return [...prev, created];
      });
      return created;
    },
    [],
  );

  const handleStopTunnel = useCallback(async (tunnelId: string): Promise<void> => {
    await api.stopTunnel(tunnelId);
    setTunnels((prev) => prev.filter((t) => t.id !== tunnelId));
  }, []);

  useEffect(() => {
    void loadTunnels();
  }, [loadTunnels]);

  useEffect(() => {
    if (tunnels.length === 0 && !tunnelPopoverOpen) return;
    const id = window.setInterval(() => {
      if (!document.hidden) {
        void loadTunnels();
      }
    }, 5000);
    return () => window.clearInterval(id);
  }, [tunnels.length, tunnelPopoverOpen, loadTunnels]);

  const loadServers = useCallback(
    async (selectId?: string) => {
      const reqId = ++serversReqRef.current;
      try {
        const list = await api.listServers();
        if (reqId !== serversReqRef.current) return;
        setServers(list);
        cancelForMissingServersRef.current(new Set(list.map((s) => s.id)));
        const firstLoad = !serversLoadedOnceRef.current;
        serversLoadedOnceRef.current = true;
        let resolvedNext = activeServerIdRef.current;
        if (selectId) {
          manualServerSelectedRef.current = true;
          resolvedNext = selectId;
          setActiveServerId(selectId);
        } else if (firstLoad && !manualServerSelectedRef.current) {
          resolvedNext = resolveInitialServerId(readSavedServerId(), list, LOCAL_SERVER_ID);
          setActiveServerId(resolvedNext);
        } else {
          setActiveServerId((cur) => {
            const keep = cur === LOCAL_SERVER_ID || list.some((s) => s.id === cur);
            resolvedNext = keep ? cur : resolveInitialServerId(null, list, LOCAL_SERVER_ID);
            return resolvedNext;
          });
        }
        setServersLoaded(true);
        try {
          localStorage.setItem(ACTIVE_SERVER_STORAGE_KEY, resolvedNext);
        } catch {
          // 忽略本地存储异常
        }
        void loadTunnels();
      } catch (e) {
        if (reqId === serversReqRef.current) {
          serversLoadedOnceRef.current = true;
          setServersLoaded(true);
          notify(false, errorMessage(e, '加载主机列表失败'));
        }
      }
    },
    [notify, loadTunnels],
  );

  const loadHostData = useCallback(async (srvId: string, opts?: { silent?: boolean; skipIfBusy?: boolean }) => {
    const silent = Boolean(opts?.silent);
    if (opts?.skipIfBusy && hostInFlightRef.current) return;
    const reqId = ++hostReqRef.current;
    hostInFlightRef.current = true;
    if (!silent) {
      setLoadingContainers(true);
    }
    try {
      const [info, list] = await Promise.all([api.getInfo(srvId), api.listContainers(srvId, true)]);
      if (reqId !== hostReqRef.current) return;
      hostSyncedRef.current = { serverId: srvId, hasData: true };
      setServerInfo(info);
      setContainers(list);
      setLoadedServerId(srvId);
      setConnError('');
      setSelectedId((cur) => (cur && list.some((c) => c.id === cur) ? cur : list[0]?.id ?? null));
    } catch (e) {
      if (reqId !== hostReqRef.current) return;
      if (!silent) {
        // 同主机已有有效数据时保留旧视图，仅通过顶部提示反馈刷新异常
        const hasStaleSameHost =
          hostSyncedRef.current.serverId === srvId && hostSyncedRef.current.hasData;
        if (hasStaleSameHost) {
          notify(false, `刷新失败，已保留当前数据：${errorMessage(e, '连接异常')}`);
        } else {
          setServerInfo(null);
          setContainers([]);
          setSelectedId(null);
          setLoadedServerId(srvId);
          setConnError(errorMessage(e));
        }
      }
    } finally {
      if (reqId === hostReqRef.current) {
        hostInFlightRef.current = false;
        setLoadingContainers(false);
      }
    }
  }, [notify]);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  useEffect(() => {
    if (!serversLoaded) return;
    hostSyncedRef.current = { serverId: null, hasData: false };
    setNavState((s) =>
      s.intent && !s.intent.workflowId && s.serverId !== activeServerId
        ? { intent: undefined, tick: s.tick + 1, serverId: undefined }
        : s,
    );
    setServerInfo(null);
    setContainers([]);
    setSelectedId(null);
    setLoadedServerId(null);
    setConnError('');
    setFileCwd('');
    void loadHostData(activeServerId);
  }, [serversLoaded, activeServerId, loadHostData]);

  const anyBlockingModalOpen =
    serverModalOpen ||
    aboutOpen ||
    createOpen ||
    confirmState !== null ||
    fileTransfer.conflictDialog !== null;
  const anyModalOpen = anyBlockingModalOpen || paletteOpen;
  const fxOccluded = anyModalOpen || (termDrawerOpen && termMaximized);

  useEffect(() => {
    setFxOccluded(fxOccluded);
  }, [fxOccluded]);

  useEffect(() => () => setFxOccluded(false), []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const hasOtherDialog = Boolean(document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]'));
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        if ((anyBlockingModalOpen || hasOtherDialog) && !paletteOpen) return;
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'Backquote') {
        if (anyBlockingModalOpen || hasOtherDialog) return;
        e.preventDefault();
        toggleHostTerminal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [anyBlockingModalOpen, paletteOpen, toggleHostTerminal]);

  const isHostSynced = loadedServerId === activeServerId;
  const effectiveServerInfo = isHostSynced ? serverInfo : null;
  const effectiveContainers = isHostSynced ? containers : [];
  const effectiveConnError = isHostSynced ? connError : '';

  const counts = useMemo(() => {
    let running = 0;
    let abnormal = 0;
    for (const c of effectiveContainers) {
      if (c.state === 'running' && !c.abnormal) running++;
      if (c.abnormal) abnormal++;
    }
    return { running, abnormal };
  }, [effectiveContainers]);

  const handleContainerCreated = async (cid: string, targetServerId: string) => {
    if (targetServerId !== activeServerIdRef.current) {
      notify(true, '容器已在原主机创建');
      return;
    }
    notify(true, '容器已创建');
    await loadHostData(targetServerId);
    if (targetServerId !== activeServerIdRef.current) return;
    setSelectedId(cid);
    navigateModule('containers');
    setTab('logs');
  };

  const triggerRefresh = () => {
    setRefreshSpinKey((k) => k + 1);
    if (module !== 'workflows') {
      void loadHostData(activeServerId);
    }
    setRefreshTick((t) => t + 1);
  };

  const isLocal = activeServerId === LOCAL_SERVER_ID;
  const connected = !!effectiveServerInfo && !effectiveConnError;
  const connectingHost = !isHostSynced || (loadingContainers && !connected && !effectiveConnError);

  // 页面可见且主机已连通时按设定周期静默刷新容器状态，避免打断日志/终端/文件操作。
  useEffect(() => {
    if (autoRefreshSec <= 0 || !connected || module === 'workflows') return;
    const ms = autoRefreshSec * 1000;
    const id = window.setInterval(() => {
      if (!document.hidden) {
        void loadHostData(activeServerId, { silent: true, skipIfBusy: true });
      }
    }, ms);
    return () => window.clearInterval(id);
  }, [autoRefreshSec, connected, module, activeServerId, loadHostData]);

  const handleResetActiveHostKey = useCallback(async () => {
    if (resettingHostKeyRef.current) return;
    const targetId = activeServerIdRef.current;
    if (!targetId || targetId === LOCAL_SERVER_ID) return;
    const srv = servers.find((s) => s.id === targetId);
    const mismatch = extractHostKeyMismatchAddr(effectiveConnError);
    let label = srv ? `${srv.name} (${srv.host}:${srv.port})` : targetId;
    if (mismatch) {
      const proxySrv = srv?.proxyServerId ? servers.find((s) => s.id === srv.proxyServerId) : undefined;
      if (
        !mismatch.scopedKey &&
        proxySrv &&
        proxySrv.host.toLowerCase() === mismatch.host.toLowerCase() &&
        proxySrv.port === mismatch.port
      ) {
        label = `跳板机「${proxySrv.name}」(${mismatch.host}:${mismatch.port})`;
      } else if (mismatch.scopedKey && srv) {
        label = `${srv.name} (${mismatch.scopedKey})`;
      } else {
        label = `${mismatch.host}:${mismatch.port}`;
      }
    }
    resettingHostKeyRef.current = true;
    try {
      const ok = await confirm(
        '重置 SSH 主机指纹',
        `将从本地 known_hosts 移除「${label}」的旧指纹记录。请确认目标服务器确实重装或更换过密钥（排除中间人攻击风险）后再继续。`,
        { confirmLabel: '确认重置并重连', danger: true },
      );
      if (!ok || activeServerIdRef.current !== targetId) return;
      if (mismatch) {
        await api.resetHostKeyByAddr(mismatch.host, mismatch.port, mismatch.scopedKey);
      } else {
        await api.resetServerHostKey(targetId);
      }
      if (activeServerIdRef.current !== targetId) return;
      notify(true, '已清除本地旧指纹，正在重新连接…');
      await loadHostData(targetId);
    } catch (e) {
      if (activeServerIdRef.current === targetId) {
        notify(false, errorMessage(e, '重置主机指纹失败'));
      }
    } finally {
      resettingHostKeyRef.current = false;
    }
  }, [servers, effectiveConnError, confirm, notify, loadHostData]);

  const activeResetHostKey =
    !isLocal && isHostKeyMismatchError(effectiveConnError)
      ? () => void handleResetActiveHostKey()
      : undefined;

  const [desktopWindow] = useState<boolean>(() => isDesktopWindow());
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [closeToTray, setCloseToTray] = useState<boolean>(readCloseToTrayPreference);

  const handleChangeCloseToTray = useCallback((next: boolean) => {
    setCloseToTray(next);
    persistCloseToTrayPreference(next);
    syncDesktopCloseToTray(next);
  }, []);

  useEffect(() => {
    if (!desktopWindow) return;
    syncDesktopCloseToTray(closeToTray);
  }, [desktopWindow, closeToTray]);

  useEffect(() => {
    if (!desktopWindow) return;
    const unsubMax = subscribeDesktopMaximized(setWindowMaximized);
    const unsubLinks = installDesktopExternalLinkHandler();
    const unsubAlerts = subscribeDesktopAlertNavigation((wfId, runId) => {
      setNavState((s) => ({
        intent: { workflowId: wfId, runId: runId || undefined },
        tick: s.tick + 1,
      }));
      setModule('workflows');
    });
    return () => {
      unsubMax();
      unsubLinks();
      unsubAlerts();
    };
  }, [desktopWindow]);

  const handleHeaderMouseDown = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!desktopWindow || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a, input, select, textarea, [role="button"], [role="combobox"], [data-no-drag]')) {
        return;
      }
      if (!windowMaximized && e.clientY <= 4) {
        const edge = e.clientX <= 10 ? 'topleft' : e.clientX >= window.innerWidth - 10 ? 'topright' : 'top';
        startDesktopWindowResize(edge);
        return;
      }
      if (e.detail === 2) {
        toggleMaximizeDesktopWindow();
        return;
      }
      startDesktopWindowDrag();
    },
    [desktopWindow, windowMaximized],
  );

  return (
    <div className="flex h-screen w-full flex-col overflow-hidden bg-bg text-fg">
      {desktopWindow && !windowMaximized && (
        <div
          aria-hidden="true"
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            const edge = e.clientX <= 10 ? 'topleft' : e.clientX >= window.innerWidth - 10 ? 'topright' : 'top';
            startDesktopWindowResize(edge);
          }}
          className="fixed inset-x-0 top-0 z-50 h-[4px] cursor-ns-resize"
        />
      )}
      <header
        onMouseDown={handleHeaderMouseDown}
        className={`relative z-30 flex h-[var(--dv-header-h)] shrink-0 items-center justify-between gap-3 border-b border-line transition-shadow ${
          desktopWindow ? 'pl-3.5 pr-0 select-none' : 'px-3.5'
        } ${fxEffective === 'vivid' ? 'dv-glass-surface' : 'bg-surface/80 backdrop-blur-md'}`}
      >
        <div className="flex min-w-0 shrink-0 items-center gap-2.5">
          <div className="flex shrink-0 items-center gap-2 select-none">
            <DevDeckLogo size={30} decorative />
            <span className="hidden text-base font-semibold tracking-tight text-fg sm:inline">
              DevDeck
            </span>
          </div>
          <span className="h-4 w-px bg-line" aria-hidden="true" />
          <HostSwitcher
            activeServerId={activeServerId}
            localId={LOCAL_SERVER_ID}
            servers={servers}
            serversLoaded={serversLoaded}
            connected={connected}
            connecting={!serversLoaded || loadingContainers}
            hasError={Boolean(effectiveConnError)}
            onSelect={selectServer}
            onAddServer={() => openServers('create')}
            onManageServers={() => openServers('manage')}
          />
        </div>

        <button
          type="button"
          onClick={openPalette}
          title="打开全局命令面板 (Ctrl+K)"
          aria-label="打开全局命令面板"
          className="flex h-8 w-full min-w-0 max-w-[300px] flex-1 items-center justify-between gap-2 rounded-md border border-line bg-sunken px-2.5 text-xs text-fg-3 transition hover:border-line-strong hover:text-fg-2 lg:px-3"
        >
          <span className="flex min-w-0 items-center gap-1.5 lg:gap-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-fg-3" />
            <span className="truncate lg:hidden">搜索命令…</span>
            <span className="hidden truncate lg:inline">搜索命令、主机或容器…</span>
          </span>
          <kbd className="hidden shrink-0 whitespace-nowrap rounded-sm border border-line bg-surface px-1.5 py-0.5 font-mono-code text-caption leading-none text-fg-3 sm:inline-block">
            Ctrl K
          </kbd>
        </button>

        <div className={`flex shrink-0 items-center gap-1.5 ${desktopWindow ? 'h-full' : ''}`}>
          {showFps && <FpsBadge />}
          {module !== 'workflows' && module !== 'files' && module !== 'database' && (
            <Select
              size="sm"
              align="right"
              ariaLabel="容器列表自动刷新周期"
              className="[&>button]:text-xs"
              value={String(autoRefreshSec)}
              onChange={(v) => setAutoRefreshSec(Number(v) as AutoRefreshSec)}
              options={[
                { value: '0', label: '自动 · 关' },
                { value: '10', label: '每 10 秒' },
                { value: '30', label: '每 30 秒' },
              ]}
            />
          )}
          <HeaderTransferPopover
            transfer={fileTransfer.transfer}
            open={fileTransfer.popoverOpen}
            onOpenChange={(next) => {
              if (next) setTunnelPopoverOpen(false);
              fileTransfer.setPopoverOpen(next);
            }}
            onCancel={fileTransfer.cancelTransfer}
            onDismiss={fileTransfer.dismissTransfer}
            onJumpToTarget={(srvId, dir) => {
              if (activeServerId !== srvId) {
                selectServer(srvId);
              }
              navigateModule('files', { filePath: dir }, srvId);
              fileTransfer.setPopoverOpen(false);
            }}
          />
          <HeaderTunnelsPopover
            tunnels={tunnels}
            open={tunnelPopoverOpen}
            onOpenChange={(next) => {
              if (next) fileTransfer.setPopoverOpen(false);
              setTunnelPopoverOpen(next);
            }}
            activeServerId={activeServerId}
            activeServerName={
              servers.find((s) => s.id === activeServerId)?.name ?? '远程主机'
            }
            canCreateOnActiveServer={!isLocal && connected}
            onCreateTunnel={handleCreateTunnel}
            onStopTunnel={handleStopTunnel}
            onNotify={notify}
          />
          <WarmTooltipGroup>
            <WarmTooltip content="刷新当前视图">
              <button
                type="button"
                onClick={triggerRefresh}
                disabled={module !== 'workflows' && loadingContainers}
                aria-label="刷新当前视图"
                className="dv-btn-ghost h-8 w-8 px-0"
              >
                <RefreshCw
                  key={refreshSpinKey}
                  className={`h-4 w-4 shrink-0 ${
                    module !== 'workflows' && loadingContainers
                      ? 'animate-spin'
                      : refreshSpinKey > 0 && fxEffective !== 'off'
                        ? 'dv-spin-once'
                        : ''
                  }`}
                />
              </button>
            </WarmTooltip>
            <WarmTooltip content={resolvedTheme === 'dark' ? '切换至浅色主题' : '切换至暗色主题'}>
              <button
                type="button"
                onClick={handleQuickToggleTheme}
                aria-label={resolvedTheme === 'dark' ? '切换至浅色主题' : '切换至暗色主题'}
                className="dv-btn-ghost h-8 w-8 px-0"
              >
                {resolvedTheme === 'dark' ? (
                  <Sun className="h-4 w-4 shrink-0" />
                ) : (
                  <Moon className="h-4 w-4 shrink-0" />
                )}
              </button>
            </WarmTooltip>
            <WarmTooltip content="关于与设置" align="end">
              <button
                type="button"
                onClick={() => openSettings('about')}
                aria-label="关于与设置"
                className="dv-btn-ghost h-8 w-8 px-0"
              >
                <Settings className="h-4 w-4 shrink-0" />
              </button>
            </WarmTooltip>
          </WarmTooltipGroup>
          {desktopWindow && <WindowControls maximized={windowMaximized} />}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <AppSidebar
          activeModule={module}
          collapsed={sidebarCollapsed}
          abnormalCount={counts.abnormal}
          terminalOpen={termDrawerOpen}
          terminalSessionCount={termSessionCount}
          onSelectModule={(m) => navigateModule(m)}
          onToggleTerminal={toggleHostTerminal}
          onToggleCollapsed={() => setSidebarCollapsed((v) => !v)}
        />

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-bg">
          <div key={module} className="dv-view-in min-h-0 flex-1 overflow-hidden">
            <ErrorBoundary resetKey={`${activeServerId}-${module}`}>
          <Suspense fallback={<ViewFallback />}>
            {module === 'dashboard' && (
              <DashboardView
                serverId={activeServerId}
                isLocal={isLocal}
                connecting={connectingHost}
                serverInfo={effectiveServerInfo}
                connError={effectiveConnError}
                refreshTick={refreshTick}
                healthyCount={counts.running}
                abnormalCount={counts.abnormal}
                onNavigate={navigateModule}
                onOpenCreateContainer={openCreateContainer}
                onOpenServers={() => openServers('create')}
                onRetry={triggerRefresh}
                retrying={loadingContainers}
                onResetHostKey={activeResetHostKey}
                tunnels={tunnels}
                onCreateTunnel={handleCreateTunnel}
                onStopTunnel={handleStopTunnel}
                onOpenContainer={openContainer}
                onNotify={notify}
                onConfirm={confirm}
              />
            )}

            {module === 'logs' && (
              <LogsView
                serverId={activeServerId}
                isLocal={isLocal}
                connecting={connectingHost}
                retrying={loadingContainers}
                connected={connected}
                connError={effectiveConnError}
                containers={effectiveContainers}
                initialStack={navState.intent?.logStack}
                intentTick={navState.tick}
                autoRefreshSec={autoRefreshSec}
                onPauseAutoRefresh={() => setAutoRefreshSec(0)}
                onOpenContainer={openContainer}
                onOpenServers={() => openServers('create')}
                onRetry={triggerRefresh}
                onResetHostKey={activeResetHostKey}
              />
            )}

            {module === 'stacks' && (
              <StacksView
                serverId={activeServerId}
                isLocal={isLocal}
                connecting={connectingHost}
                retrying={loadingContainers}
                connected={connected}
                connError={effectiveConnError}
                refreshTick={refreshTick}
                focusStack={navState.intent?.focusStack ?? null}
                onReloadHost={() => loadHostData(activeServerId, { silent: true })}
                onOpenContainer={openContainer}
                onOpenFilePath={(path) => navigateModule('files', { filePath: path })}
                onOpenStackLogs={(stackName) => navigateModule('logs', { logStack: stackName })}
                onAddServer={() => openServers('create')}
                onRetry={triggerRefresh}
                onResetHostKey={activeResetHostKey}
                onNotify={notify}
                onConfirm={confirm}
              />
            )}

            {module === 'images' && (
              <ImagesView
                serverId={activeServerId}
                isLocal={isLocal}
                connecting={connectingHost}
                retrying={loadingContainers}
                connected={connected}
                connError={effectiveConnError}
                refreshTick={refreshTick}
                initialQuery={navState.intent?.imageQuery}
                intentTick={navState.tick}
                onAddServer={() => openServers('create')}
                onRetry={triggerRefresh}
                onResetHostKey={activeResetHostKey}
                onNotify={notify}
                onConfirm={confirm}
              />
            )}
            {module === 'volumes' && (
              <VolumesView
                serverId={activeServerId}
                isLocal={isLocal}
                connecting={connectingHost}
                retrying={loadingContainers}
                connected={connected}
                connError={effectiveConnError}
                refreshTick={refreshTick}
                initialFilter={navState.intent?.volumeFilter}
                intentTick={navState.tick}
                onOpenFilePath={(path) => navigateModule('files', { filePath: path })}
                onAddServer={() => openServers('create')}
                onRetry={triggerRefresh}
                onResetHostKey={activeResetHostKey}
                onNotify={notify}
                onConfirm={confirm}
              />
            )}
            {module === 'networks' && (
              <NetworksView
                serverId={activeServerId}
                isLocal={isLocal}
                connecting={connectingHost}
                retrying={loadingContainers}
                connected={connected}
                connError={effectiveConnError}
                refreshTick={refreshTick}
                onAddServer={() => openServers('create')}
                onRetry={triggerRefresh}
                onResetHostKey={activeResetHostKey}
                onNotify={notify}
                onConfirm={confirm}
              />
            )}
            {module === 'files' && (
              <FilesView
                serverId={activeServerId}
                serverName={servers.find((s) => s.id === activeServerId)?.name ?? '远程主机'}
                isLocal={isLocal}
                connecting={connectingHost}
                retrying={loadingContainers}
                connected={connected}
                connError={effectiveConnError}
                refreshTick={refreshTick}
                initialPath={navState.intent?.filePath}
                intentTick={navState.tick}
                hotkeysDisabled={
                  anyModalOpen ||
                  termDrawerOpen ||
                  fileTransfer.popoverOpen ||
                  tunnelPopoverOpen
                }
                isUploading={fileTransfer.isUploading}
                completedTransfer={fileTransfer.completedSignal}
                onStartDropUpload={fileTransfer.startDropUpload}
                onStartLocalUpload={fileTransfer.startLocalUpload}
                onAddServer={() => openServers('create')}
                onRetry={triggerRefresh}
                onResetHostKey={activeResetHostKey}
                onCurrentPathChange={setFileCwd}
                onNotify={notify}
                onConfirm={confirm}
              />
            )}
            {module === 'database' && (
              <DatabaseView
                serverId={activeServerId}
                isLocal={isLocal}
                connecting={connectingHost}
                retrying={loadingContainers}
                connected={connected}
                connError={effectiveConnError}
                refreshTick={refreshTick}
                initialContainerId={navState.intent?.dbContainerId}
                intentTick={navState.tick}
                onAddServer={() => openServers('create')}
                onRetry={triggerRefresh}
                onResetHostKey={activeResetHostKey}
                onOpenAISettings={() => openSettings('ai')}
                onNotify={notify}
                onConfirm={confirm}
              />
            )}
            {module === 'workflows' && (
              <WorkflowsView
                servers={servers}
                activeServerId={activeServerId}
                refreshTick={refreshTick}
                aiTick={aiTick}
                initialWorkflowId={navState.intent?.workflowId}
                initialRunId={navState.intent?.runId}
                intentTick={navState.tick}
                onNotify={notify}
                onConfirm={confirm}
                onOpenAISettings={() => openSettings('ai')}
              />
            )}
          </Suspense>

          {module === 'containers' && (
            <ContainersView
              serverId={activeServerId}
              isLocal={isLocal}
              connected={connected}
              containers={effectiveContainers}
              loadingContainers={loadingContainers}
              connError={effectiveConnError}
              refreshTick={refreshTick}
              aiTick={aiTick}
              selectedId={selectedId}
              tab={tab}
              initialFilter={navState.intent?.containerFilter}
              intentTick={navState.tick}
              hotkeysDisabled={anyModalOpen || termDrawerOpen}
              onSelectContainer={setSelectedId}
              onTabChange={setTab}
              onReloadHost={loadHostData}
              onAddServer={() => openServers('create')}
              onResetHostKey={activeResetHostKey}
              onOpenCreateContainer={openCreateContainer}
              onOpenFilePath={(path) => navigateModule('files', { filePath: path })}
              onOpenDatabase={(cid) => navigateModule('database', { dbContainerId: cid })}
              onOpenAISettings={() => openSettings('ai')}
              tunnels={tunnels}
              onCreateTunnel={handleCreateTunnel}
              onStopTunnel={handleStopTunnel}
              onNotify={notify}
              onConfirm={confirm}
            />
          )}
        </ErrorBoundary>
        </div>

        {(termDrawerOpen || termSessionCount > 0) && (
          <Suspense fallback={null}>
            <HostTerminalDrawer
              open={termDrawerOpen}
              activeServerId={activeServerId}
              servers={servers}
              preferredCwd={module === 'files' ? fileCwd : ''}
              onClose={() => setTermDrawerOpen(false)}
              onOpenServers={() => openServers('create')}
              onSessionCountChange={setTermSessionCount}
              onMaximizedChange={setTermMaximized}
              onOpenFilePath={(path) => navigateModule('files', { filePath: path })}
              onNotify={notify}
              onConfirm={confirm}
            />
          </Suspense>
        )}
        </div>
      </div>

      {serverModalOpen && (
        <Suspense fallback={null}>
          <ServerModal
            open={serverModalOpen}
            initialMode={serverModalMode}
            servers={servers}
            onClose={() => setServerModalOpen(false)}
            onChanged={(selectId) => void loadServers(selectId)}
            onConfirm={confirm}
          />
        </Suspense>
      )}

      {aboutOpen && (
        <Suspense fallback={null}>
          <AboutModal
            open={aboutOpen}
            initialTab={settingsTab}
            showFps={showFps}
            onToggleShowFps={setShowFps}
            themePreference={themePref}
            onChangeThemePreference={handleChangeTheme}
            fxLevel={fxPref}
            onChangeFxLevel={handleChangeFxLevel}
            petPrefs={petPrefs}
            onChangePetPrefs={handleChangePetPrefs}
            closeToTray={desktopWindow ? closeToTray : undefined}
            onChangeCloseToTray={desktopWindow ? handleChangeCloseToTray : undefined}
            onClose={() => setAboutOpen(false)}
            onNotify={notify}
            onConfirm={confirm}
            onAIChanged={() => setAiTick((t) => t + 1)}
          />
        </Suspense>
      )}

      {createOpen && (
        <Suspense fallback={null}>
          <CreateContainerModal
            open={createOpen}
            serverId={activeServerId}
            onClose={() => setCreateOpen(false)}
            onCreated={handleContainerCreated}
          />
        </Suspense>
      )}

      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            connected={connected}
            activeServerId={activeServerId}
            servers={servers}
            containers={effectiveContainers}
            onClose={() => setPaletteOpen(false)}
            onNavigateModule={navigateModule}
            onSelectServer={selectServer}
            onOpenContainer={openContainer}
            onOpenServersModal={() => openServers('manage')}
            onOpenCreateContainer={openCreateContainer}
            onOpenSettings={openSettings}
            onToggleHostTerminal={toggleHostTerminal}
            onOpenPortForward={() => setTunnelPopoverOpen(true)}
          />
        </Suspense>
      )}

      <Modal
        open={fileTransfer.conflictDialog !== null}
        title="目标文件已存在"
        subtitle={
          fileTransfer.conflictDialog
            ? `${fileTransfer.conflictDialog.serverName}:${fileTransfer.conflictDialog.targetDir}`
            : undefined
        }
        icon={<AlertTriangle className="h-4 w-4" />}
        iconBgClass="bg-warning-soft text-warning-fg border border-warning-border"
        maxWidthClass="max-w-lg"
        closeLabel="取消剩余上传"
        onClose={() => fileTransfer.settleConflict('cancel')}
      >
        <div className="space-y-3 p-5 text-xs text-fg-2">
          <p>远端已存在同名文件，请选择处理方式：</p>
          <div className="font-mono-code break-all rounded-md border border-line bg-surface-2 px-3 py-2 text-xs font-semibold text-fg">
            {fileTransfer.conflictDialog?.relPath}
          </div>
          {fileTransfer.conflictDialog && fileTransfer.conflictDialog.remainingCount > 0 && (
            <p className="text-xs text-fg-3">
              队列中还有 {fileTransfer.conflictDialog.remainingCount} 个待处理文件，选择「全部覆盖」或「全部跳过」后不再重复询问。
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface-2 px-5 py-3">
          <button
            type="button"
            onClick={() => fileTransfer.settleConflict('cancel')}
            className="rounded-md px-2.5 py-1.5 text-xs font-medium text-fg-3 transition hover:bg-line/60 hover:text-fg"
          >
            取消剩余上传
          </button>
          <div className="flex flex-wrap items-center gap-1.5">
            {fileTransfer.conflictDialog && fileTransfer.conflictDialog.remainingCount > 0 && (
              <button
                type="button"
                onClick={() => fileTransfer.settleConflict('skip_all')}
                className="dv-btn-secondary"
              >
                全部跳过
              </button>
            )}
            <button
              type="button"
              onClick={() => fileTransfer.settleConflict('skip_one')}
              className="dv-btn-secondary"
            >
              {fileTransfer.conflictDialog && fileTransfer.conflictDialog.remainingCount > 0
                ? '跳过此项'
                : '跳过'}
            </button>
            <button
              type="button"
              onClick={() => fileTransfer.settleConflict('overwrite_one')}
              className="dv-btn-tint"
            >
              {fileTransfer.conflictDialog && fileTransfer.conflictDialog.remainingCount > 0
                ? '覆盖此项'
                : '覆盖上传'}
            </button>
            {fileTransfer.conflictDialog && fileTransfer.conflictDialog.remainingCount > 0 && (
              <button
                type="button"
                onClick={() => fileTransfer.settleConflict('overwrite_all')}
                className="dv-btn-danger"
              >
                全部覆盖
              </button>
            )}
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        state={confirmState}
        onClose={() => confirmQueueCtrlRef.current?.closeEntry(confirmState)}
      />

      {toast && (
        <SwipeToast
          key={toast.id}
          ok={toast.ok}
          text={toast.text}
          onDismiss={() => setToast(null)}
        />
      )}

      {petPrefs.enabled && (
        <Suspense fallback={null}>
          <DesktopPet
            prefs={petPrefs}
            activeAIPetId={activeAIPetId}
            abnormalCount={counts.abnormal}
            toastSignal={toast ? { id: toast.id, ok: toast.ok } : null}
            onChangePrefs={handleChangePetPrefs}
            onJumpAbnormal={() => navigateModule('containers', { containerFilter: 'abnormal' })}
            onHide={() => {
              handleChangePetPrefs({ ...petPrefs, enabled: false });
              notify(true, '已隐藏桌面宠物，可在「关于与设置 → 桌面宠物」重新开启');
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
