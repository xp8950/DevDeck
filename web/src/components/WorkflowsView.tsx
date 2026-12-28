import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  FolderGit2,
  GitBranch,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  TrendingUp,
  Workflow,
} from 'lucide-react';
import { isAbortError } from '../aiStream';
import { ApiError, api } from '../api';
import { useSlidingTabIndicator } from '../hooks/useSlidingTabIndicator';
import type {
  AIAnalysis,
  ConfirmFn,
  ErrorCluster,
  GitWorktree,
  NotifyFn,
  ReleaseSnapshot,
  ServerView,
  WorkflowItem,
  WorkflowRun,
  WorkflowRunDetail,
} from '../types';
import { copyWithNotify, errorMessage, formatDateTime } from '../utils';
import {
  DEFAULT_TAIL_LINES,
  SINCE_LABELS,
  describeSnapshotAlignment,
  extractClusterSourceRefs,
  filterClustersForView,
  formatAutoIntervalShort,
  formatRunParamsLabel,
  type ClusterDiffMode,
  type ClusterSevFilter,
} from '../workflowDef';
import AIAnalysisPanel from './AIAnalysisPanel';
import BackdropLayer from './BackdropLayer';
import Badge from './Badge';
import CopyIconButton from './CopyIconButton';
import EmptyState from './EmptyState';
import InlineAlert from './InlineAlert';
import SearchInput from './SearchInput';
import SegmentedControl from './SegmentedControl';
import Select from './Select';
import SourcePreviewModal, { type SourcePreviewTarget } from './SourcePreviewModal';
import WorkflowModal from './WorkflowModal';
import { AnimatedList, AnimatedListItem } from './fx/AnimatedList';
import LatticeLoader from './fx/LatticeLoader';
import SpecularButton from './fx/SpecularButton';
import StatusMark, { type StatusMarkStatus } from './fx/StatusMark';
import TopProgressBar from './fx/TopProgressBar';
import { useFxLevel } from './fx/useFxLevel';

interface Props {
  servers: ServerView[];
  activeServerId: string;
  refreshTick: number;
  aiTick?: number;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
  onOpenAISettings: () => void;
}

type SubTab = 'runs' | 'clusters' | 'snapshots' | 'ai';
type ListFilter = 'all' | 'unbound' | 'write';
type ClusterSev = ClusterSevFilter;

function normalizeWinPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function statusBadgeTone(
  status?: string,
): 'accent' | 'success' | 'danger' | 'warning' | 'neutral' {
  switch (status) {
    case 'running':
      return 'accent';
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'danger';
    case 'canceled':
    case 'interrupted':
      return 'warning';
    case 'skipped':
    default:
      return 'neutral';
  }
}

function stepStatusToMark(status?: string): StatusMarkStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'succeeded':
      return 'done';
    case 'canceled':
    case 'interrupted':
    case 'skipped':
      return 'cancelled';
    case 'failed':
      return 'failed';
    default:
      return 'pending';
  }
}

function statusStyle(status?: string): { label: string; dot: string } {
  switch (status) {
    case 'running':
      return { label: '运行中', dot: 'bg-accent dv-pulse' };
    case 'succeeded':
      return { label: '成功', dot: 'bg-success' };
    case 'failed':
      return { label: '失败', dot: 'bg-danger' };
    case 'canceled':
      return { label: '已取消', dot: 'bg-warning' };
    case 'interrupted':
      return { label: '已中断', dot: 'bg-warning' };
    case 'skipped':
      return { label: '已跳过', dot: 'bg-line-strong' };
    default:
      return { label: '未运行', dot: 'bg-line-strong' };
  }
}

function diffBadge(diff?: string): { label: string; tone: 'danger' | 'warning' | 'success' } | null {
  switch (diff) {
    case 'new':
      return { label: '新增', tone: 'danger' };
    case 'continuing':
      return { label: '持续', tone: 'warning' };
    case 'resolved':
      return { label: '已恢复', tone: 'success' };
    default:
      return null;
  }
}

function severityLabel(sev: string): string {
  switch (sev) {
    case 'ERR':
      return '错误';
    case 'WARN':
      return '警告';
    case 'INFO':
      return '信息';
    case 'DEBUG':
      return '调试';
    default:
      return sev;
  }
}

function severityBadgeTone(sev: string): 'danger' | 'warning' | 'neutral' {
  switch (sev) {
    case 'ERR':
      return 'danger';
    case 'WARN':
      return 'warning';
    default:
      return 'neutral';
  }
}

