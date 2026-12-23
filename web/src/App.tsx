import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RefreshCw,
  Search,
  Settings,
} from 'lucide-react';
import { api } from './api';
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
} from './types';
import { errorMessage, isHostKeyMismatchError } from './utils';
import AboutModal from './components/AboutModal';
import AppSidebar from './components/AppSidebar';
import CommandPalette from './components/CommandPalette';
import ConfirmDialog, { type ConfirmState } from './components/ConfirmDialog';
import ContainersView from './components/ContainersView';
import CreateContainerModal from './components/CreateContainerModal';
import DevDeckLogo from './components/DevDeckLogo';
import ErrorBoundary from './components/ErrorBoundary';
import HostSwitcher from './components/HostSwitcher';
import type { HostTermOpenRequest } from './components/HostTerminalDrawer';
import Select from './components/Select';
import ServerModal from './components/ServerModal';
import ClickSpark from './components/fx/ClickSpark';
import FpsBadge from './components/fx/FpsBadge';
import LatticeLoader from './components/fx/LatticeLoader';
import SwipeToast from './components/fx/SwipeToast';

// 按需拆分子视图代码，精简首屏打包体积。
const DashboardView = lazy(() => import('./components/DashboardView'));
const LogsView = lazy(() => import('./components/LogsView'));
const StacksView = lazy(() => import('./components/StacksView'));
const ImagesView = lazy(() => import('./components/ImagesView'));
const VolumesView = lazy(() => import('./components/VolumesView'));
const NetworksView = lazy(() => import('./components/NetworksView'));
const FilesView = lazy(() => import('./components/FilesView'));
const WorkflowsView = lazy(() => import('./components/WorkflowsView'));
const HostTerminalDrawer = lazy(() => import('./components/HostTerminalDrawer'));

const LOCAL_ID = LOCAL_SERVER_ID;
const SIDEBAR_STORAGE_KEY = 'devdeck_sidebar_collapsed';
const FPS_STORAGE_KEY = 'devdeck_show_fps';
const AUTO_REFRESH_STORAGE_KEY = 'devdeck_auto_refresh_sec';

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
    <div className="flex h-full items-center justify-center gap-2.5 text-xs text-slate-400">
      <LatticeLoader />
      <span>正在加载视图…</span>
    </div>
  );
}