function formatDuration(start?: string, end?: string): string {
  if (!start || !end) return '';
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

function formatWritePreview(wf: WorkflowItem): string {
  const lines: string[] = [];
  for (const s of wf.definition.steps) {
    if (s.type === 'local_cmd') {
      const cmd = [s.program ?? '', ...(s.args ?? [])].join(' ').trim();
      lines.push(`- [本地] ${s.name}: ${cmd.slice(0, 140)}`);
    } else if (s.type === 'ssh_cmd') {
      lines.push(`- [SSH] ${s.name}: ${(s.command ?? '').trim().slice(0, 140)}`);
    }
  }
  return lines.join('\n');
}

function splitFirstLine(text: string): { head: string; rest: string } {
  const idx = text.indexOf('\n');
  if (idx < 0) return { head: text.trim(), rest: '' };
  return { head: text.slice(0, idx).trim(), rest: text.slice(idx + 1).trim() };
}

function clusterHeadline(c: ErrorCluster): string {
  return c.logger && c.template.startsWith(`${c.logger} | `)
    ? c.template.slice(c.logger.length + 3)
    : c.template;
}

export default function WorkflowsView({
  servers,
  activeServerId,
  refreshTick,
  aiTick = 0,
  onNotify,
  onConfirm,
  onOpenAISettings,
}: Props) {
  const { enabled: fxEnabled } = useFxLevel();
  const [workflows, setWorkflows] = useState<WorkflowItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listQuery, setListQuery] = useState('');
  const [listFilter, setListFilter] = useState<ListFilter>('all');
  const [onlyCurrentHost, setOnlyCurrentHost] = useState(false);
  const [subTab, setSubTab] = useState<SubTab>('runs');
  const [loadingList, setLoadingList] = useState(false);

  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<WorkflowRunDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [tailOverride, setTailOverride] = useState('');
  const [sinceOverride, setSinceOverride] = useState('');
  const [expandedDiffIds, setExpandedDiffIds] = useState<Record<string, boolean>>({});

  const [clusterQuery, setClusterQuery] = useState('');
  const deferredQuery = useDeferredValue(clusterQuery);
  const [clusterSev, setClusterSev] = useState<ClusterSev>('ALL');
  const [clusterDiffMode, setClusterDiffMode] = useState<ClusterDiffMode>('active');
  const [searchResults, setSearchResults] = useState<ErrorCluster[]>([]);
  const [searchingClusters, setSearchingClusters] = useState(false);
  const [searchError, setSearchError] = useState('');

  const [analyses, setAnalyses] = useState<AIAnalysis[]>([]);
  const [analysesError, setAnalysesError] = useState('');
  const [activeAnalysisId, setActiveAnalysisId] = useState<string | null>(null);
  const [analyzingTarget, setAnalyzingTarget] = useState<string | null>(null);
  const [deletingAnalysis, setDeletingAnalysis] = useState(false);
  const [deletingRunId, setDeletingRunId] = useState<string | null>(null);
  const [pendingChatPrompt, setPendingChatPrompt] = useState('');
  const [streamingReply, setStreamingReply] = useState('');
  const [streamingModel, setStreamingModel] = useState('');
  const [streamingSteps, setStreamingSteps] = useState<import('../types').AIToolStep[]>([]);
  const [reconcilingStop, setReconcilingStop] = useState(false);
  const [aiChatError, setAiChatError] = useState('');
  const [aiBadge, setAiBadge] = useState<{ active: boolean; label: string }>({
    active: false,
    label: '配置 AI',
  });

  useEffect(() => {
    let cancelled = false;
    api
      .getAIWorkspace()
      .then((ws) => {
        if (cancelled) return;
        const provider =
          ws.providers.find((p) => p.id === ws.activeProviderId) ?? ws.providers[0];
        const modelId =
          (provider?.id === ws.activeProviderId && ws.activeModelId) ||
          provider?.models?.[0]?.id ||
          '';
        const hasCred = Boolean(provider && (provider.hasApiKey || provider.presetKey === 'custom'));
        if (provider && provider.baseUrl.trim() && hasCred && modelId) {
          setAiBadge({ active: true, label: modelId });
        } else {
          setAiBadge({ active: false, label: '配置 AI' });
        }
      })
      .catch(() => {
        // 忽略后台拉取异常，保留默认入口。
      });
    return () => {
      cancelled = true;
    };
  }, [aiTick, refreshTick]);

  const [snapshots, setSnapshots] = useState<ReleaseSnapshot[]>([]);
  const [worktreesOpen, setWorktreesOpen] = useState(false);
  const [worktrees, setWorktrees] = useState<GitWorktree[]>([]);
  const [wtBranch, setWtBranch] = useState('');
  const [wtLoading, setWtLoading] = useState(false);
  const [wtMutating, setWtMutating] = useState(false);
  const [wtError, setWtError] = useState('');

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<WorkflowItem | null>(null);
  const [sourceTarget, setSourceTarget] = useState<SourcePreviewTarget | null>(null);
  const [triggering, setTriggering] = useState(false);
  const [canceling, setCanceling] = useState(false);

  const wfReqRef = useRef(0);
  const runsReqRef = useRef(0);
  const detailReqRef = useRef(0);
  const searchReqRef = useRef(0);
  const analysesReqRef = useRef(0);
  const analyzeReqRef = useRef(0);
  const aiAbortRef = useRef<AbortController | null>(null);
  const lastAIActionRef = useRef<(() => void) | null>(null);
  const streamBufRef = useRef('');
  const streamingAnalysisIdRef = useRef('');
  const streamRafRef = useRef(0);
  const syncStopTimerRef = useRef(0);
  const wtReqRef = useRef(0);
  const mainScrollRef = useRef<HTMLDivElement>(null);
  const selectedIdRef = useRef<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(null);
  const loadedRunIdRef = useRef<string | null>(null);
  const prevRefreshTickRef = useRef(refreshTick);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    selectedRunIdRef.current = selectedRunId;
  }, [selectedRunId]);

  const abortInFlightAI = useCallback(() => {
    if (streamRafRef.current) {
      window.cancelAnimationFrame(streamRafRef.current);
      streamRafRef.current = 0;
    }
    if (syncStopTimerRef.current) {
      window.clearTimeout(syncStopTimerRef.current);
      syncStopTimerRef.current = 0;
    }
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
    streamBufRef.current = '';
    streamingAnalysisIdRef.current = '';
    setReconcilingStop(false);
  }, []);

  useEffect(() => {
    return () => abortInFlightAI();
  }, [abortInFlightAI]);

  const serverNameMap = useMemo(() => {
    const m = new Map<string, string>([['local', '本机 Docker']]);
    for (const s of servers) m.set(s.id, s.name);
    return m;
  }, [servers]);

  const resolveHost = useCallback(
    (serverId: string): { label: string; rawId?: string; tone: 'bound' | 'unbound' | 'missing' } => {
      if (!serverId) return { label: '未绑定主机', tone: 'unbound' };
      const name = serverNameMap.get(serverId);
      if (name) return { label: name, tone: 'bound' };
      return { label: '已删除主机', rawId: serverId, tone: 'missing' };
    },
    [serverNameMap],
  );

  const scopedWorkflows = useMemo(
    () => (onlyCurrentHost ? workflows.filter((w) => w.serverId === activeServerId) : workflows),
    [workflows, onlyCurrentHost, activeServerId],
  );

  const listCounts = useMemo(() => {
    let unbound = 0;
    let write = 0;
    for (const w of scopedWorkflows) {
      if (!w.serverId) unbound++;
      if (w.hasWriteSteps) write++;
    }
    return { all: scopedWorkflows.length, unbound, write };
  }, [scopedWorkflows]);

  const showListSearch = workflows.length > 2 || listQuery.trim().length > 0;
  const filterTabs = useMemo(() => {
    const items: Array<readonly [ListFilter, string, number]> = [['all', '全部', listCounts.all]];
    if (listCounts.unbound > 0 || listFilter === 'unbound') {
      items.push(['unbound', '未绑定', listCounts.unbound]);
    }
    if (listCounts.write > 0 || listFilter === 'write') {
      items.push(['write', '写操作', listCounts.write]);
    }
    return items;
  }, [listCounts.all, listCounts.unbound, listCounts.write, listFilter]);
  const showListFilters = filterTabs.length > 1;

  const visibleWorkflows = useMemo(() => {
    const q = listQuery.trim().toLowerCase();
    return scopedWorkflows.filter((w) => {
      if (listFilter === 'unbound' && w.serverId) return false;
      if (listFilter === 'write' && !w.hasWriteSteps) return false;
      if (!q) return true;
      return (
        w.name.toLowerCase().includes(q) ||
        w.containerName.toLowerCase().includes(q) ||
        w.repoPath.toLowerCase().includes(q)
      );
    });
  }, [scopedWorkflows, listFilter, listQuery]);

  const selectedWf = useMemo(
    () => workflows.find((w) => w.id === selectedId) ?? null,
    [workflows, selectedId],
  );
  const selectedWfIdx = useMemo(
    () => visibleWorkflows.findIndex((w) => w.id === selectedId),
    [visibleWorkflows, selectedId],
  );

  const loadWorkflows = useCallback(
    async (opts?: { silent?: boolean }) => {
      const silent = Boolean(opts?.silent);
      const reqId = ++wfReqRef.current;
      if (!silent) setLoadingList(true);
      try {
        const list = await api.listWorkflows();
        if (reqId !== wfReqRef.current) return;
        setWorkflows(list);
        setSelectedId((cur) => (cur && list.some((w) => w.id === cur) ? cur : list[0]?.id ?? null));
      } catch (e) {
        if (reqId === wfReqRef.current && !silent) {
          onNotify(false, errorMessage(e, '加载工作流失败'));
        }
      } finally {
        if (reqId === wfReqRef.current && !silent) setLoadingList(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    void loadWorkflows();
  }, [loadWorkflows, refreshTick]);

  const loadRunsAndSnapshots = useCallback(
    async (wfId: string) => {
      const reqId = ++runsReqRef.current;
      try {
        const [rList, sList] = await Promise.all([
          api.listWorkflowRuns(wfId),
          api.listSnapshots(wfId),
        ]);
        if (reqId !== runsReqRef.current || selectedIdRef.current !== wfId) return;
        setRuns(rList);
        setSnapshots(sList);
        setSelectedRunId((cur) =>
          cur && (rList.some((r) => r.id === cur) || loadedRunIdRef.current === cur)
            ? cur
            : rList[0]?.id ?? null,
        );
      } catch (e) {
        if (reqId === runsReqRef.current && selectedIdRef.current === wfId) {
          onNotify(false, errorMessage(e, '加载运行记录失败'));
        }
      }
    },
    [onNotify],
  );

  // 切换工作流时彻底重置筛选、覆盖参数、分析与进行中状态。
  useEffect(() => {
    runsReqRef.current++;
    detailReqRef.current++;
    searchReqRef.current++;
    analysesReqRef.current++;
    analyzeReqRef.current++;
    lastAIActionRef.current = null;
    abortInFlightAI();
    wtReqRef.current++;
    loadedRunIdRef.current = null;
    setRuns([]);
    setSnapshots([]);
    setSelectedRunId(null);
    setRunDetail(null);
    setDetailError('');
    setTailOverride('');
    setSinceOverride('');
    setExpandedDiffIds({});
    setClusterQuery('');
    setClusterSev('ALL');
    setClusterDiffMode('active');
    setSearchResults([]);
    setSearchError('');
    setAnalyses([]);
    setAnalysesError('');
    setActiveAnalysisId(null);
    setAnalyzingTarget(null);
    setPendingChatPrompt('');
    setStreamingReply('');
    setStreamingModel('');
    setStreamingSteps([]);
    setDeletingAnalysis(false);
    setDeletingRunId(null);
    setWorktreesOpen(false);
    setWorktrees([]);
    setWtBranch('');
    setWtError('');
    setWtLoading(false);
    setTriggering(false);
    setCanceling(false);
    setWtMutating(false);
    setSourceTarget(null);
    if (!selectedId) return;
    void loadRunsAndSnapshots(selectedId);
  }, [selectedId, loadRunsAndSnapshots]);

  useEffect(() => {
    mainScrollRef.current?.scrollTo({ top: 0 });
  }, [subTab, selectedId]);

  const loadRunDetail = useCallback(async (runId: string) => {
    const reqId = ++detailReqRef.current;
    setDetailLoading(true);
    try {
      const detail = await api.getWorkflowRun(runId);
      if (reqId === detailReqRef.current && selectedRunIdRef.current === runId) {
        loadedRunIdRef.current = detail.run.id;
        setRunDetail(detail);
        setDetailError('');
      }
    } catch (e) {
      if (reqId === detailReqRef.current && selectedRunIdRef.current === runId) {
        loadedRunIdRef.current = null;
        setDetailError(errorMessage(e, '加载运行详情失败'));
      }
    } finally {
      if (reqId === detailReqRef.current) {
        setDetailLoading(false);
      }
    }
  }, []);

  const loadRunAnalyses = useCallback(async (runId: string) => {
    const reqId = ++analysesReqRef.current;
    try {
      const list = await api.listRunAnalyses(runId);
      if (reqId !== analysesReqRef.current || selectedRunIdRef.current !== runId) return;
      setAnalyses(list);
      setAnalysesError('');
      setActiveAnalysisId((cur) => {
        if (cur === '__pending_new__' && aiAbortRef.current !== null) return cur;
        return cur && list.some((a) => a.id === cur) ? cur : list[0]?.id ?? null;
      });
    } catch (e) {
      if (reqId !== analysesReqRef.current || selectedRunIdRef.current !== runId) return;
      setAnalyses([]);
      setActiveAnalysisId(null);
      setAnalysesError(errorMessage(e, '加载 AI 诊断记录失败'));
    }
  }, []);

  useEffect(() => {
    analyzeReqRef.current++;
    lastAIActionRef.current = null;
    abortInFlightAI();
    detailReqRef.current++;
    analysesReqRef.current++;
    loadedRunIdRef.current = null;
    setAnalyzingTarget(null);
    setPendingChatPrompt('');
    setStreamingReply('');
    setStreamingModel('');
    setStreamingSteps([]);
    setAiChatError('');
    setDetailError('');
    setAnalysesError('');
    setExpandedDiffIds({});
    setClusterDiffMode('active');
    setAnalyses([]);
    setActiveAnalysisId(null);
    if (!selectedRunId) {
      setRunDetail(null);
      setDetailLoading(false);
      return;
    }
    void loadRunDetail(selectedRunId);
    void loadRunAnalyses(selectedRunId);
  }, [selectedRunId, loadRunDetail, loadRunAnalyses]);

  const activeRun = useMemo(() => runs.find((r) => r.status === 'running') ?? null, [runs]);
  const isRunning = activeRun !== null;
  const prevActiveRunIdRef = useRef<string | null>(null);

  // 运行态结束（running -> null）时补拉一次最终详情与分析记录，防止列表先变成功而右侧步骤详情滞留在 running。
  useEffect(() => {
    const prevRunId = prevActiveRunIdRef.current;
    const curRunId = activeRun?.id ?? null;
    prevActiveRunIdRef.current = curRunId;
    if (prevRunId && !curRunId && selectedId && (!selectedRunId || selectedRunId === prevRunId)) {
      void loadRunDetail(prevRunId);
      void loadRunAnalyses(prevRunId);
    }
  }, [activeRun?.id, selectedId, selectedRunId, loadRunDetail, loadRunAnalyses]);

  // 当前工作流存在运行中任务时，进行非重叠轮询；页面隐藏时暂停。
  useEffect(() => {
    if (!isRunning || !selectedId) return;
    const pollRunId = activeRun?.id ?? null;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      const tasks: Promise<unknown>[] = [
        loadRunsAndSnapshots(selectedId),
        loadWorkflows({ silent: true }),
      ];
      if (pollRunId && (!selectedRunId || selectedRunId === pollRunId)) {
        tasks.push(loadRunDetail(pollRunId));
      }
      Promise.allSettled(tasks).finally(() => {
        inFlight = false;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, selectedId, selectedRunId, activeRun?.id, loadRunDetail, loadRunsAndSnapshots, loadWorkflows]);

  // 存在开启了后台自动巡检的工作流时，前台可见期间每 20s 静默同步最新巡检记录。
  const hasAnyAutoWorkflow = useMemo(
    () => workflows.some((w) => (w.autoIntervalMin ?? w.definition.autoIntervalMin ?? 0) >= 5),
    [workflows],
  );
  useEffect(() => {
    if (!hasAnyAutoWorkflow || isRunning) return;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      const tasks: Promise<unknown>[] = [loadWorkflows({ silent: true })];
      if (selectedIdRef.current) {
        tasks.push(loadRunsAndSnapshots(selectedIdRef.current));
      }
      Promise.allSettled(tasks).finally(() => {
        inFlight = false;
      });
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [hasAnyAutoWorkflow, isRunning, loadWorkflows, loadRunsAndSnapshots]);

  // 仅在输入查询词时触发跨运行 FTS5 / 中文子串搜索。
  useEffect(() => {
    const q = deferredQuery.trim();
    if (subTab !== 'clusters' || !selectedId || !q) {
      searchReqRef.current++;
      setSearchResults([]);
      setSearchError('');
      setSearchingClusters(false);
      return;
    }
    const targetWfId = selectedId;
    const reqId = ++searchReqRef.current;
    setSearchingClusters(true);
    setSearchError('');
    api
      .searchClusters({
        q,
        severity: clusterSev,
        workflowId: targetWfId,
      })
      .then((list) => {
        if (reqId === searchReqRef.current && selectedIdRef.current === targetWfId) {
          setSearchResults(list);
        }
      })
      .catch((e) => {
        if (reqId === searchReqRef.current && selectedIdRef.current === targetWfId) {
          setSearchResults([]);
          setSearchError(errorMessage(e, '跨运行检索失败'));
        }
      })
      .finally(() => {
        if (reqId === searchReqRef.current) setSearchingClusters(false);
      });
  }, [subTab, selectedId, deferredQuery, clusterSev]);

  const loadWorktrees = useCallback(async () => {
    if (!selectedWf?.repoPath) {
      setWorktrees([]);
      return;
    }
    const targetWfId = selectedWf.id;
    const reqId = ++wtReqRef.current;
    setWtLoading(true);
    setWtError('');
    try {
      const list = await api.listWorktrees(selectedWf.repoPath);
      if (reqId === wtReqRef.current && selectedIdRef.current === targetWfId) {
        setWorktrees(list);
      }
    } catch (e) {
      if (reqId === wtReqRef.current && selectedIdRef.current === targetWfId) {
        setWtError(errorMessage(e));
      }
    } finally {
      if (reqId === wtReqRef.current) setWtLoading(false);
    }
  }, [selectedWf?.id, selectedWf?.repoPath]);

  useEffect(() => {
    if (subTab === 'snapshots' && worktreesOpen) {
      void loadWorktrees();
    }
  }, [subTab, worktreesOpen, loadWorktrees]);

  // 手动点击顶部「刷新」时仅执行软刷新，保留当前选中运行与筛选条件。
  useEffect(() => {
    if (prevRefreshTickRef.current === refreshTick) return;
    prevRefreshTickRef.current = refreshTick;
    if (selectedId) {
      void loadRunsAndSnapshots(selectedId);
    }
    if (selectedRunId) {
      void loadRunDetail(selectedRunId);
      void loadRunAnalyses(selectedRunId);
    }
    if (subTab === 'snapshots' && worktreesOpen && selectedWf?.repoPath) {
      void loadWorktrees();
    }
  }, [refreshTick, selectedId, selectedRunId, subTab, worktreesOpen, selectedWf?.repoPath, loadRunsAndSnapshots, loadRunDetail, loadRunAnalyses, loadWorktrees]);

  const handleRun = async () => {
    if (!selectedWf) return;
    const targetWf = selectedWf;
    let confirmWrite = false;
    if (targetWf.hasWriteSteps) {
      const preview = formatWritePreview(targetWf);
      const ok = await onConfirm(
        '确认执行写操作',
        `「${targetWf.name}」包含以下写操作步骤：\n${preview}\n\n确认继续执行吗？`,
        { confirmLabel: '确认执行', danger: true },
      );
      if (!ok || selectedIdRef.current !== targetWf.id) return;
      confirmWrite = true;
    }
    const tail = tailOverride ? Number(tailOverride) : undefined;
    const since = sinceOverride || undefined;
    setTriggering(true);
    try {
      const run = await api.startWorkflowRun(targetWf.id, { tail, since, confirmWrite });
      onNotify(true, '工作流已启动');
      if (selectedIdRef.current === targetWf.id) {
        setSubTab('runs');
        setSelectedRunId(run.id);
        await Promise.all([loadRunsAndSnapshots(targetWf.id), loadWorkflows()]);
      } else {
        await loadWorkflows();
      }
    } catch (e) {
      if (selectedIdRef.current === targetWf.id) onNotify(false, errorMessage(e));
    } finally {
      if (selectedIdRef.current === targetWf.id) setTriggering(false);
    }
  };

  const handleCancel = async () => {
    const targetWfId = selectedId;
    const targetId = activeRun?.id ?? (runDetail?.run.status === 'running' ? runDetail.run.id : null);
    if (!targetWfId || !targetId || canceling) return;
    setCanceling(true);
    try {
      await api.cancelWorkflowRun(targetId);
      onNotify(true, '已发送取消指令');
      if (selectedIdRef.current === targetWfId) {
        await Promise.all([loadRunsAndSnapshots(targetWfId), loadWorkflows()]);
        if (selectedRunIdRef.current === targetId) await loadRunDetail(targetId);
      }
    } catch (e) {
      if (selectedIdRef.current === targetWfId) onNotify(false, errorMessage(e));
    } finally {
      if (selectedIdRef.current === targetWfId) setCanceling(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedWf) return;
    const targetWf = selectedWf;
    const ok = await onConfirm('删除工作流', `确定删除「${targetWf.name}」及其所有历史记录吗？`, {
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok || selectedIdRef.current !== targetWf.id) return;
    try {
      await api.deleteWorkflow(targetWf.id);
      onNotify(true, '已删除工作流');
      if (selectedIdRef.current === targetWf.id) setSelectedId(null);
      await loadWorkflows();
    } catch (e) {
      if (selectedIdRef.current === targetWf.id) onNotify(false, errorMessage(e));
    }
  };

  const handleAddWorktree = async () => {
    if (!selectedWf?.repoPath) return;
    const targetWfId = selectedWf.id;
    const repoPath = selectedWf.repoPath;
    setWtMutating(true);
    setWtError('');
    try {
      await api.addWorktree({ repoPath, branch: wtBranch.trim() || undefined });
      if (selectedIdRef.current !== targetWfId) return;
      setWtBranch('');
      onNotify(true, '已创建 Worktree');
      await loadWorktrees();
    } catch (e) {
      if (selectedIdRef.current === targetWfId) setWtError(errorMessage(e));
    } finally {
      if (selectedIdRef.current === targetWfId) setWtMutating(false);
    }
  };

  const handleRemoveWorktree = async (wt: GitWorktree) => {
    if (!selectedWf?.repoPath) return;
    const targetWfId = selectedWf.id;
    const repoPath = selectedWf.repoPath;
    const ok = await onConfirm('移除 Worktree', `确定移除 ${wt.path} 吗？若存在未提交改动会自动拒绝。`, {
      confirmLabel: '移除',
      danger: true,
    });
    if (!ok || selectedIdRef.current !== targetWfId) return;
    setWtMutating(true);
    setWtError('');
    try {
      await api.removeWorktree({ repoPath, worktreePath: wt.path });
      if (selectedIdRef.current !== targetWfId) return;
      onNotify(true, '已移除 Worktree');
      await loadWorktrees();
    } catch (e) {
      if (selectedIdRef.current === targetWfId) setWtError(errorMessage(e));
    } finally {
      if (selectedIdRef.current === targetWfId) setWtMutating(false);
    }
  };

  const handleDeleteRun = async (run: WorkflowRun) => {
    if (!selectedWf || run.status === 'running' || deletingRunId) return;
    const targetWfId = selectedWf.id;
    const ok = await onConfirm(
      '删除运行记录',
      `确定删除 ${formatDateTime(run.startedAt)} 的这次运行记录吗？关联的日志聚类与 AI 对话将一并清理（被其他运行复用的 Git 快照会自动保留）。`,
      { confirmLabel: '删除记录', danger: true },
    );
    if (!ok || selectedIdRef.current !== targetWfId) return;
    setDeletingRunId(run.id);
    try {
      await api.deleteWorkflowRun(run.id);
      if (selectedIdRef.current !== targetWfId) return;
      const wasSelected = selectedRunIdRef.current === run.id;
      if (wasSelected) {
        analyzeReqRef.current++;
        abortInFlightAI();
        setAnalyzingTarget(null);
        setPendingChatPrompt('');
        setStreamingReply('');
        setStreamingModel('');
        setStreamingSteps([]);
        loadedRunIdRef.current = null;
        setSelectedRunId(null);
      }
      onNotify(true, '已删除该条运行记录');
      const tasks: Promise<unknown>[] = [loadRunsAndSnapshots(targetWfId), loadWorkflows()];
      if (!wasSelected && selectedRunIdRef.current) {
        tasks.push(loadRunDetail(selectedRunIdRef.current));
      }
      await Promise.all(tasks);
    } catch (e) {
      if (selectedIdRef.current === targetWfId) onNotify(false, errorMessage(e, '删除运行记录失败'));
    } finally {
      if (selectedIdRef.current === targetWfId) setDeletingRunId(null);
    }
  };

  const handleDeleteAnalysis = async (analysisId: string) => {
    const runId = runDetail?.run.id;
    if (!runId || deletingAnalysis || analyzingTarget !== null) return;
    const target = analyses.find((a) => a.id === analysisId);
    const ok = await onConfirm(
      '删除 AI 对话',
      `确定删除「${target?.promptSummary || '当前诊断会话'}」吗？`,
      { confirmLabel: '删除对话', danger: true },
    );
    if (!ok || selectedRunIdRef.current !== runId) return;
    setDeletingAnalysis(true);
    try {
      await api.deleteRunAnalysis(runId, analysisId);
      if (selectedRunIdRef.current !== runId) return;
      setAnalyses((prev) => prev.filter((a) => a.id !== analysisId));
      setActiveAnalysisId((cur) => (cur === analysisId ? null : cur));
      setAiChatError('');
      onNotify(true, '已删除该段 AI 对话');
    } catch (e) {
      if (selectedRunIdRef.current === runId) onNotify(false, errorMessage(e, '删除 AI 对话失败'));
    } finally {
      if (selectedRunIdRef.current === runId) setDeletingAnalysis(false);
    }
  };

  const handleClearAnalyses = async () => {
    const runId = runDetail?.run.id;
    if (!runId || analyses.length === 0 || deletingAnalysis || analyzingTarget !== null) return;
    const ok = await onConfirm(
      '清空本次 AI 对话',
      `确定清空本次运行保存的全部 ${analyses.length} 段 AI 对话吗？`,
      { confirmLabel: '全部清空', danger: true },
    );
    if (!ok || selectedRunIdRef.current !== runId) return;
    setDeletingAnalysis(true);
    try {
      await api.clearRunAnalyses(runId);
      if (selectedRunIdRef.current !== runId) return;
      setAnalyses([]);
      setActiveAnalysisId(null);
      setAiChatError('');
      onNotify(true, '已清空本次运行的 AI 对话');
    } catch (e) {
      if (selectedRunIdRef.current === runId) onNotify(false, errorMessage(e, '清空 AI 对话失败'));
    } finally {
      if (selectedRunIdRef.current === runId) setDeletingAnalysis(false);
    }
  };

  const isCrossRunSearch = Boolean(deferredQuery.trim());
  const activeRunClusters = useMemo(
    () => (runDetail?.clusters ?? []).filter((c) => c.diffStatus !== 'resolved'),
    [runDetail?.clusters],
  );
  const activeIssueCount = useMemo(
    () => activeRunClusters.filter((c) => c.severity === 'ERR' || c.severity === 'WARN').length,
    [activeRunClusters],
  );
  const displayClusters = isCrossRunSearch ? searchResults : runDetail?.clusters ?? [];

  const spikeCount = useMemo(
    () => (isCrossRunSearch ? 0 : activeRunClusters.filter((c) => c.isSpike).length),
    [isCrossRunSearch, activeRunClusters],
  );

  const filteredClusters = useMemo(
    () =>
      filterClustersForView(displayClusters, {
        isCrossRunSearch,
        sev: clusterSev,
        diffMode: clusterDiffMode,
      }),
    [displayClusters, isCrossRunSearch, clusterSev, clusterDiffMode],
  );

  const activeAnalysis = useMemo(
    () =>
      activeAnalysisId === '__pending_new__'
        ? null
        : analyses.find((a) => a.id === activeAnalysisId) ?? analyses[0] ?? null,
    [analyses, activeAnalysisId],
  );

  const scheduleStreamDelta = useCallback((delta: string) => {
    streamBufRef.current += delta;
    if (!streamRafRef.current) {
      streamRafRef.current = window.requestAnimationFrame(() => {
        streamRafRef.current = 0;
        setStreamingReply(streamBufRef.current);
      });
    }
  }, []);

  const handleStopAIStream = useCallback(() => {
    const runId = selectedRunIdRef.current;
    const partial = streamBufRef.current.trim();
    const preallocId = streamingAnalysisIdRef.current;
    const targetBeforeStop = analyzingTarget;
    const promptUsed = pendingChatPrompt;
    const modelUsed = streamingModel || aiBadge.label;
    const sessionBeforeStop = activeAnalysis;
    const completedSteps = streamingSteps.filter((s) => !s.running);

    const stopEpoch = ++analyzeReqRef.current;
    abortInFlightAI();
    setAnalyzingTarget(null);
    setPendingChatPrompt('');
    setStreamingReply('');
    setStreamingModel('');
    setStreamingSteps([]);

    if (!runId) return;
    if (!partial) {
      setActiveAnalysisId((cur) => (cur === '__pending_new__' ? analyses[0]?.id ?? null : cur));
      return;
    }

    const stoppedText = `${partial}\n\n*（已手动停止生成）*`;
    const nowIso = new Date().toISOString();
    const expectedId = sessionBeforeStop ? sessionBeforeStop.id : preallocId || `ai-pending-${Date.now()}`;
    const expectedMsgLen = sessionBeforeStop ? (sessionBeforeStop.messages?.length ?? 0) + (promptUsed ? 2 : 1) : 1;
    const clusterIdForNew =
      targetBeforeStop && !targetBeforeStop.startsWith('__') ? targetBeforeStop : undefined;

    if (sessionBeforeStop) {
      setAnalyses((prev) =>
        prev.map((a) =>
          a.id === sessionBeforeStop.id
            ? {
                ...a,
                resultMarkdown: stoppedText,
                messages: [
                  ...(a.messages ?? []),
                  ...(promptUsed ? [{ role: 'user' as const, content: promptUsed, createdAt: nowIso }] : []),
                  {
                    role: 'assistant' as const,
                    content: stoppedText,
                    model: modelUsed,
                    steps: completedSteps.length > 0 ? completedSteps : undefined,
                    createdAt: nowIso,
                  },
                ],
              }
            : a,
        ),
      );
    } else {
      const optimistic: AIAnalysis = {
        id: expectedId,
        workflowId: selectedIdRef.current ?? '',
        runId,
        clusterId: clusterIdForNew,
        providerFormat: 'openai',
        model: modelUsed,
        promptSummary: '已停止的诊断会话',
        resultMarkdown: stoppedText,
        messages: [
          ...(promptUsed ? [{ role: 'user' as const, content: promptUsed, createdAt: nowIso }] : []),
          {
            role: 'assistant' as const,
            content: stoppedText,
            model: modelUsed,
            steps: completedSteps.length > 0 ? completedSteps : undefined,
            createdAt: nowIso,
          },
        ],
        inputTokens: 0,
        outputTokens: 0,
        createdAt: nowIso,
      };
      setAnalyses((prev) => [optimistic, ...prev.filter((a) => a.id !== expectedId)]);
      setActiveAnalysisId(expectedId);
    }

    // 有界退避轮询直至后端 saveCtx 事务提交完毕，绑定 stopEpoch 防止用户立即发起新流时被旧对账覆盖。
    setReconcilingStop(true);
    const delays = [80, 220, 500, 1100];
    const pollReconcile = (attempt: number) => {
      syncStopTimerRef.current = window.setTimeout(async () => {
        syncStopTimerRef.current = 0;
        if (selectedRunIdRef.current !== runId || analyzeReqRef.current !== stopEpoch) {
          if (analyzeReqRef.current === stopEpoch) {
            setReconcilingStop(false);
          }
          return;
        }
        try {
          const list = await api.listRunAnalyses(runId);
          if (selectedRunIdRef.current !== runId || analyzeReqRef.current !== stopEpoch) return;
          const matched = sessionBeforeStop
            ? list.find((a) => a.id === sessionBeforeStop.id && (a.messages?.length ?? 0) >= expectedMsgLen)
            : preallocId
              ? list.find((a) => a.id === preallocId)
              : list[0];
          if (matched) {
            setAnalyses(list);
            setActiveAnalysisId(matched.id);
            setReconcilingStop(false);
            return;
          }
        } catch {
          // 忽略瞬时读取异常，继续退避重试
        }
        if (selectedRunIdRef.current !== runId || analyzeReqRef.current !== stopEpoch) return;
        if (attempt + 1 < delays.length) {
          pollReconcile(attempt + 1);
        } else {
          setReconcilingStop(false);
          void loadRunAnalyses(runId);
        }
      }, delays[attempt]);
    };
    pollReconcile(0);
  }, [
    analyzingTarget,
    pendingChatPrompt,
    streamingModel,
    streamingSteps,
    aiBadge.label,
    activeAnalysis,
    analyses,
    abortInFlightAI,
    loadRunAnalyses,
  ]);

  const handleAnalyze = async (clusterId?: string, forceNew = false) => {
    const runId = runDetail?.run.id;
    if (!runId || analyzingTarget !== null) return;
    if (!aiBadge.active) {
      onOpenAISettings();
      return;
    }
    lastAIActionRef.current = () => void handleAnalyze(clusterId, forceNew);
    if (clusterId && !forceNew) {
      const existingForCluster = analyses.find((a) => a.clusterId === clusterId);
      if (existingForCluster) {
        setAiChatError('');
        setActiveAnalysisId(existingForCluster.id);
        setSubTab('ai');
        return;
      }
    }
    const targetCluster = clusterId
      ? (runDetail?.clusters ?? []).find((c) => c.id === clusterId)
      : undefined;
    const optimisticPrompt = targetCluster
      ? `请分析这条日志聚类（×${targetCluster.count}）：${clusterHeadline(targetCluster)}`
      : '请结合本次运行的日志聚类与代码变更快照进行整体诊断解读';

    abortInFlightAI();
    const ctrl = new AbortController();
    aiAbortRef.current = ctrl;

    // 点击解读立即切换至专属 AI 对话页并开启 SSE 实时流式输出。
    setActiveAnalysisId('__pending_new__');
    setAiChatError('');
    setPendingChatPrompt(optimisticPrompt);
    setStreamingReply('');
    setStreamingModel(aiBadge.label);
    setStreamingSteps([]);
    setSubTab('ai');

    const reqId = ++analyzeReqRef.current;
    setAnalyzingTarget(clusterId ?? '__run__');
    try {
      const saved = await api.analyzeRunStream(runId, {
        clusterId,
        signal: ctrl.signal,
        onMeta: (m) => {
          if (reqId !== analyzeReqRef.current) return;
          if (m.analysisId) streamingAnalysisIdRef.current = m.analysisId;
          if (m.model) setStreamingModel(m.model);
        },
        onToolStep: (steps) => {
          if (reqId === analyzeReqRef.current) setStreamingSteps(steps);
        },
        onDelta: (delta) => {
          if (reqId === analyzeReqRef.current) scheduleStreamDelta(delta);
        },
      });
      if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId) return;
      setAnalyses((prev) => [saved, ...prev.filter((a) => a.id !== saved.id)]);
      setActiveAnalysisId(saved.id);
    } catch (e) {
      if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId || isAbortError(e)) return;
      const msg = errorMessage(e, 'AI 解读失败');
      setAiChatError(msg);
      setActiveAnalysisId((cur) => (cur === '__pending_new__' ? analyses[0]?.id ?? null : cur));
      if (e instanceof ApiError && e.status === 428) {
        onOpenAISettings();
      }
    } finally {
      if (reqId === analyzeReqRef.current) {
        if (streamRafRef.current) {
          window.cancelAnimationFrame(streamRafRef.current);
          streamRafRef.current = 0;
        }
        aiAbortRef.current = null;
        streamBufRef.current = '';
        streamingAnalysisIdRef.current = '';
        setAnalyzingTarget(null);
        setPendingChatPrompt('');
        setStreamingReply('');
        setStreamingModel('');
        setStreamingSteps([]);
      }
    }
  };

  const handleSendChatQuestion = async (question: string) => {
    const runId = runDetail?.run.id;
    const trimmed = question.trim();
    if (!runId || !trimmed || analyzingTarget !== null) return;
    if (!aiBadge.active) {
      onOpenAISettings();
      return;
    }
    lastAIActionRef.current = () => void handleSendChatQuestion(trimmed);

    abortInFlightAI();
    const ctrl = new AbortController();
    aiAbortRef.current = ctrl;

    setAiChatError('');
    setPendingChatPrompt(trimmed);
    setStreamingReply('');
    setStreamingModel(aiBadge.label);
    setStreamingSteps([]);
    setSubTab('ai');
    const reqId = ++analyzeReqRef.current;
    const currentSession =
      activeAnalysis && !activeAnalysis.id.startsWith('ai-pending-') ? activeAnalysis : null;

    setAnalyzingTarget('__chat__');
    try {
      if (currentSession) {
        const updated = await api.replyRunAnalysisStream(runId, currentSession.id, trimmed, {
          signal: ctrl.signal,
          onMeta: (m) => {
            if (reqId !== analyzeReqRef.current) return;
            if (m.model) setStreamingModel(m.model);
          },
          onToolStep: (steps) => {
            if (reqId === analyzeReqRef.current) setStreamingSteps(steps);
          },
          onDelta: (delta) => {
            if (reqId === analyzeReqRef.current) scheduleStreamDelta(delta);
          },
        });
        if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId) return;
        setAnalyses((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
        setActiveAnalysisId(updated.id);
      } else {
        setActiveAnalysisId('__pending_new__');
        const created = await api.analyzeRunStream(runId, {
          question: trimmed,
          signal: ctrl.signal,
          onMeta: (m) => {
            if (reqId !== analyzeReqRef.current) return;
            if (m.model) setStreamingModel(m.model);
          },
          onToolStep: (steps) => {
            if (reqId === analyzeReqRef.current) setStreamingSteps(steps);
          },
          onDelta: (delta) => {
            if (reqId === analyzeReqRef.current) scheduleStreamDelta(delta);
          },
        });
        if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId) return;
        setAnalyses((prev) => [created, ...prev.filter((a) => a.id !== created.id)]);
        setActiveAnalysisId(created.id);
      }
    } catch (e) {
      if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId || isAbortError(e)) return;
      const msg = errorMessage(e, '发送对话失败');
      setAiChatError(msg);
      setActiveAnalysisId((cur) => (cur === '__pending_new__' ? analyses[0]?.id ?? null : cur));
      if (e instanceof ApiError && e.status === 428) {
        onOpenAISettings();
      }
    } finally {
      if (reqId === analyzeReqRef.current) {
        if (streamRafRef.current) {
          window.cancelAnimationFrame(streamRafRef.current);
          streamRafRef.current = 0;
        }
        aiAbortRef.current = null;
        streamBufRef.current = '';
        streamingAnalysisIdRef.current = '';
        setAnalyzingTarget(null);
        setPendingChatPrompt('');
        setStreamingReply('');
        setStreamingModel('');
        setStreamingSteps([]);
      }
    }
  };

  const copyClusterReport = async (list?: ErrorCluster[]) => {
    const targetList = list ?? filteredClusters;
    const snap = !isCrossRunSearch ? runDetail?.snapshot : undefined;
    const snapAlign = describeSnapshotAlignment(snap);
    const scopeLine = isCrossRunSearch && !list
      ? `检索范围：跨历史运行 · 关键词「${deferredQuery.trim()}」`
      : `容器：${selectedWf?.containerName || '-'} | 采集：${formatRunParamsLabel(runDetail?.run.paramsJson)} | 状态：${statusStyle(runDetail?.run.status).label}`;
    const header = [
      `# DevDeck 排查报告：${selectedWf?.name ?? ''}`,
      snap
        ? `代码快照：${snap.branch} @ ${snap.headSha.slice(0, 7)}（${snapAlign.label} · 本地未提交 ${snap.dirtyCount} 处）`
        : '',
      scopeLine,
      '',
      '## 重点日志与报错聚类（已脱敏）',
    ]
      .filter(Boolean)
      .join('\n');
    const body = targetList
      .slice(0, 20)
      .map((c, i) => {
        const db = diffBadge(c.diffStatus);
        const diffPart = db ? ` · ${db.label}` : '';
        const spikePart = c.isSpike && typeof c.spikeRatio === 'number' && c.spikeRatio > 0 ? ` · 激增 ${c.spikeRatio}×` : '';
        return `${i + 1}. [${severityLabel(c.severity)} ×${c.count}${diffPart}${spikePart}] ${c.template}\n   Trace ID：${c.traceId || '-'} | Logger：${c.logger || '-'}\n   脱敏样本：${c.sampleRedacted.replace(/\n/g, '\n   ')}`;
      })
      .join('\n\n');
    await copyWithNotify(`${header}\n${body || '暂无匹配记录'}`, '已复制脱敏报告，可直接粘贴给 AI 排查', onNotify);
  };

  const openEditSelected = () => {
    if (!selectedWf) return;
    setEditing(selectedWf);
    setModalOpen(true);
  };

  const selectedHost = selectedWf ? resolveHost(selectedWf.serverId) : null;
  const needsHost = selectedWf
    ? selectedWf.definition.steps.some((s) => s.type === 'docker_log_collect' || s.type === 'ssh_cmd')
    : false;
  const runBlockedByHost = needsHost && selectedHost?.tone !== 'bound';
  const wfCollectStep = selectedWf?.definition.steps.find((s) => s.type === 'docker_log_collect');
  const wfDefaultTail = wfCollectStep?.tail && wfCollectStep.tail > 0 ? wfCollectStep.tail : DEFAULT_TAIL_LINES;
  const wfDefaultSince = wfCollectStep?.since?.trim() ?? '';
  const wfDefaultSinceLabel = wfDefaultSince ? (SINCE_LABELS[wfDefaultSince] ?? `近 ${wfDefaultSince}`) : '不限时间';
  const selectedAutoLabel = formatAutoIntervalShort(
    selectedWf?.autoIntervalMin ?? selectedWf?.definition.autoIntervalMin,
  );
  const resolvedCount = useMemo(
    () => (isCrossRunSearch ? 0 : (runDetail?.clusters ?? []).filter((c) => c.diffStatus === 'resolved').length),
    [isCrossRunSearch, runDetail?.clusters],
  );
  const clusterTabCount = isCrossRunSearch ? filteredClusters.length : activeRunClusters.length;
  const groupedSteps = useMemo(() => {
    const groups: { stepId: string; stepName: string; stepType: string; attempts: WorkflowRunDetail['steps'] }[] = [];
    const byId = new Map<string, number>();
    for (const sr of runDetail?.steps ?? []) {
      const idx = byId.get(sr.stepId);
      if (idx !== undefined) {
        groups[idx].attempts.push(sr);
      } else {
        byId.set(sr.stepId, groups.length);
        groups.push({
          stepId: sr.stepId,
          stepName: sr.stepName || sr.stepId,
          stepType: sr.stepType,
          attempts: [sr],
        });
      }
    }
    return groups;
  }, [runDetail?.steps]);

  const previewClusters = useMemo(() => activeRunClusters.slice(0, 3), [activeRunClusters]);
  const currentSnapAlign = useMemo(
    () => describeSnapshotAlignment(runDetail?.snapshot),
    [runDetail?.snapshot],
  );

  const {
    containerRef: listTabsRef,
    setTabRef: setListTabRef,
    indicator: listTabIndicator,
    animate: animateListTabs,
  } = useSlidingTabIndicator<ListFilter>(listFilter, [
    showListFilters,
    listCounts.all,
    listCounts.unbound,
    listCounts.write,
  ]);

  const {
    containerRef: detailTabsRef,
    setTabRef: setDetailTabRef,
    indicator: detailTabIndicator,
    animate: animateDetailTabs,
  } = useSlidingTabIndicator<SubTab>(subTab, [
    selectedId,
    runs.length,
    clusterTabCount,
    snapshots.length,
    analyses.length,
    isCrossRunSearch,
  ]);

  return (
    <div className="flex h-full overflow-hidden">
      {/* 左侧工作流边栏（宽屏 304px，窄屏自适应缩宽防挤压） */}
      <aside className="flex w-[244px] shrink-0 flex-col border-r border-line bg-surface-2 xl:w-[292px]">
        <div className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-line bg-surface px-3">
          {showListSearch ? (
            <SearchInput
              compact
              value={listQuery}
              onChange={setListQuery}
              placeholder="搜索工作流或容器…"
              ariaLabel="搜索工作流或容器"
              className="min-w-0 flex-1"
              inputClassName="bg-surface-2 focus:bg-surface"
            />
          ) : (
            <span className="min-w-0 truncate px-1 text-xs font-semibold text-fg-2">
              工作流 <span className="font-mono-code font-semibold text-fg-3">({scopedWorkflows.length})</span>
            </span>
          )}
          <button
            type="button"
            aria-pressed={onlyCurrentHost}
            onClick={() => setOnlyCurrentHost((v) => !v)}
            title={
              onlyCurrentHost
                ? `当前仅显示「${resolveHost(activeServerId).label}」的工作流，点击显示全部主机`
                : `仅显示当前主机「${resolveHost(activeServerId).label}」绑定的工作流`
            }
            className={`inline-flex h-7 shrink-0 items-center rounded-sm border px-2 text-xs font-medium transition ${
              onlyCurrentHost
                ? 'border-accent-border bg-accent-soft text-accent-fg dv-soft-accent-hover'
                : 'border-line bg-surface-2 text-fg-2 hover:border-accent-border hover:bg-surface hover:text-accent-fg'
            }`}
          >
            仅当前主机
          </button>
          <button
            type="button"
            onClick={() => {
              setEditing(null);
              setModalOpen(true);
            }}
            title="新建工作流"
            aria-label="新建工作流"
            className="dv-btn-primary h-7 w-7 shrink-0 px-0"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {showListFilters && (
          <div
            ref={listTabsRef}
            role="tablist"
            aria-label="工作流筛选"
            className="relative flex items-center gap-4 border-b border-line bg-surface px-3 pt-1.5 text-xs font-semibold"
          >
            {filterTabs.map(([key, label, n]) => {
              const active = listFilter === key;
              return (
                <button
                  key={key}
                  ref={setListTabRef(key)}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setListFilter(key)}
                  className={`relative inline-flex items-center pb-2 transition ${
                    active ? 'text-accent-fg' : 'text-fg-3 hover:text-fg'
                  }`}
                >
                  <span>{label}</span>
                  <span
                    className={`tabular-nums ml-1 inline-flex h-[18px] items-center rounded-sm px-1.5 text-caption leading-none ${
                      active ? 'bg-accent-soft text-accent-fg' : 'bg-sunken text-fg-3'
                    }`}
                  >
                    {n}
                  </span>
                </button>
              );
            })}
            {listTabIndicator.ready && (
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-accent ${
                  animateListTabs ? 'transition-[transform,width] duration-200 ease-[var(--ease-out)]' : ''
                }`}
                style={{
                  width: `${listTabIndicator.width}px`,
                  transform: `translate3d(${listTabIndicator.left}px, 0, 0)`,
                }}
              />
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {loadingList && workflows.length === 0 ? (
            <div className="flex h-36 items-center justify-center gap-2 text-xs text-fg-3">
              <LatticeLoader />
              <span>加载中…</span>
            </div>
          ) : visibleWorkflows.length === 0 ? (
            <div className="p-6 text-center text-xs text-fg-3">
              {workflows.length === 0
                ? '暂无工作流'
                : onlyCurrentHost && scopedWorkflows.length === 0
                  ? '当前主机暂无绑定工作流'
                  : '无匹配工作流'}
            </div>
          ) : (
            <AnimatedList
              activeIndex={selectedWfIdx}
              indicatorClassName="rounded-md bg-surface shadow-xs ring-1 ring-inset ring-accent-border"
              className="space-y-1"
            >
              {visibleWorkflows.map((wf, wfIdx) => {
                const selected = wf.id === selectedId;
                const st = statusStyle(wf.lastRunStatus);
                const host = resolveHost(wf.serverId);
                const hasRun = Boolean(wf.lastRunAt);
                const errCnt = wf.lastRunErrCount ?? 0;
                const warnCnt = wf.lastRunWarnCount ?? 0;
                const clusterCnt = wf.lastRunClusterCount ?? 0;
                const autoShort = formatAutoIntervalShort(wf.autoIntervalMin ?? wf.definition.autoIntervalMin);
                return (
                  <AnimatedListItem key={wf.id} index={wfIdx}>
                    <button
                      type="button"
                      aria-current={selected ? 'true' : undefined}
                      onClick={() => setSelectedId(wf.id)}
                      className={`relative block w-full rounded-md px-3 py-2.5 text-left transition ${
                        selected
                          ? fxEnabled
                            ? 'bg-transparent'
                            : 'bg-surface shadow-xs ring-1 ring-inset ring-accent-border'
                          : 'hover:bg-surface/75'
                      }`}
                    >
                      {selected && <span className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-r bg-accent" />}
                      <div className="flex items-center gap-2">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${st.dot}`} />
                        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-fg">
                          {wf.name}
                        </span>
                        {autoShort && !wf.hasWriteSteps && (
                          <span title={`已开启后台自动巡检（每 ${autoShort}）`} className="shrink-0">
                            <Badge tone="accent" mono>
                              自动 {autoShort}
                            </Badge>
                          </span>
                        )}
                        {wf.hasWriteSteps && <Badge tone="danger">写</Badge>}
                      </div>
                      <div className="mt-1 truncate pl-4 text-xs text-fg-3">
                        <span className={host.tone === 'missing' ? 'text-danger-fg' : host.tone === 'unbound' ? 'text-warning-fg' : ''}>
                          {host.label}
                        </span>
                        {wf.containerName && (
                          <>
                            <span className="mx-1 text-fg-3">·</span>
                            <span className="font-mono-code">{wf.containerName}</span>
                          </>
                        )}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-4 text-xs">
                        {!hasRun ? (
                          <span className="text-fg-3">尚未运行</span>
                        ) : (
                          <>
                            {errCnt > 0 && (
                              <Badge tone="danger" mono>
                                ERR {errCnt}
                              </Badge>
                            )}
                            {warnCnt > 0 && (
                              <Badge tone="warning" mono>
                                WARN {warnCnt}
                              </Badge>
                            )}
                            {errCnt === 0 && warnCnt === 0 && (
                              <Badge tone="neutral" mono>
                                {clusterCnt > 0 ? `簇 ${clusterCnt}` : '无聚类'}
                              </Badge>
                            )}
                            <span className="font-mono-code text-fg-3">
                              {formatDateTime(wf.lastRunAt!).slice(5, 16)}
                            </span>
                          </>
                        )}
                      </div>
                    </button>
                  </AnimatedListItem>
                );
              })}
            </AnimatedList>
          )}
        </div>
      </aside>

      {/* 右侧详情面板 */}
      <main className="flex min-w-0 flex-1 flex-col bg-surface">
        {!selectedWf ? (
          <div className="relative flex h-full items-center justify-center overflow-hidden bg-bg p-8">
            <BackdropLayer />
            <div className="relative z-10 flex w-full justify-center">
              <EmptyState
                variant="stage"
                icon={<Workflow className="h-5 w-5" />}
                title={workflows.length === 0 ? '暂无工作流' : '请选择左侧工作流'}
                description="一键串联代码快照、日志采集、敏感信息脱敏与 AI 聚类解读。"
                tags={['日志采集', '聚类对比', 'AI 解读']}
                action={
                  <SpecularButton
                    type="button"
                    onClick={() => {
                      setEditing(null);
                      setModalOpen(true);
                    }}
                    className="h-8 px-4 text-xs"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>新建工作流</span>
                  </SpecularButton>
                }
              />
            </div>
          </div>
        ) : (
          <>
            <div className="dv-module-header shrink-0 border-b border-line bg-surface px-5 pt-3">
              <div className="flex flex-col gap-2.5 pb-2.5 2xl:flex-row 2xl:items-center 2xl:justify-between 2xl:gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="truncate text-base font-semibold tracking-tight text-fg">
                      {selectedWf.name}
                    </h1>
                    {selectedAutoLabel && !selectedWf.hasWriteSteps && (
                      <button
                        type="button"
                        onClick={openEditSelected}
                        title="点击调整自动巡检周期"
                        className="inline-flex h-[22px] items-center gap-1 rounded-sm border border-accent-border bg-accent-soft px-2 text-caption font-semibold leading-none text-accent-fg transition dv-soft-accent-hover"
                      >
                        <Clock className="h-3 w-3" />
                        <span>自动巡检 {selectedAutoLabel}</span>
                      </button>
                    )}
                    {selectedWf.hasWriteSteps && <Badge tone="danger">含写操作</Badge>}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-3">
                    <span className="shrink-0">
                      {selectedHost?.tone === 'unbound' ? (
                        <button
                          type="button"
                          onClick={openEditSelected}
                          className="font-medium text-accent-fg hover:underline"
                        >
                          未绑定主机 · 点击绑定
                        </button>
                      ) : selectedHost?.tone === 'missing' ? (
                        <button
                          type="button"
                          title={selectedHost.rawId ? `原主机 ID：${selectedHost.rawId}` : undefined}
                          onClick={openEditSelected}
                          className="font-medium text-danger-fg hover:underline"
                        >
                          {selectedHost.label} · 重新选择
                        </button>
                      ) : (
                        <span className="font-medium text-fg-2">{selectedHost?.label}</span>
                      )}
                    </span>
                    {selectedWf.containerName && (
                      <span className="font-mono-code min-w-0 truncate rounded-sm bg-sunken px-1.5 py-0.5 text-xs text-fg-2" title={selectedWf.containerName}>
                        {selectedWf.containerName}
                      </span>
                    )}
                    {selectedWf.repoPath && (
                      <span
                        className="inline-flex min-w-0 max-w-full items-center gap-1"
                        title={selectedWf.repoPath}
                      >
                        <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                        <span className="font-mono-code min-w-0 truncate text-xs text-fg-3">
                          {selectedWf.repoPath}
                        </span>
                      </span>
                    )}
                    {(selectedWf.targetRef || selectedWf.definition.targetRef) && (
                      <button
                        type="button"
                        onClick={openEditSelected}
                        title="当前工作流绑定的线上目标代码分支/Tag，点击可调整"
                        className="font-mono-code inline-flex h-5 items-center gap-1 rounded-sm border border-accent-border bg-accent-soft px-1.5 text-caption font-medium text-accent-fg transition dv-soft-accent-hover"
                      >
                        <GitBranch className="h-3 w-3" />
                        <span>{selectedWf.targetRef || selectedWf.definition.targetRef}</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-1.5">
                  <Select
                    size="xs"
                    ariaLabel="采集日志行数"
                    title="临时覆盖本次运行采集行数"
                    value={tailOverride}
                    onChange={setTailOverride}
                    options={[
                      { value: '', label: `默认 (${wfDefaultTail} 行)` },
                      { value: '2000', label: '2000 行' },
                      { value: '10000', label: '10000 行' },
                      { value: '30000', label: '30000 行' },
                      { value: '50000', label: '50000 行' },
                    ]}
                  />
                  <Select
                    size="xs"
                    ariaLabel="采集时间范围"
                    title="临时覆盖本次运行时间范围（显式选择时间窗时不再受默认小行数截断）"
                    value={sinceOverride}
                    onChange={setSinceOverride}
                    options={[
                      { value: '', label: `默认 (${wfDefaultSinceLabel})` },
                      { value: 'last_run', label: '自上次运行' },
                      { value: '15m', label: '近 15 分钟' },
                      { value: '1h', label: '近 1 小时' },
                      { value: '6h', label: '近 6 小时' },
                      { value: '24h', label: '近 24 小时' },
                    ]}
                  />
                  {isRunning ? (
                    <button
                      type="button"
                      disabled={canceling}
                      onClick={() => void handleCancel()}
                      className="dv-btn-danger h-7 px-2.5 text-xs"
                    >
                      {canceling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
                      <span>{canceling ? '取消中…' : '取消运行'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={triggering || runBlockedByHost}
                      title={runBlockedByHost ? '请先点击「编辑」绑定目标主机' : '按当前参数运行工作流'}
                      onClick={() => void handleRun()}
                      className="dv-btn-primary h-7 px-2.5 text-xs"
                    >
                      {triggering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      <span>运行</span>
                    </button>
                  )}
                  <button type="button" onClick={openEditSelected} className="dv-btn-secondary h-7 px-2.5 text-xs">
                    <Pencil className="h-3.5 w-3.5" />
                    <span>编辑</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete()}
                    className="dv-btn-danger h-7 px-2.5 text-xs"
                    title="删除工作流"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>删除</span>
                  </button>
                </div>
              </div>

              <div
                ref={detailTabsRef}
                role="tablist"
                aria-label="工作流详情标签页"
                className="dv-no-scrollbar relative flex items-center gap-4 overflow-x-auto pr-1"
              >
                {([
                  ['runs', '执行与步骤', Activity, runs.length > 0 ? `${runs.length}` : null],
                  [
                    'clusters',
                    '日志聚类',
                    AlertTriangle,
                    isCrossRunSearch
                      ? `命中 ${clusterTabCount}`
                      : runDetail
                        ? `本次 ${clusterTabCount}`
                        : null,
                  ],
                  ['snapshots', 'Git 快照', GitBranch, snapshots.length > 0 ? `${snapshots.length}` : null],
                  ['ai', 'AI 对话', Sparkles, analyses.length > 0 ? `${analyses.length}` : null],
                ] as const).map(([key, label, Icon, badgeText]) => {
                  const active = subTab === key;
                  return (
                    <button
                      key={key}
                      ref={setDetailTabRef(key)}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setSubTab(key)}
                      className={`relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap pb-2 text-xs font-semibold transition ${
                        active ? 'text-accent-fg' : 'text-fg-3 hover:text-fg'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span>{label}</span>
                      {badgeText && (
                        <span
                          className={`tabular-nums inline-flex h-[18px] items-center rounded-sm px-1.5 text-caption leading-none ${
                            active ? 'bg-accent-soft text-accent-fg ring-1 ring-inset ring-accent-border' : 'bg-sunken text-fg-3'
                          }`}
                        >
                          {badgeText}
                        </span>
                      )}
                    </button>
                  );
                })}
                {detailTabIndicator.ready && (
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-accent ${
                      animateDetailTabs ? 'transition-[transform,width] duration-200 ease-[var(--ease-out)]' : ''
                    }`}
                    style={{
                      width: `${detailTabIndicator.width}px`,
                      transform: `translate3d(${detailTabIndicator.left}px, 0, 0)`,
                    }}
                  />
                )}
              </div>
            </div>

            {subTab === 'ai' ? (
              <div className="min-h-0 flex-1 overflow-hidden">
                <AIAnalysisPanel
                  aiReady={aiBadge.active}
                  modelLabel={aiBadge.label}
                  workflowName={selectedWf.name}
                  hasRun={Boolean(runDetail)}
                  activeClusterCount={activeRunClusters.length}
                  analyses={analyses}
                  activeAnalysis={activeAnalysis}
                  clusters={runDetail?.clusters ?? []}
                  busy={analyzingTarget !== null}
                  reconciling={reconcilingStop}
                  deleting={deletingAnalysis}
                  pendingQuestion={pendingChatPrompt}
                  streamingReply={streamingReply}
                  streamingModel={streamingModel}
                  streamingSteps={streamingSteps}
                  errorMsg={aiChatError || analysesError}
                  onSelectAnalysis={(id) => {
                    setAiChatError('');
                    setActiveAnalysisId(id);
                  }}
                  onAnalyzeWholeRun={() => void handleAnalyze(undefined, true)}
                  onSendQuestion={(q) => void handleSendChatQuestion(q)}
                  onStopGeneration={handleStopAIStream}
                  onDeleteAnalysis={(id) => void handleDeleteAnalysis(id)}
                  onClearAnalyses={() => void handleClearAnalyses()}
                  onOpenAISettings={onOpenAISettings}
                  onBackToClusters={() => setSubTab('clusters')}
                  onRetry={
                    aiChatError
                      ? () => {
                          if (lastAIActionRef.current) {
                            lastAIActionRef.current();
                          } else if (activeRunClusters.length > 0) {
                            void handleAnalyze(undefined, true);
                          }
                        }
                      : analysesError && selectedRunId
                        ? () => void loadRunAnalyses(selectedRunId)
                        : undefined
                  }
                  onDismissError={() => {
                    setAiChatError('');
                    setAnalysesError('');
                  }}
                  onNotify={onNotify}
                />
              </div>
            ) : (
            <div ref={mainScrollRef} className="min-h-0 flex-1 overflow-y-auto bg-surface-2 p-5">
              {subTab === 'runs' && (
                runs.length === 0 ? (
                  <div className="flex min-h-[340px] items-center justify-center py-6">
                    <EmptyState
                      variant="stage"
                      icon={<Activity className="h-5 w-5" />}
                      title="暂无运行记录"
                      description={
                        runBlockedByHost
                          ? selectedHost?.tone === 'missing'
                            ? '原主机已删除，请重新绑定目标主机后再运行采集流程。'
                            : '请先绑定 SSH 主机或本机 Docker，再运行排查工作流。'
                          : '点击运行采集日志与代码快照，生成聚类对比后交由 AI 解读。'
                      }
                      tags={['日志采集', '聚类对比', 'AI 解读']}
                      action={
                        runBlockedByHost ? (
                          <button type="button" onClick={openEditSelected} className="dv-btn-secondary h-8 px-4 text-xs">
                            <Pencil className="h-3.5 w-3.5" />
                            <span>{selectedHost?.tone === 'missing' ? '重新绑定主机' : '绑定主机'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={triggering}
                            onClick={() => void handleRun()}
                            className="dv-btn-secondary h-8 px-4 text-xs"
                          >
                            <Play className="h-3.5 w-3.5 text-accent-fg" />
                            <span>立即运行</span>
                          </button>
                        )
                      }
                    />
                  </div>
                ) : (
                  <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[276px_1fr]">
                    <div className="dv-card overflow-hidden">
                      <div className="flex items-center justify-between border-b border-line bg-surface-2/70 px-3.5 py-2.5 text-xs font-semibold text-fg-2">
                        <span>运行历史（{runs.length}）</span>
                        <span className="font-mono-code text-caption font-normal text-fg-3">↑↓ 切换</span>
                      </div>
                      <div
                        className="max-h-[540px] overflow-y-auto p-1.5"
                        onKeyDown={(e) => {
                          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                          if (runs.length < 2) return;
                          e.preventDefault();
                          const curIdx = runs.findIndex((item) => item.id === selectedRunId);
                          const delta = e.key === 'ArrowDown' ? 1 : -1;
                          const nextIdx =
                            curIdx < 0
                              ? 0
                              : (curIdx + delta + runs.length) % runs.length;
                          setSelectedRunId(runs[nextIdx].id);
                        }}
                      >
                        <AnimatedList
                          activeIndex={runs.findIndex((item) => item.id === selectedRunId)}
                          indicatorClassName="rounded-md bg-accent-soft ring-1 ring-inset ring-accent-border"
                          className="space-y-0.5"
                        >
                        {runs.map((r, runIdx) => {
                          const st = statusStyle(r.status);
                          const active = r.id === selectedRunId;
                          const dur = formatDuration(r.startedAt, r.finishedAt);
                          const paramText = formatRunParamsLabel(r.paramsJson);
                          const errCnt = r.errCount ?? 0;
                          const warnCnt = r.warnCount ?? 0;
                          const clusterCnt = r.clusterCount ?? 0;
                          const canDeleteRun = r.status !== 'running';
                          return (
                            <AnimatedListItem key={r.id} index={runIdx} className="group relative">
                              <button
                                type="button"
                                aria-current={active ? 'true' : undefined}
                                onClick={() => setSelectedRunId(r.id)}
                                className={`relative block w-full rounded-md px-3 py-2.5 text-left transition ${
                                  active
                                    ? fxEnabled
                                      ? ''
                                      : 'bg-accent-soft ring-1 ring-inset ring-accent-border'
                                    : 'hover:bg-surface-2'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-1.5">
                                    <Badge tone={statusBadgeTone(r.status)} dot>
                                      {st.label}
                                    </Badge>
                                    {r.trigger === 'schedule' && (
                                      <Badge tone="accent">自动</Badge>
                                    )}
                                  </div>
                                  <span
                                    className={`font-mono-code text-xs text-fg-3 transition ${
                                      canDeleteRun ? 'group-hover:opacity-0 group-focus-within:opacity-0' : ''
                                    }`}
                                  >
                                    {dur || (r.status === 'running' ? '运行中…' : '—')}
                                  </span>
                                </div>
                                <div className="mt-1.5 flex items-center gap-1 font-mono-code text-xs text-fg-2">
                                  <Clock className="h-3 w-3 shrink-0 text-fg-3" />
                                  <span className="truncate">{formatDateTime(r.startedAt)}</span>
                                </div>
                                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                                  <span className="text-fg-3">{paramText}</span>
                                  {errCnt > 0 && (
                                    <Badge tone="danger" mono>
                                      ERR {errCnt}
                                    </Badge>
                                  )}
                                  {warnCnt > 0 && (
                                    <Badge tone="warning" mono>
                                      WARN {warnCnt}
                                    </Badge>
                                  )}
                                  {r.status === 'succeeded' && (
                                    <Badge tone="neutral" mono>
                                      {clusterCnt > 0 ? `簇 ${clusterCnt}` : '无聚类'}
                                    </Badge>
                                  )}
                                </div>
                              </button>
                              {canDeleteRun && (
                                <button
                                  type="button"
                                  disabled={deletingRunId !== null}
                                  title="删除此条运行记录"
                                  aria-label={`删除 ${formatDateTime(r.startedAt)} 的运行记录`}
                                  onClick={() => void handleDeleteRun(r)}
                                  className="pointer-events-none absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-sm border border-transparent text-fg-3 opacity-0 transition hover:border-danger-border hover:bg-danger-soft hover:text-danger-fg group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 disabled:opacity-40"
                                >
                                  {deletingRunId === r.id ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <Trash2 className="h-3 w-3" />
                                  )}
                                </button>
                              )}
                            </AnimatedListItem>
                          );
                        })}
                        </AnimatedList>
                      </div>
                    </div>

                    <div className="relative space-y-3">
                      <TopProgressBar
                        visible={detailLoading && Boolean(runDetail)}
                        ariaLabel="正在加载运行详情"
                        className="rounded-full"
                      />
                      {detailError && runDetail && (
                        <InlineAlert tone="error" message={detailError} />
                      )}
                      {runDetail?.run.error && (
                        <InlineAlert
                          tone={runDetail.run.status === 'succeeded' ? 'warning' : 'error'}
                          message={runDetail.run.error}
                        />
                      )}
                      {runDetail?.snapshot?.meta?.mismatch && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning-border bg-warning-soft px-3.5 py-2.5 text-xs text-warning-fg">
                          <span className="inline-flex min-w-0 flex-1 items-start gap-2 leading-5">
                            <AlertTriangle className="mt-1 h-3.5 w-3.5 shrink-0" />
                            <span>
                              {runDetail.snapshot.meta.warnings?.[0] ||
                                '检测到当前代码快照分支与目标容器运行环境疑似不一致，建议绑定线上对应分支。'}
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={openEditSelected}
                            className="inline-flex h-6 shrink-0 items-center rounded-sm border border-warning-border bg-surface px-2.5 text-xs font-semibold text-fg transition hover:border-accent-border hover:text-accent-fg"
                          >
                            绑定线上分支
                          </button>
                        </div>
                      )}
                      {!runDetail ? (
                        detailError ? (
                          <div className="dv-card space-y-3 p-6 text-center">
                            <InlineAlert message={detailError} />
                            {selectedRunId && (
                              <button
                                type="button"
                                onClick={() => void loadRunDetail(selectedRunId)}
                                className="dv-btn-secondary"
                              >
                                重试加载详情
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="dv-card flex min-h-[140px] items-center justify-center gap-2 p-8 text-xs text-fg-3">
                            <LatticeLoader showTimer label="正在加载运行详情…" />
                          </div>
                        )
                      ) : groupedSteps.length === 0 ? (
                        <div className="dv-card p-10 text-center text-xs text-fg-3">
                          本次运行暂无步骤明细，可切换到「日志聚类」或「Git 快照」查看结果
                        </div>
                      ) : (
                        <div
                          className={`relative space-y-3 transition-opacity duration-150 before:pointer-events-none before:absolute before:bottom-6 before:left-[24px] before:top-6 before:hidden before:w-[1.5px] md:before:block ${
                            runDetail.run.status === 'running'
                              ? 'before:bg-accent/45'
                              : 'before:bg-line'
                          } ${detailLoading ? 'opacity-75' : ''}`}
                        >
                          {groupedSteps.map((grp) => {
                            const latest = grp.attempts[grp.attempts.length - 1];
                            const gst = statusStyle(latest.status);
                            const hasRetries = grp.attempts.length > 1;
                            const grpDur = formatDuration(grp.attempts[0].startedAt, latest.finishedAt);
                            const isGit = grp.stepType === 'git_snapshot';
                            const isClean = grp.stepType === 'log_clean_cluster';
                            const diffOpen = Boolean(expandedDiffIds[grp.stepId]);
                            const { head: outputHead, rest: outputRest } = splitFirstLine(latest.outputRedacted ?? '');

                            return (
                              <div key={grp.stepId} className="dv-card relative overflow-hidden">
                                <div className="flex flex-wrap items-center justify-between gap-2 bg-surface px-4 py-3">
                                  <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                                    <StatusMark status={stepStatusToMark(latest.status)} size={18} />
                                    <span className="text-sm font-semibold text-fg">
                                      {grp.stepName}
                                    </span>
                                    {isGit && runDetail.snapshot && (
                                      <Badge tone={currentSnapAlign.tone}>
                                        {currentSnapAlign.label}
                                      </Badge>
                                    )}
                                    {hasRetries && (
                                      <Badge tone="warning">
                                        共 {grp.attempts.length} 次尝试
                                      </Badge>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-2">
                                    {grpDur && (
                                      <span className="font-mono-code text-xs text-fg-3">{grpDur}</span>
                                    )}
                                    {latest.status !== 'succeeded' && (
                                      <Badge tone={statusBadgeTone(latest.status)}>
                                        {gst.label}
                                      </Badge>
                                    )}
                                  </div>
                                </div>

                                {isGit && !hasRetries && !latest.error ? (
                                  <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-2/60 px-4 py-2.5 text-xs">
                                    <span className="font-mono-code min-w-0 flex-1 truncate text-fg-2">
                                      {outputHead || '已完成只读快照'}
                                    </span>
                                    <div className="flex shrink-0 items-center gap-2">
                                      {outputRest && (
                                        <button
                                          type="button"
                                          aria-expanded={diffOpen}
                                          onClick={() =>
                                            setExpandedDiffIds((prev) => ({ ...prev, [grp.stepId]: !prev[grp.stepId] }))
                                          }
                                          className="inline-flex items-center gap-1 rounded-sm border border-line bg-surface px-2 py-1 text-xs font-medium text-fg-2 transition hover:border-accent-border hover:text-accent-fg"
                                        >
                                          {diffOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                                          {diffOpen ? '收起 diff' : '展开 diff'}
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => setSubTab('snapshots')}
                                        className="inline-flex items-center gap-1 text-xs font-semibold text-accent-fg hover:underline"
                                      >
                                        <span>查看快照</span>
                                        <ArrowRight className="h-3 w-3" />
                                      </button>
                                    </div>
                                    {diffOpen && outputRest && (
                                      <pre className="font-mono-code mt-1 max-h-60 w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-bg px-3 py-2.5 text-xs leading-relaxed text-fg">
                                        {outputRest}
                                      </pre>
                                    )}
                                  </div>
                                ) : isClean && !hasRetries ? (
                                  <div className="space-y-3 bg-surface-2/60 px-4 py-3">
                                    {(latest.outputRedacted || latest.error) && (
                                      <p className="font-mono-code whitespace-pre-wrap break-words text-xs leading-relaxed text-fg">
                                        {latest.error ? `错误：${latest.error}\n` : ''}
                                        {latest.outputRedacted}
                                      </p>
                                    )}
                                    {previewClusters.length > 0 && (
                                      <div className="divide-y divide-line/70 overflow-hidden rounded-md bg-surface">
                                        {previewClusters.map((c) => (
                                          <button
                                            key={c.id}
                                            type="button"
                                            onClick={() => setSubTab('clusters')}
                                            className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition hover:bg-bg"
                                          >
                                            <Badge tone={severityBadgeTone(c.severity)}>
                                              {severityLabel(c.severity)}
                                            </Badge>
                                            <span className="font-mono-code shrink-0 text-xs font-semibold text-accent-fg">
                                              ×{c.count}
                                            </span>
                                            <span className="font-mono-code min-w-0 flex-1 truncate text-fg-2">
                                              {clusterHeadline(c)}
                                            </span>
                                          </button>
                                        ))}
                                      </div>
                                    )}
                                    <div className="flex flex-wrap items-center gap-2">
                                      <button
                                        type="button"
                                        onClick={() => setSubTab('clusters')}
                                        className="dv-btn-tint"
                                      >
                                        <span>查看全部聚类（{activeRunClusters.length}）</span>
                                        <ArrowRight className="h-3.5 w-3.5" />
                                      </button>
                                      {activeRunClusters.length > 0 && (
                                        <button
                                          type="button"
                                          disabled={analyzingTarget !== null}
                                          onClick={() => void handleAnalyze()}
                                          className="dv-btn-primary"
                                        >
                                          {analyzingTarget === '__run__' ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                          ) : (
                                            <Sparkles className="h-3.5 w-3.5" />
                                          )}
                                          {aiBadge.active ? 'AI 解读这次运行' : '配置 AI 解读'}
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => void copyClusterReport(activeRunClusters)}
                                        className="dv-btn-secondary"
                                      >
                                        <Copy className="h-3.5 w-3.5 text-accent-fg" />
                                        复制脱敏报告
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <div className="divide-y divide-line">
                                    {grp.attempts.map((sr) => {
                                      const ast = statusStyle(sr.status);
                                      const adur = formatDuration(sr.startedAt, sr.finishedAt);
                                      return (
                                        <div key={sr.id} className={hasRetries ? 'bg-surface-2' : ''}>
                                          {hasRetries && (
                                            <div className="flex items-center justify-between gap-2 px-4 py-1.5 text-xs text-fg-3">
                                              <div className="flex items-center gap-2">
                                                <span className="font-semibold text-fg-2">
                                                  {sr.attempt === 1 ? '第 1 次尝试' : `第 ${sr.attempt - 1} 次重试`}
                                                </span>
                                                <Badge tone={statusBadgeTone(sr.status)}>
                                                  {ast.label}
                                                </Badge>
                                              </div>
                                              <span className="font-mono-code text-fg-3">
                                                {formatDateTime(sr.startedAt)}
                                                {adur ? ` · ${adur}` : ''}
                                              </span>
                                            </div>
                                          )}
                                          {(sr.outputRedacted || sr.error) && (
                                            <pre className="font-mono-code max-h-60 overflow-auto whitespace-pre-wrap break-words bg-bg px-4 py-3 text-xs leading-relaxed text-fg">
                                              {sr.error ? `错误：${sr.error}\n` : ''}
                                              {sr.outputRedacted}
                                            </pre>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )
              )}

              {subTab === 'clusters' && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <SearchInput
                      value={clusterQuery}
                      onChange={setClusterQuery}
                      placeholder="搜索模板、Logger、Trace ID 或样本（自动跨历史）…"
                      className="min-w-[220px] max-w-md flex-1"
                    />
                    <SegmentedControl
                      ariaLabel="日志级别筛选"
                      value={clusterSev}
                      onChange={setClusterSev}
                      options={[
                        { value: 'ALL', label: '全部' },
                        { value: 'ERR', label: '错误', activeClass: 'bg-danger-solid text-white' },
                        { value: 'WARN', label: '警告', activeClass: 'bg-warning-solid text-white' },
                        { value: 'INFO', label: '信息', activeClass: 'bg-info-solid text-white' },
                      ]}
                    />
                    {isCrossRunSearch ? (
                      <span className="inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md border border-accent-border bg-accent-soft px-2.5 text-xs font-medium text-accent-fg">
                        {searchingClusters ? '检索中…' : `跨历史 · ${filteredClusters.length} 条`}
                      </span>
                    ) : (
                      <>
                        {spikeCount > 0 && (
                          <button
                            type="button"
                            aria-pressed={clusterDiffMode === 'spikes'}
                            title="相对近期历史基线频次明显激增的聚类，点击切换筛选"
                            onClick={() =>
                              setClusterDiffMode((m) => (m === 'spikes' ? 'active' : 'spikes'))
                            }
                            className={`inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2.5 text-xs font-semibold transition ${
                              clusterDiffMode === 'spikes'
                                ? 'border-warning-solid bg-warning-solid text-white'
                                : 'border-warning-border bg-warning-soft text-warning-fg dv-soft-warning-hover'
                            }`}
                          >
                            <TrendingUp className="h-3.5 w-3.5" />
                            <span>激增 {spikeCount} 条</span>
                          </button>
                        )}
                        {resolvedCount > 0 && (
                          <button
                            type="button"
                            aria-pressed={clusterDiffMode === 'resolved'}
                            title="上次运行曾出现、本次未再出现的错误或警告，点击切换查看"
                            onClick={() =>
                              setClusterDiffMode((m) => (m === 'resolved' ? 'active' : 'resolved'))
                            }
                            className={`inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2.5 text-xs font-semibold transition ${
                              clusterDiffMode === 'resolved'
                                ? 'border-success-solid bg-success-solid text-white'
                                : 'border-success-border bg-success-soft text-success-fg dv-soft-success-hover'
                            }`}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            <span>已恢复 {resolvedCount} 条</span>
                          </button>
                        )}
                      </>
                    )}
                    <div className="ml-auto flex shrink-0 items-center gap-2">
                      {!isCrossRunSearch && runDetail && (
                        <button
                          type="button"
                          disabled={analyzingTarget !== null}
                          onClick={() => void handleAnalyze()}
                          className="dv-btn-tint h-8"
                        >
                          {analyzingTarget === '__run__' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Sparkles className="h-3.5 w-3.5" />
                          )}
                          <span>{analyzingTarget === '__run__' ? 'AI 解读中…' : 'AI 解读'}</span>
                        </button>
                      )}
                      <button type="button" onClick={() => void copyClusterReport()} className="dv-btn-secondary h-8">
                        <Copy className="h-3.5 w-3.5 text-accent-fg" />
                        <span>复制脱敏报告</span>
                      </button>
                    </div>
                  </div>

                  {!isCrossRunSearch && runDetail && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line bg-surface px-3.5 py-2 text-xs text-fg-3">
                      <span className="font-mono-code text-fg-2">
                        {formatDateTime(runDetail.run.startedAt)} · {formatRunParamsLabel(runDetail.run.paramsJson)}
                      </span>
                      {runDetail.snapshot && (
                        <span className="inline-flex items-center gap-1.5">
                          <Badge tone={currentSnapAlign.tone}>
                            {currentSnapAlign.label}
                          </Badge>
                          <span className="font-mono-code text-fg-2">
                            {runDetail.snapshot.branch} @ {runDetail.snapshot.headSha.slice(0, 7)}
                          </span>
                        </span>
                      )}
                      {runs.length > 0 && runDetail.run.id !== runs[0].id && (
                        <span className="inline-flex items-center gap-2">
                          <Badge tone="warning">历史运行</Badge>
                          <button
                            type="button"
                            onClick={() => setSelectedRunId(runs[0].id)}
                            className="font-semibold text-accent-fg hover:underline"
                          >
                            返回最新运行
                          </button>
                        </span>
                      )}
                      {activeIssueCount === 0 && activeRunClusters.length > 0 && (
                        <span className="text-fg-3">
                          本次未命中 ERR/WARN（仅 INFO 模板）；如需追溯更早报错，可调大上方行数或时间窗重跑。
                        </span>
                      )}
                    </div>
                  )}
                  {!isCrossRunSearch && runDetail?.snapshot?.meta?.mismatch && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning-border bg-warning-soft px-3.5 py-2 text-xs text-warning-fg">
                      <span className="inline-flex min-w-0 flex-1 items-start gap-2 leading-5">
                        <AlertTriangle className="mt-1 h-3.5 w-3.5 shrink-0" />
                        <span>
                          {runDetail.snapshot.meta.warnings?.[0] ||
                            '当前代码快照分支与目标容器环境可能不一致，排查堆栈源码前建议先绑定线上生产分支。'}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={openEditSelected}
                        className="inline-flex h-6 shrink-0 items-center rounded-sm border border-warning-border bg-surface px-2.5 text-xs font-semibold text-fg transition hover:border-accent-border hover:text-accent-fg"
                      >
                        绑定线上分支
                      </button>
                    </div>
                  )}

                  {isCrossRunSearch && searchError && <InlineAlert message={searchError} />}
                  {!isCrossRunSearch && detailError && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger-border bg-danger-soft px-3 py-2 text-xs text-danger-fg">
                      <span>{detailError}</span>
                      {selectedRunId && (
                        <button
                          type="button"
                          onClick={() => void loadRunDetail(selectedRunId)}
                          className="dv-btn-secondary dv-btn-sm"
                        >
                          重试
                        </button>
                      )}
                    </div>
                  )}
                  {!isCrossRunSearch && analysesError && <InlineAlert tone="warning" message={analysesError} />}

                  {!isCrossRunSearch && analyses.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSubTab('ai')}
                      className="flex w-full items-center justify-between gap-2 rounded-md border border-accent-border bg-bg px-3.5 py-2 text-left text-xs text-accent-fg transition hover:bg-accent-soft"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold">
                        <Sparkles className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">
                          查看本次运行的 AI 诊断对话（已保存 {analyses.length} 段会话 · 点击进入继续追问）
                        </span>
                      </span>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0" />
                    </button>
                  )}

                  {filteredClusters.length === 0 ? (
                    <div className="dv-card p-10 text-center text-xs text-fg-3">
                      <p>
                        {isCrossRunSearch
                          ? '历史记录中未搜到匹配内容'
                          : clusterDiffMode !== 'active'
                            ? '当前级别筛选下没有匹配的条目'
                            : '暂无匹配记录，运行工作流后自动生成'}
                      </p>
                      {!isCrossRunSearch && clusterDiffMode !== 'active' && (
                        <button
                          type="button"
                          onClick={() => {
                            setClusterDiffMode('active');
                            setClusterSev('ALL');
                          }}
                          className="dv-btn-tint mt-3"
                        >
                          返回本次全部聚类
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {filteredClusters.map((c) => {
                        const db = diffBadge(c.diffStatus);
                        const isResolved = c.diffStatus === 'resolved';
                        return (
                          <div
                            key={c.id}
                            className={`dv-card p-4 ${isResolved ? 'border-success-border bg-surface-2' : ''}`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                                <Badge tone={severityBadgeTone(c.severity)}>
                                  {severityLabel(c.severity)}
                                </Badge>
                                {db && <Badge tone={db.tone}>{db.label}</Badge>}
                                {c.isSpike && typeof c.spikeRatio === 'number' && c.spikeRatio > 0 && (
                                  <span
                                    title={`基线均值 ${c.baselineCount ?? '-'} 次 · 上次 ${c.prevCount ?? '-'} 次 · 当前 ${c.count} 次`}
                                  >
                                    <Badge tone="warning" mono>
                                      <TrendingUp className="mr-1 h-3 w-3 shrink-0" />
                                      激增 {c.spikeRatio}×
                                    </Badge>
                                  </span>
                                )}
                                <Badge tone="accent" mono>
                                  {isResolved ? `上次 ×${c.count}` : `×${c.count}`}
                                </Badge>
                                {isCrossRunSearch && (
                                  <Badge tone="neutral" mono>
                                    运行 {c.runId.length > 10 ? c.runId.slice(-6) : c.runId} · {formatDateTime(c.lastSeen || c.firstSeen)}
                                  </Badge>
                                )}
                                {c.logger && (
                                  <span title={c.logger} className="font-mono-code min-w-[140px] flex-1 truncate text-xs text-fg-3">
                                    {c.logger}
                                  </span>
                                )}
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                {!isCrossRunSearch && isResolved && c.runId && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setClusterDiffMode('active');
                                      setClusterSev('ALL');
                                      setSelectedRunId(c.runId);
                                    }}
                                    title="跳转到出现该告警的上次运行记录"
                                    className="inline-flex h-6 items-center gap-1 rounded-sm border border-success-border bg-success-soft px-2 text-xs font-medium text-success-fg transition dv-soft-success-hover"
                                  >
                                    <span>查看原运行</span>
                                    <ArrowRight className="h-3 w-3" />
                                  </button>
                                )}
                                {!isCrossRunSearch && !isResolved && (
                                  <button
                                    type="button"
                                    disabled={analyzingTarget !== null}
                                    onClick={() => void handleAnalyze(c.id)}
                                    className="inline-flex h-6 items-center gap-1 rounded-sm border border-accent-border bg-accent-soft px-2 text-xs font-medium text-accent-fg transition dv-soft-accent-hover disabled:opacity-50"
                                  >
                                    {analyzingTarget === c.id ? (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                      <Sparkles className="h-3 w-3" />
                                    )}
                                    <span>{analyses.some((a) => a.clusterId === c.id) ? '查看对话' : 'AI 分析'}</span>
                                  </button>
                                )}
                                {c.traceId && (
                                  <button
                                    type="button"
                                    title={`复制完整 Trace ID：${c.traceId}`}
                                    onClick={() => void copyWithNotify(c.traceId, `已复制 Trace ID：${c.traceId}`, onNotify)}
                                    className="font-mono-code inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface-2 px-2 text-xs text-fg-2 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent-fg"
                                  >
                                    <span>Trace {c.traceId.slice(0, 12)}</span>
                                    <Copy className="h-3 w-3" />
                                  </button>
                                )}
                              </div>
                            </div>
                            <div className="font-mono-code mt-2 break-words text-sm font-semibold text-fg">
                              {clusterHeadline(c)}
                            </div>
                            {selectedWf.repoPath && (() => {
                              const sourceRefs = extractClusterSourceRefs(c);
                              if (sourceRefs.length === 0) return null;
                              const targetRunId = isCrossRunSearch ? c.runId : runDetail?.run.id;
                              return (
                                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                  {sourceRefs.map((sr) => (
                                    <button
                                      key={sr.key}
                                      type="button"
                                      title="从快照锚定的精确 Git Commit 只读预览源码，并支持一键打开 IDEA / VS Code"
                                      onClick={() =>
                                        setSourceTarget({
                                          workflowId: selectedWf.id,
                                          runId: targetRunId,
                                          hint: sr.hint,
                                          line: sr.line,
                                          title: sr.label,
                                        })
                                      }
                                      className="font-mono-code inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface-2 px-2 text-xs text-fg-2 transition hover:border-accent-border hover:bg-accent-soft hover:text-accent-fg"
                                    >
                                      <Code2 className="h-3 w-3 shrink-0 text-accent-fg" />
                                      <span>{sr.kind === 'stack' ? sr.label : `源码 · ${sr.label}`}</span>
                                    </button>
                                  ))}
                                </div>
                              );
                            })()}
                            <pre className="font-mono-code mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-bg p-2.5 text-xs text-fg-2">
                              {c.sampleRedacted}
                            </pre>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {subTab === 'snapshots' && (
                <div className="space-y-3">
                  {selectedWf.repoPath && (
                    <div className="dv-card overflow-hidden">
                      <button
                        type="button"
                        aria-expanded={worktreesOpen}
                        onClick={() => setWorktreesOpen((v) => !v)}
                        className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-semibold text-fg-2 transition hover:bg-surface-2"
                      >
                        <span className="inline-flex items-center gap-2">
                          <FolderGit2 className="h-3.5 w-3.5 text-accent-fg" />
                          <span>Worktree 隔离管理（按需展开）</span>
                          {worktrees.length > 0 && (
                            <Badge tone="neutral" mono>
                              {worktrees.length}
                            </Badge>
                          )}
                        </span>
                        {worktreesOpen ? <ChevronDown className="h-3.5 w-3.5 text-fg-3" /> : <ChevronRight className="h-3.5 w-3.5 text-fg-3" />}
                      </button>

                      {worktreesOpen && (
                        <div className="space-y-3 border-t border-line bg-surface-2 p-4">
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (!wtMutating) void handleAddWorktree();
                            }}
                            className="flex flex-wrap items-center gap-2"
                          >
                            <input
                              type="text"
                              aria-label="新分支名称"
                              placeholder="新分支名，如 fix/pay-timeout（留空自动生成 wt/月日-序号）"
                              value={wtBranch}
                              onChange={(e) => setWtBranch(e.target.value)}
                              className="dv-input font-mono-code min-w-[220px] flex-1 px-3"
                            />
                            <button
                              type="submit"
                              disabled={wtMutating}
                              className="dv-btn-primary h-8 shrink-0"
                            >
                              {wtMutating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                              <span>创建 Worktree</span>
                            </button>
                            <button
                              type="button"
                              disabled={wtLoading}
                              onClick={() => void loadWorktrees()}
                              className="dv-btn-secondary h-8 shrink-0"
                            >
                              <RefreshCw className={`h-3.5 w-3.5 ${wtLoading ? 'animate-spin' : ''}`} />
                              <span>刷新</span>
                            </button>
                          </form>
                          {wtError && <InlineAlert message={wtError} />}
                          {wtLoading && worktrees.length === 0 ? (
                            <div className="flex h-20 items-center justify-center gap-2 text-xs text-fg-3">
                              <LatticeLoader />
                              <span>正在读取 Git Worktree…</span>
                            </div>
                          ) : worktrees.length === 0 ? (
                            <div className="py-4 text-center text-xs text-fg-3">
                              未检测到关联的 Git Worktree
                            </div>
                          ) : (
                            <div className="divide-y divide-line rounded-md border border-line bg-surface">
                              {worktrees.map((wt, idx) => {
                                const isPrimary =
                                  idx === 0 ||
                                  normalizeWinPath(wt.path) === normalizeWinPath(selectedWf.repoPath);
                                const disableRemove = wtMutating || wt.dirty || isPrimary;
                                const removeTitle = isPrimary
                                  ? '主仓库工作目录禁止移除'
                                  : wt.dirty
                                    ? '存在未提交改动，已禁止移除'
                                    : '移除此 Worktree';
                                return (
                                  <div
                                    key={wt.path}
                                    className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                                  >
                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span title={wt.branch || '游离 HEAD'} className="font-mono-code max-w-[280px] truncate font-semibold text-fg">
                                          {wt.branch || '游离 HEAD'}
                                        </span>
                                        <span className="font-mono-code shrink-0 text-xs text-fg-3">
                                          {wt.headSha.slice(0, 7)}
                                        </span>
                                        {isPrimary && <Badge tone="accent">主仓库</Badge>}
                                        <Badge tone={wt.dirty ? 'warning' : 'success'}>
                                          {wt.dirty ? '有未提交改动' : '干净'}
                                        </Badge>
                                      </div>
                                      <div className="mt-0.5 flex items-center gap-1.5">
                                        <span className="font-mono-code truncate text-xs text-fg-3">
                                          {wt.path}
                                        </span>
                                        <CopyIconButton
                                          value={wt.path}
                                          label="Worktree 路径"
                                          toastText="已复制 Worktree 路径"
                                          onNotify={onNotify}
                                          size="xs"
                                        />
                                      </div>
                                    </div>
                                    <button
                                      type="button"
                                      disabled={disableRemove}
                                      title={removeTitle}
                                      onClick={() => void handleRemoveWorktree(wt)}
                                      className="dv-btn-row-danger shrink-0"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                      移除
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {snapshots.length === 0 ? (
                    <div className="dv-card p-10 text-center text-xs text-fg-3">
                      暂无代码快照，请确认已填写本地仓库路径并运行一次工作流
                    </div>
                  ) : (
                    snapshots.map((sn) => {
                      const snAlign = describeSnapshotAlignment(sn);
                      return (
                      <div key={sn.id} className="dv-card p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                            <GitBranch className="h-4 w-4 shrink-0 text-accent-fg" />
                            <span
                              title={`${sn.branch} @ ${sn.headSha}`}
                              className="font-mono-code min-w-0 truncate text-sm font-semibold text-fg"
                            >
                              {sn.branch} @ {sn.headSha.slice(0, 7)}
                            </span>
                            <Badge tone={snAlign.tone}>{snAlign.label}</Badge>
                            <Badge tone={sn.dirtyCount > 0 ? 'warning' : 'success'}>
                              {sn.dirtyCount > 0 ? `本地未提交 ${sn.dirtyCount}` : '工作区干净'}
                            </Badge>
                          </div>
                          <span className="font-mono-code text-xs text-fg-3">
                            {formatDateTime(sn.createdAt)}
                          </span>
                        </div>
                        {(sn.meta?.containerEnv ||
                          sn.meta?.imageCreatedAt ||
                          (sn.meta?.localBranch && sn.meta.localBranch !== sn.branch)) && (
                          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-fg-3">
                            {sn.meta?.containerEnv && (
                              <span>
                                容器环境：<code className="font-mono-code text-fg-2">{sn.meta.containerEnv}</code>
                              </span>
                            )}
                            {sn.meta?.imageCreatedAt && (
                              <span>
                                镜像构建：<code className="font-mono-code text-fg-2">{formatDateTime(sn.meta.imageCreatedAt)}</code>
                              </span>
                            )}
                            {sn.meta?.commitCreatedAt && (
                              <span>
                                快照提交：<code className="font-mono-code text-fg-2">{formatDateTime(sn.meta.commitCreatedAt)}</code>
                              </span>
                            )}
                            {sn.meta?.localBranch && sn.meta.localBranch !== sn.branch && (
                              <span>
                                本地检出：<code className="font-mono-code text-fg-2">{sn.meta.localBranch}</code>
                              </span>
                            )}
                          </div>
                        )}
                        {sn.meta?.warnings && sn.meta.warnings.length > 0 && (
                          <div
                            className={`mt-2.5 space-y-1 rounded-md border px-3 py-2 text-xs ${
                              sn.meta.mismatch
                                ? 'border-warning-border bg-warning-soft text-warning-fg'
                                : 'border-line bg-surface-2 text-fg-2'
                            }`}
                          >
                            {sn.meta.warnings.map((w, wIdx) => (
                              <div key={wIdx} className="flex items-start gap-1.5 leading-5">
                                {sn.meta?.mismatch && <AlertTriangle className="mt-1 h-3.5 w-3.5 shrink-0" />}
                                <span>{w}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {sn.commits.length > 0 && (
                          <div className="mt-2.5 divide-y divide-line rounded-md border border-line">
                            {sn.commits.map((cm) => (
                              <div key={cm.sha} className="flex items-center gap-2.5 px-3 py-1.5 text-xs">
                                <span className="font-mono-code shrink-0 text-accent-fg">{cm.sha.slice(0, 7)}</span>
                                <span className="min-w-0 flex-1 truncate text-fg">{cm.subject}</span>
                                <span className="shrink-0 text-xs text-fg-3">{cm.author}</span>
                                {cm.date && (
                                  <span className="font-mono-code hidden shrink-0 text-xs text-fg-3 md:inline">
                                    {formatDateTime(cm.date)}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        {sn.diffStat && (
                          <pre className="font-mono-code mt-2.5 max-h-40 overflow-auto rounded-md border border-line bg-bg p-2.5 text-xs text-fg-2">
                            {sn.diffStat}
                          </pre>
                        )}
                      </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
            )}
          </>
        )}
      </main>

      <SourcePreviewModal
        target={sourceTarget}
        snapshot={runDetail?.snapshot}
        onClose={() => setSourceTarget(null)}
        onNotify={onNotify}
      />

      <WorkflowModal
        open={modalOpen}
        editing={editing}
        servers={servers}
        defaultServerId={activeServerId}
        onClose={() => setModalOpen(false)}
        onSaved={(wf) => {
          void loadWorkflows();
          setSelectedId(wf.id);
        }}
      />
    </div>
  );
}