export default function App() {
  const [servers, setServers] = useState<ServerView[]>([]);
  const [activeServerId, setActiveServerId] = useState<string>(LOCAL_ID);
  const [module, setModule] = useState<Module>('containers');
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null);
  const [containers, setContainers] = useState<ContainerSummary[]>([]);
  const [loadedServerId, setLoadedServerId] = useState<string | null>(null);
  const [loadingContainers, setLoadingContainers] = useState(false);
  const [connError, setConnError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const serversReqRef = useRef(0);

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
  const [termEverOpened, setTermEverOpened] = useState(false);
  const [termSessionCount, setTermSessionCount] = useState(0);
  const [termOpenReq, setTermOpenReq] = useState<HostTermOpenRequest | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readInitialSidebarCollapsed);
  const [showFps, setShowFps] = useState<boolean>(readInitialShowFps);
  const [autoRefreshSec, setAutoRefreshSec] = useState<AutoRefreshSec>(readInitialAutoRefresh);
  const [navState, setNavState] = useState<{ intent?: NavIntent; tick: number }>({ tick: 0 });
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [toast, setToast] = useState<{ id: number; ok: boolean; text: string } | null>(null);

  const activeServerIdRef = useRef<string>(LOCAL_ID);
  const hostReqRef = useRef(0);
  const hostInFlightRef = useRef(false);
  const resettingHostKeyRef = useRef(false);
  const termReqSeqRef = useRef(0);
  const toastSeqRef = useRef(0);
  const confirmResolveRef = useRef<((ok: boolean) => void) | null>(null);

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

  useEffect(() => {
    activeServerIdRef.current = activeServerId;
  }, [activeServerId]);

  const notify = useCallback((ok: boolean, text: string) => {
    setToast({ id: ++toastSeqRef.current, ok, text });
  }, []);

  const confirm: ConfirmFn = useCallback(
    (title, message, opts) =>
      new Promise<boolean>((resolve) => {
        if (confirmResolveRef.current) {
          confirmResolveRef.current(false);
        }
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          if (confirmResolveRef.current === finish) {
            confirmResolveRef.current = null;
          }
          resolve(ok);
        };
        confirmResolveRef.current = finish;
        setConfirmState({
          title,
          message,
          confirmLabel: opts?.confirmLabel,
          danger: opts?.danger,
          holdToConfirm: opts?.holdToConfirm,
          resolve: finish,
        });
      }),
    [],
  );

  useEffect(() => {
    return () => {
      if (confirmResolveRef.current) {
        confirmResolveRef.current(false);
        confirmResolveRef.current = null;
      }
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

  const navigateModule = (m: Module, intent?: NavIntent) => {
    setNavState((s) => ({ intent, tick: s.tick + 1 }));
    setModule(m);
  };

  const openContainer = (cid: string, targetTab: Tab = 'logs') => {
    setSelectedId(cid);
    setTab(targetTab);
    setModule('containers');
  };

  const toggleHostTerminal = useCallback(() => {
    setTermEverOpened(true);
    setTermDrawerOpen((v) => !v);
  }, []);

  const openHostTerminal = useCallback((serverId: string, cwd?: string) => {
    setTermEverOpened(true);
    setTermDrawerOpen(true);
    setTermOpenReq({ seq: ++termReqSeqRef.current, serverId, cwd });
  }, []);

  const loadServers = useCallback(
    async (selectId?: string) => {
      const reqId = ++serversReqRef.current;
      try {
        const list = await api.listServers();
        if (reqId !== serversReqRef.current) return;
        setServers(list);
        if (selectId) {
          setActiveServerId(selectId);
        } else {
          setActiveServerId((cur) => (cur === LOCAL_ID || list.some((s) => s.id === cur) ? cur : LOCAL_ID));
        }
      } catch (e) {
        if (reqId === serversReqRef.current) {
          notify(false, errorMessage(e, '加载主机列表失败'));
        }
      }
    },
    [notify],
  );

  const loadHostData = useCallback(async (srvId: string, opts?: { silent?: boolean }) => {
    const silent = Boolean(opts?.silent);
    if (silent && hostInFlightRef.current) return;
    const reqId = ++hostReqRef.current;
    hostInFlightRef.current = true;
    if (!silent) {
      setLoadingContainers(true);
    }
    try {
      const [info, list] = await Promise.all([api.getInfo(srvId), api.listContainers(srvId, true)]);
      if (reqId !== hostReqRef.current) return;
      setServerInfo(info);
      setContainers(list);
      setLoadedServerId(srvId);
      setConnError('');
      setSelectedId((cur) => (cur && list.some((c) => c.id === cur) ? cur : list[0]?.id ?? null));
    } catch (e) {
      if (reqId !== hostReqRef.current) return;
      if (!silent) {
        setServerInfo(null);
        setContainers([]);
        setSelectedId(null);
        setLoadedServerId(srvId);
        setConnError(errorMessage(e));
      }
    } finally {
      if (reqId === hostReqRef.current) {
        hostInFlightRef.current = false;
        if (!silent) setLoadingContainers(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  useEffect(() => {
    setServerInfo(null);
    setContainers([]);
    setSelectedId(null);
    setLoadedServerId(null);
    setConnError('');
    void loadHostData(activeServerId);
  }, [activeServerId, loadHostData]);

  const anyBlockingModalOpen = serverModalOpen || aboutOpen || createOpen || confirmState !== null;
  const anyModalOpen = anyBlockingModalOpen || paletteOpen;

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
    if (module !== 'workflows') {
      void loadHostData(activeServerId);
    }
    setRefreshTick((t) => t + 1);
  };

  const isLocal = activeServerId === LOCAL_ID;
  const connected = !!effectiveServerInfo && !effectiveConnError;
  const connectingHost = !isHostSynced || (loadingContainers && !connected && !effectiveConnError);

  // 页面可见且主机已连通时按设定周期静默刷新容器状态，避免打断日志/终端/文件操作。
  useEffect(() => {
    if (autoRefreshSec <= 0 || !connected || module === 'workflows') return;
    const ms = autoRefreshSec * 1000;
    const id = window.setInterval(() => {
      if (!document.hidden) {
        void loadHostData(activeServerId, { silent: true });
      }
    }, ms);
    return () => window.clearInterval(id);
  }, [autoRefreshSec, connected, module, activeServerId, loadHostData]);

  const handleResetActiveHostKey = useCallback(async () => {
    if (resettingHostKeyRef.current) return;
    const targetId = activeServerIdRef.current;
    if (!targetId || targetId === LOCAL_ID) return;
    const srv = servers.find((s) => s.id === targetId);
    const label = srv ? `${srv.name} (${srv.host}:${srv.port})` : targetId;
    resettingHostKeyRef.current = true;
    try {
      const ok = await confirm(
        '重置 SSH 主机指纹',
        `将从本地 known_hosts 移除「${label}」的旧指纹记录。请确认目标服务器确实重装或更换过密钥（排除中间人攻击风险）后再继续。`,
        { confirmLabel: '确认重置并重连', danger: true },
      );
      if (!ok || activeServerIdRef.current !== targetId) return;
      await api.resetServerHostKey(targetId);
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
  }, [servers, confirm, notify, loadHostData]);

  const activeResetHostKey =
    !isLocal && isHostKeyMismatchError(effectiveConnError)
      ? () => void handleResetActiveHostKey()
      : undefined;

  return (
    <div className="flex h-screen w-full flex-col overflow-hidden bg-white text-slate-900">
      <ClickSpark />
      <header className="flex h-[var(--dv-header-h)] shrink-0 items-center justify-between gap-3 border-b border-[#D4E2F4] bg-white px-3">
        <div className="flex min-w-0 shrink-0 items-center gap-2.5">
          <div className="flex shrink-0 items-center gap-2 select-none">
            <DevDeckLogo size={24} decorative />
            <span className="hidden text-[15px] font-extrabold tracking-[-0.02em] text-slate-900 sm:inline">
              Dev<span className="text-[#2563EB]">Deck</span>
            </span>
          </div>
          <span className="h-4 w-px bg-[#CBD8E8]" aria-hidden="true" />
          <HostSwitcher
            activeServerId={activeServerId}
            localId={LOCAL_ID}
            servers={servers}
            connected={connected}
            connecting={loadingContainers}
            onSelect={setActiveServerId}
            onAddServer={() => openServers('create')}
            onManageServers={() => openServers('manage')}
          />
        </div>

        <button
          type="button"
          onClick={() => setPaletteOpen(true)}
          title="打开全局命令面板 (Ctrl+K)"
          aria-label="打开全局命令面板"
          className="flex h-7 w-full max-w-[380px] min-w-[120px] items-center justify-between gap-2 rounded-[6px] border border-[#DCE5F2] bg-[#F7FAFE] px-2.5 text-xs text-slate-500 transition hover:border-[#2563EB]/60 hover:bg-white hover:text-slate-700"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
            <span className="truncate">搜索命令、主机或容器…</span>
          </span>
          <kbd className="hidden shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono-code text-[10px] leading-none text-slate-500 sm:inline">
            Ctrl+K
          </kbd>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {(import.meta.env.DEV || showFps) && <FpsBadge />}
          {module !== 'workflows' && module !== 'files' && (
            <Select
              size="xs"
              align="right"
              ariaLabel="容器列表自动刷新周期"
              value={String(autoRefreshSec)}
              onChange={(v) => setAutoRefreshSec(Number(v) as AutoRefreshSec)}
              options={[
                { value: '0', label: '自动 · 关' },
                { value: '10', label: '每 10 秒' },
                { value: '30', label: '每 30 秒' },
              ]}
            />
          )}
          <button
            type="button"
            onClick={triggerRefresh}
            disabled={module !== 'workflows' && loadingContainers}
            title="刷新当前视图"
            aria-label="刷新当前视图"
            className="dv-btn-primary h-7 w-7 px-0 sm:w-auto sm:px-3"
          >
            <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${module !== 'workflows' && loadingContainers ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">刷新</span>
          </button>
          <button
            type="button"
            onClick={() => openSettings('about')}
            title="关于与设置"
            aria-label="关于与设置"
            className="dv-btn-secondary h-7 w-7 px-0 text-slate-500 hover:text-blue-700"
          >
            <Settings className="h-3.5 w-3.5 shrink-0" />
          </button>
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

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 overflow-hidden">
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
                onOpenCreateContainer={() => setCreateOpen(true)}
                onOpenServers={() => openServers('create')}
                onRetry={triggerRefresh}
                retrying={loadingContainers}
                onResetHostKey={activeResetHostKey}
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
                onOpenContainer={openContainer}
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
                isLocal={isLocal}
                connecting={connectingHost}
                retrying={loadingContainers}
                connected={connected}
                connError={effectiveConnError}
                refreshTick={refreshTick}
                initialPath={navState.intent?.filePath}
                intentTick={navState.tick}
                onAddServer={() => openServers('create')}
                onRetry={triggerRefresh}
                onResetHostKey={activeResetHostKey}
                onOpenTerminal={(cwd) => openHostTerminal(activeServerId, cwd)}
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
              onOpenCreateContainer={() => setCreateOpen(true)}
              onOpenFilePath={(path) => navigateModule('files', { filePath: path })}
              onNotify={notify}
              onConfirm={confirm}
            />
          )}
        </ErrorBoundary>
        </div>

        {termEverOpened && (
          <Suspense fallback={null}>
            <HostTerminalDrawer
              open={termDrawerOpen}
              activeServerId={activeServerId}
              servers={servers}
              openRequest={termOpenReq}
              onClose={() => setTermDrawerOpen(false)}
              onOpenServers={() => openServers('create')}
              onSessionCountChange={setTermSessionCount}
              onOpenFilePath={(path) => navigateModule('files', { filePath: path })}
              onNotify={notify}
              onConfirm={confirm}
            />
          </Suspense>
        )}
        </div>
      </div>

      <ServerModal
        open={serverModalOpen}
        initialMode={serverModalMode}
        servers={servers}
        onClose={() => setServerModalOpen(false)}
        onChanged={(selectId) => void loadServers(selectId)}
        onConfirm={confirm}
      />

      <AboutModal
        open={aboutOpen}
        initialTab={settingsTab}
        showFps={showFps}
        onToggleShowFps={setShowFps}
        onClose={() => setAboutOpen(false)}
        onNotify={notify}
        onConfirm={confirm}
        onAIChanged={() => setAiTick((t) => t + 1)}
      />

      <CreateContainerModal
        open={createOpen}
        serverId={activeServerId}
        onClose={() => setCreateOpen(false)}
        onCreated={handleContainerCreated}
      />

      <CommandPalette
        open={paletteOpen}
        connected={connected}
        activeServerId={activeServerId}
        servers={servers}
        containers={effectiveContainers}
        onClose={() => setPaletteOpen(false)}
        onNavigateModule={navigateModule}
        onSelectServer={setActiveServerId}
        onOpenContainer={openContainer}
        onOpenServersModal={() => openServers('manage')}
        onOpenCreateContainer={() => setCreateOpen(true)}
        onOpenSettings={openSettings}
        onToggleHostTerminal={toggleHostTerminal}
      />

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />

      {toast && (
        <SwipeToast
          key={toast.id}
          ok={toast.ok}
          text={toast.text}
          onDismiss={() => setToast(null)}
        />
      )}
    </div>
  );
}
