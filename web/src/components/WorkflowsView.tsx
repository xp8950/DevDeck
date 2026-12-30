import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Clock, FolderGit2, GitBranch, Loader2,
  Pencil, Play, Plus, Sparkles, Square, Trash2, Workflow,
} from 'lucide-react';
import { isAbortError } from '../aiStream';
import { ApiError, api } from '../api';
import { useSlidingTabIndicator } from '../hooks/useSlidingTabIndicator';
import type {
  AIAnalysis, AIToolStep, ConfirmFn, ErrorCluster, GitWorktree, NotifyFn,
  ReleaseSnapshot, ServerView, WorkflowItem, WorkflowRun, WorkflowRunDetail,
} from '../types';
import { copyWithNotify, errorMessage, formatDateTime } from '../utils';
import { describeSnapshotAlignment, filterClustersForView, type ClusterDiffMode } from '../workflowDef';
import AIAnalysisPanel from './AIAnalysisPanel';
import BackdropLayer from './BackdropLayer';
import Badge from './Badge';
import EmptyState from './EmptyState';
import Select from './Select';
import SourcePreviewModal, { type SourcePreviewTarget } from './SourcePreviewModal';
import WorkflowModal from './WorkflowModal';
import SpecularButton from './fx/SpecularButton';
import WorkflowClustersTab from './workflows/WorkflowClustersTab';
import WorkflowRunsTab from './workflows/WorkflowRunsTab';
import WorkflowSidebar from './workflows/WorkflowSidebar';
import WorkflowSnapshotsTab from './workflows/WorkflowSnapshotsTab';
import {
  buildClusterReportText, buildStoppedAnalysisPatch, clusterHeadline,
  describeWorkflowRunMeta, formatWritePreview, resolveAIWorkspaceBadge,
  type ClusterSev, type ListFilter, type ResolvedHostInfo, type SubTab,
} from './workflows/workflowViewHelpers';

interface Props {
  servers: ServerView[];
  activeServerId: string;
  refreshTick: number;
  aiTick?: number;
  initialWorkflowId?: string;
  initialRunId?: string;
  intentTick?: number;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
  onOpenAISettings: () => void;
}

export default function WorkflowsView({
  servers, activeServerId, refreshTick, aiTick = 0,
  initialWorkflowId, initialRunId, intentTick,
  onNotify, onConfirm, onOpenAISettings,
}: Props) {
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
  const [streamingSteps, setStreamingSteps] = useState<AIToolStep[]>([]);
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
        if (!cancelled) setAiBadge(resolveAIWorkspaceBadge(ws));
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
  const consumedIntentRef = useRef(0);
  const pendingIntentRunRef = useRef<string | null>(null);
  const pendingAlertAutoTabRef = useRef(false);
  const mountedOnceRef = useRef(false);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);
  useEffect(() => {
    selectedRunIdRef.current = selectedRunId;
  }, [selectedRunId]);

  const resetStreamUI = useCallback(() => {
    setAnalyzingTarget(null);
    setPendingChatPrompt('');
    setStreamingReply('');
    setStreamingModel('');
    setStreamingSteps([]);
  }, []);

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

  useEffect(() => () => abortInFlightAI(), [abortInFlightAI]);

  const serverNameMap = useMemo(() => {
    const m = new Map<string, string>([['local', '本机 Docker']]);
    for (const s of servers) m.set(s.id, s.name);
    return m;
  }, [servers]);

  const resolveHost = useCallback(
    (serverId: string): ResolvedHostInfo => {
      if (!serverId) return { label: '未绑定主机', tone: 'unbound' };
      const name = serverNameMap.get(serverId);
      if (name) return { label: name, tone: 'bound' };
      return { label: '已删除主机', rawId: serverId, tone: 'missing' };
    },
    [serverNameMap],
  );

  const selectedWf = useMemo(
    () => workflows.find((w) => w.id === selectedId) ?? null,
    [workflows, selectedId],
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
        if (reqId === wfReqRef.current) setLoadingList(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    void loadWorkflows();
  }, [loadWorkflows, refreshTick]);

  const loadRunDetail = useCallback(async (runId: string) => {
    const reqId = ++detailReqRef.current;
    setDetailLoading(true);
    try {
      const detail = await api.getWorkflowRun(runId);
      if (reqId === detailReqRef.current && selectedRunIdRef.current === runId) {
        loadedRunIdRef.current = detail.run.id;
        setRunDetail(detail);
        setDetailError('');
        if (pendingAlertAutoTabRef.current) {
          pendingAlertAutoTabRef.current = false;
          if (detail.run.status === 'failed' && detail.clusters.length === 0) {
            setSubTab('runs');
          }
        }
      }
    } catch (e) {
      if (reqId === detailReqRef.current && selectedRunIdRef.current === runId) {
        pendingAlertAutoTabRef.current = false;
        loadedRunIdRef.current = null;
        setDetailError(errorMessage(e, '加载运行详情失败'));
      }
    } finally {
      if (reqId === detailReqRef.current) setDetailLoading(false);
    }
  }, []);

  const loadRunsAndSnapshots = useCallback(
    async (wfId: string) => {
      const reqId = ++runsReqRef.current;
      try {
        const [rList, sList] = await Promise.all([api.listWorkflowRuns(wfId), api.listSnapshots(wfId)]);
        if (reqId !== runsReqRef.current || selectedIdRef.current !== wfId) return;
        setRuns(rList);
        setSnapshots(sList);
        const targetIntentRun = pendingIntentRunRef.current;
        if (targetIntentRun) {
          pendingIntentRunRef.current = null;
          if (rList.some((r) => r.id === targetIntentRun)) {
            setSelectedRunId(targetIntentRun);
            if (selectedRunIdRef.current === targetIntentRun) {
              void loadRunDetail(targetIntentRun);
            }
            return;
          }
        }
        if (rList.length === 0) {
          pendingAlertAutoTabRef.current = false;
        } else if (pendingAlertAutoTabRef.current) {
          const latestId = rList[0].id;
          setSelectedRunId(latestId);
          if (selectedRunIdRef.current === latestId) {
            void loadRunDetail(latestId);
          }
          return;
        }
        setSelectedRunId((cur) =>
          cur && (rList.some((r) => r.id === cur) || loadedRunIdRef.current === cur)
            ? cur
            : rList[0]?.id ?? null,
        );
      } catch (e) {
        if (reqId === runsReqRef.current && selectedIdRef.current === wfId) {
          pendingAlertAutoTabRef.current = false;
          onNotify(false, errorMessage(e, '加载运行记录失败'));
        }
      }
    },
    [onNotify, loadRunDetail],
  );

  // 响应托盘通知或外部意图跳转，直达目标工作流的指定运行聚类页。
  useEffect(() => {
    if (!initialWorkflowId || !intentTick || intentTick === consumedIntentRef.current) return;
    consumedIntentRef.current = intentTick;
    const isUpdateAfterMount = mountedOnceRef.current;
    setOnlyCurrentHost(false);
    setListFilter('all');
    setListQuery('');
    setClusterQuery('');
    setClusterSev('ALL');
    setClusterDiffMode('active');
    setSourceTarget(null);
    pendingAlertAutoTabRef.current = true;
    setSubTab('clusters');
    pendingIntentRunRef.current = initialRunId || null;
    if (selectedIdRef.current === initialWorkflowId) {
      if (isUpdateAfterMount) void loadWorkflows({ silent: true });
      void loadRunsAndSnapshots(initialWorkflowId);
    } else {
      selectedIdRef.current = initialWorkflowId;
      setSelectedId(initialWorkflowId);
      if (isUpdateAfterMount) void loadWorkflows({ silent: true });
    }
  }, [initialWorkflowId, initialRunId, intentTick, loadWorkflows, loadRunsAndSnapshots]);

  useEffect(() => {
    mountedOnceRef.current = true;
  }, []);

  const clearWorkflowTransientState = useCallback(() => {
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
    resetStreamUI();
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
  }, [resetStreamUI]);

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
    clearWorkflowTransientState();
    if (!selectedId) return;
    void loadRunsAndSnapshots(selectedId);
  }, [selectedId, abortInFlightAI, clearWorkflowTransientState, loadRunsAndSnapshots]);

  useEffect(() => {
    mainScrollRef.current?.scrollTo({ top: 0 });
  }, [subTab, selectedId]);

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
    resetStreamUI();
    setAiChatError('');
    setDetailError('');
    setAnalysesError('');
    setExpandedDiffIds({});
    setClusterDiffMode('active');
    setSourceTarget(null);
    setAnalyses([]);
    setActiveAnalysisId(null);
    if (!selectedRunId) {
      setRunDetail(null);
      setDetailLoading(false);
      return;
    }
    void loadRunDetail(selectedRunId);
    void loadRunAnalyses(selectedRunId);
  }, [selectedRunId, abortInFlightAI, resetStreamUI, loadRunDetail, loadRunAnalyses]);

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
      const tasks: Promise<unknown>[] = [loadRunsAndSnapshots(selectedId), loadWorkflows({ silent: true })];
      if (pollRunId && (!selectedRunId || selectedRunId === pollRunId)) tasks.push(loadRunDetail(pollRunId));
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
      if (selectedIdRef.current) tasks.push(loadRunsAndSnapshots(selectedIdRef.current));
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
      .searchClusters({ q, severity: clusterSev, workflowId: targetWfId })
      .then((list) => {
        if (reqId === searchReqRef.current && selectedIdRef.current === targetWfId) setSearchResults(list);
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
      if (reqId === wtReqRef.current && selectedIdRef.current === targetWfId) setWorktrees(list);
    } catch (e) {
      if (reqId === wtReqRef.current && selectedIdRef.current === targetWfId) setWtError(errorMessage(e));
    } finally {
      if (reqId === wtReqRef.current) setWtLoading(false);
    }
  }, [selectedWf?.id, selectedWf?.repoPath]);

  useEffect(() => {
    if (subTab === 'snapshots' && worktreesOpen) void loadWorktrees();
  }, [subTab, worktreesOpen, loadWorktrees]);

  // 手动点击顶部「刷新」时仅执行软刷新，保留当前选中运行与筛选条件。
  useEffect(() => {
    if (prevRefreshTickRef.current === refreshTick) return;
    prevRefreshTickRef.current = refreshTick;
    if (selectedId) void loadRunsAndSnapshots(selectedId);
    if (selectedRunId) {
      void loadRunDetail(selectedRunId);
      void loadRunAnalyses(selectedRunId);
    }
    if (subTab === 'snapshots' && worktreesOpen && selectedWf?.repoPath) void loadWorktrees();
  }, [
    refreshTick, selectedId, selectedRunId, subTab, worktreesOpen, selectedWf?.repoPath,
    loadRunsAndSnapshots, loadRunDetail, loadRunAnalyses, loadWorktrees,
  ]);

  const handleRun = async () => {
    if (!selectedWf) return;
    pendingAlertAutoTabRef.current = false;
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
        resetStreamUI();
        loadedRunIdRef.current = null;
        setSelectedRunId(null);
      }
      onNotify(true, '已删除该条运行记录');
      const tasks: Promise<unknown>[] = [loadRunsAndSnapshots(targetWfId), loadWorkflows()];
      if (!wasSelected && selectedRunIdRef.current) tasks.push(loadRunDetail(selectedRunIdRef.current));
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
  const displayClusters = isCrossRunSearch ? searchResults : runDetail?.clusters ?? [];

  const filteredClusters = useMemo(
    () => filterClustersForView(displayClusters, { isCrossRunSearch, sev: clusterSev, diffMode: clusterDiffMode }),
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

  const beginAIStream = (target: string, prompt: string, pendingNew: boolean) => {
    abortInFlightAI();
    const ctrl = new AbortController();
    aiAbortRef.current = ctrl;
    if (pendingNew) setActiveAnalysisId('__pending_new__');
    setAiChatError('');
    setPendingChatPrompt(prompt);
    setStreamingReply('');
    setStreamingModel(aiBadge.label);
    setStreamingSteps([]);
    setSubTab('ai');
    const reqId = ++analyzeReqRef.current;
    setAnalyzingTarget(target);
    return { reqId, signal: ctrl.signal };
  };

  const buildStreamCallbacks = (reqId: number, signal: AbortSignal) => ({
    signal,
    onMeta: (m: { analysisId?: string; model?: string }) => {
      if (reqId !== analyzeReqRef.current) return;
      if (m.analysisId) streamingAnalysisIdRef.current = m.analysisId;
      if (m.model) setStreamingModel(m.model);
    },
    onToolStep: (steps: AIToolStep[]) => {
      if (reqId === analyzeReqRef.current) setStreamingSteps(steps);
    },
    onDelta: (delta: string) => {
      if (reqId === analyzeReqRef.current) scheduleStreamDelta(delta);
    },
  });

  const finalizeStreamRequest = (reqId: number) => {
    if (reqId !== analyzeReqRef.current) return;
    if (streamRafRef.current) {
      window.cancelAnimationFrame(streamRafRef.current);
      streamRafRef.current = 0;
    }
    aiAbortRef.current = null;
    streamBufRef.current = '';
    streamingAnalysisIdRef.current = '';
    resetStreamUI();
  };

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
    resetStreamUI();

    if (!runId) return;
    if (!partial) {
      setActiveAnalysisId((cur) => (cur === '__pending_new__' ? analyses[0]?.id ?? null : cur));
      return;
    }

    const patch = buildStoppedAnalysisPatch({
      sessionBeforeStop, workflowId: selectedIdRef.current ?? '', runId, preallocId,
      targetBeforeStop, promptUsed, modelUsed, partialText: partial, completedSteps,
    });
    setAnalyses(patch.applyToAnalyses);
    if (!sessionBeforeStop) setActiveAnalysisId(patch.expectedId);

    // 有界退避轮询直至后端 saveCtx 事务提交完毕，绑定 stopEpoch 防止用户立即发起新流时被旧对账覆盖。
    setReconcilingStop(true);
    const delays = [80, 220, 500, 1100];
    const pollReconcile = (attempt: number) => {
      syncStopTimerRef.current = window.setTimeout(async () => {
        syncStopTimerRef.current = 0;
        if (selectedRunIdRef.current !== runId || analyzeReqRef.current !== stopEpoch) {
          if (analyzeReqRef.current === stopEpoch) setReconcilingStop(false);
          return;
        }
        try {
          const list = await api.listRunAnalyses(runId);
          if (selectedRunIdRef.current !== runId || analyzeReqRef.current !== stopEpoch) return;
          const matched = sessionBeforeStop
            ? list.find((a) => a.id === sessionBeforeStop.id && (a.messages?.length ?? 0) >= patch.expectedMsgLen)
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
    analyzingTarget, pendingChatPrompt, streamingModel, streamingSteps,
    aiBadge.label, activeAnalysis, analyses, abortInFlightAI, resetStreamUI, loadRunAnalyses,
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
    const targetCluster = clusterId ? (runDetail?.clusters ?? []).find((c) => c.id === clusterId) : undefined;
    const optimisticPrompt = targetCluster
      ? `请分析这条日志聚类（×${targetCluster.count}）：${clusterHeadline(targetCluster)}`
      : '请结合本次运行的日志聚类与代码变更快照进行整体诊断解读';

    // 点击解读立即切换至专属 AI 对话页并开启 SSE 实时流式输出。
    const { reqId, signal } = beginAIStream(clusterId ?? '__run__', optimisticPrompt, true);
    try {
      const saved = await api.analyzeRunStream(runId, { clusterId, ...buildStreamCallbacks(reqId, signal) });
      if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId) return;
      setAnalyses((prev) => [saved, ...prev.filter((a) => a.id !== saved.id)]);
      setActiveAnalysisId(saved.id);
    } catch (e) {
      if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId || isAbortError(e)) return;
      setAiChatError(errorMessage(e, 'AI 解读失败'));
      setActiveAnalysisId((cur) => (cur === '__pending_new__' ? analyses[0]?.id ?? null : cur));
      if (e instanceof ApiError && e.status === 428) onOpenAISettings();
    } finally {
      finalizeStreamRequest(reqId);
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
    const currentSession = activeAnalysis && !activeAnalysis.id.startsWith('ai-pending-') ? activeAnalysis : null;
    const { reqId, signal } = beginAIStream('__chat__', trimmed, !currentSession);
    try {
      if (currentSession) {
        const updated = await api.replyRunAnalysisStream(
          runId, currentSession.id, trimmed, buildStreamCallbacks(reqId, signal),
        );
        if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId) return;
        setAnalyses((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
        setActiveAnalysisId(updated.id);
      } else {
        const created = await api.analyzeRunStream(runId, {
          question: trimmed, ...buildStreamCallbacks(reqId, signal),
        });
        if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId) return;
        setAnalyses((prev) => [created, ...prev.filter((a) => a.id !== created.id)]);
        setActiveAnalysisId(created.id);
      }
    } catch (e) {
      if (reqId !== analyzeReqRef.current || selectedRunIdRef.current !== runId || isAbortError(e)) return;
      setAiChatError(errorMessage(e, '发送对话失败'));
      setActiveAnalysisId((cur) => (cur === '__pending_new__' ? analyses[0]?.id ?? null : cur));
      if (e instanceof ApiError && e.status === 428) onOpenAISettings();
    } finally {
      finalizeStreamRequest(reqId);
    }
  };

  const copyClusterReport = async (list?: ErrorCluster[]) => {
    const report = buildClusterReportText({
      clusters: list ?? filteredClusters,
      workflowName: selectedWf?.name ?? '',
      containerName: selectedWf?.containerName ?? '',
      run: runDetail?.run,
      snapshot: !isCrossRunSearch ? runDetail?.snapshot : undefined,
      crossRunQuery: isCrossRunSearch && !list ? deferredQuery.trim() : undefined,
    });
    await copyWithNotify(report, '已复制脱敏报告，可直接粘贴给 AI 排查', onNotify);
  };

  const openEditSelected = () => {
    if (!selectedWf) return;
    setEditing(selectedWf);
    setModalOpen(true);
  };

  const openCreateModal = () => {
    setEditing(null);
    setModalOpen(true);
  };

  const { selectedHost, runBlockedByHost, selectedAutoLabel, tailOptions, sinceOptions } =
    describeWorkflowRunMeta(selectedWf, resolveHost);
  const clusterTabCount = isCrossRunSearch ? filteredClusters.length : activeRunClusters.length;
  const currentSnapAlign = useMemo(() => describeSnapshotAlignment(runDetail?.snapshot), [runDetail?.snapshot]);

  const {
    containerRef: detailTabsRef,
    setTabRef: setDetailTabRef,
    indicator: detailTabIndicator,
    animate: animateDetailTabs,
  } = useSlidingTabIndicator<SubTab>(subTab, [
    Boolean(selectedWf),
    Boolean(runDetail),
    selectedId,
    runs.length,
    clusterTabCount,
    snapshots.length,
    analyses.length,
    isCrossRunSearch,
  ]);

  return (
    <div className="flex h-full overflow-hidden">
      <WorkflowSidebar
        workflows={workflows} selectedId={selectedId} activeServerId={activeServerId}
        loadingList={loadingList} listQuery={listQuery} listFilter={listFilter}
        onlyCurrentHost={onlyCurrentHost} resolveHost={resolveHost}
        onSelectWorkflow={(id) => {
          pendingAlertAutoTabRef.current = false;
          setSelectedId(id);
        }}
        onListQueryChange={setListQuery}
        onListFilterChange={setListFilter}
        onToggleOnlyCurrentHost={() => setOnlyCurrentHost((v) => !v)}
        onCreateWorkflow={openCreateModal}
      />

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
                  <SpecularButton type="button" onClick={openCreateModal} className="h-8 px-4 text-xs">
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
                    <h1 className="truncate text-base font-semibold tracking-tight text-fg">{selectedWf.name}</h1>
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
                        <button type="button" onClick={openEditSelected} className="font-medium text-accent-fg hover:underline">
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
                      <span
                        className="font-mono-code min-w-0 truncate rounded-sm bg-sunken px-1.5 py-0.5 text-xs text-fg-2"
                        title={selectedWf.containerName}
                      >
                        {selectedWf.containerName}
                      </span>
                    )}
                    {selectedWf.repoPath && (
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1" title={selectedWf.repoPath}>
                        <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                        <span className="font-mono-code min-w-0 truncate text-xs text-fg-3">{selectedWf.repoPath}</span>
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
                    size="xs" ariaLabel="采集日志行数" title="临时覆盖本次运行采集行数"
                    value={tailOverride} onChange={setTailOverride} options={tailOptions}
                  />
                  <Select
                    size="xs" ariaLabel="采集时间范围"
                    title="临时覆盖本次运行时间范围（显式选择时间窗时不再受默认小行数截断）"
                    value={sinceOverride} onChange={setSinceOverride} options={sinceOptions}
                  />
                  {isRunning ? (
                    <button type="button" disabled={canceling} onClick={() => void handleCancel()} className="dv-btn-danger h-7 px-2.5 text-xs">
                      {canceling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
                      <span>{canceling ? '取消中…' : '取消运行'}</span>
                    </button>
                  ) : (
                    <button
                      type="button" disabled={triggering || runBlockedByHost}
                      title={runBlockedByHost ? '请先点击「编辑」绑定目标主机' : '按当前参数运行工作流'}
                      onClick={() => void handleRun()} className="dv-btn-primary h-7 px-2.5 text-xs"
                    >
                      {triggering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      <span>运行</span>
                    </button>
                  )}
                  <button type="button" onClick={openEditSelected} className="dv-btn-secondary h-7 px-2.5 text-xs">
                    <Pencil className="h-3.5 w-3.5" />
                    <span>编辑</span>
                  </button>
                  <button type="button" onClick={() => void handleDelete()} className="dv-btn-danger h-7 px-2.5 text-xs" title="删除工作流">
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>删除</span>
                  </button>
                </div>
              </div>

              <div
                ref={detailTabsRef} role="tablist" aria-label="工作流详情标签页"
                className="dv-no-scrollbar relative flex items-center gap-4 overflow-x-auto pr-1"
              >
                {(
                  [
                    ['runs', '执行与步骤', Activity, runs.length > 0 ? `${runs.length}` : null],
                    ['clusters', '日志聚类', AlertTriangle, isCrossRunSearch ? `命中 ${clusterTabCount}` : runDetail ? `本次 ${clusterTabCount}` : null],
                    ['snapshots', 'Git 快照', GitBranch, snapshots.length > 0 ? `${snapshots.length}` : null],
                    ['ai', 'AI 对话', Sparkles, analyses.length > 0 ? `${analyses.length}` : null],
                  ] as const
                ).map(([key, label, Icon, badgeText]) => {
                  const active = subTab === key;
                  return (
                    <button
                      key={key} ref={setDetailTabRef(key)} type="button" role="tab" aria-selected={active}
                      onClick={() => {
                        pendingAlertAutoTabRef.current = false;
                        setSubTab(key);
                      }}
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
                    style={{ width: `${detailTabIndicator.width}px`, transform: `translate3d(${detailTabIndicator.left}px, 0, 0)` }}
                  />
                )}
              </div>
            </div>

            {subTab === 'ai' ? (
              <div className="min-h-0 flex-1 overflow-hidden">
                <AIAnalysisPanel
                  aiReady={aiBadge.active} modelLabel={aiBadge.label}
                  workflowName={selectedWf.name} hasRun={Boolean(runDetail)}
                  activeClusterCount={activeRunClusters.length}
                  analyses={analyses} activeAnalysis={activeAnalysis}
                  clusters={runDetail?.clusters ?? []}
                  busy={analyzingTarget !== null} reconciling={reconcilingStop} deleting={deletingAnalysis}
                  pendingQuestion={pendingChatPrompt} streamingReply={streamingReply}
                  streamingModel={streamingModel} streamingSteps={streamingSteps}
                  errorMsg={aiChatError || analysesError}
                  onSelectAnalysis={(id) => { setAiChatError(''); setActiveAnalysisId(id); }}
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
                          if (lastAIActionRef.current) lastAIActionRef.current();
                          else if (activeRunClusters.length > 0) void handleAnalyze(undefined, true);
                        }
                      : analysesError && selectedRunId
                        ? () => void loadRunAnalyses(selectedRunId)
                        : undefined
                  }
                  onDismissError={() => { setAiChatError(''); setAnalysesError(''); }}
                  onNotify={onNotify}
                />
              </div>
            ) : (
              <div ref={mainScrollRef} className="min-h-0 flex-1 overflow-y-auto bg-surface-2 p-5">
                {subTab === 'runs' && (
                  <WorkflowRunsTab
                    runs={runs} selectedRunId={selectedRunId} runDetail={runDetail}
                    detailLoading={detailLoading} detailError={detailError}
                    deletingRunId={deletingRunId} triggering={triggering}
                    runBlockedByHost={runBlockedByHost} selectedHost={selectedHost}
                    expandedDiffIds={expandedDiffIds} activeRunClusters={activeRunClusters}
                    currentSnapAlign={currentSnapAlign} analyzingTarget={analyzingTarget}
                    aiReady={aiBadge.active}
                    onSelectRun={(id) => {
                      pendingAlertAutoTabRef.current = false;
                      setSelectedRunId(id);
                    }}
                    onDeleteRun={(r) => void handleDeleteRun(r)}
                    onRetryLoadDetail={(runId) => void loadRunDetail(runId)}
                    onTriggerRun={() => void handleRun()} onEditWorkflow={openEditSelected}
                    onSwitchSubTab={setSubTab}
                    onToggleDiff={(stepId) => setExpandedDiffIds((prev) => ({ ...prev, [stepId]: !prev[stepId] }))}
                    onAnalyzeRun={() => void handleAnalyze()}
                    onCopyClusterReport={(list) => void copyClusterReport(list)}
                  />
                )}

                {subTab === 'clusters' && (
                  <WorkflowClustersTab
                    workflow={selectedWf} runs={runs} selectedRunId={selectedRunId}
                    runDetail={runDetail} detailLoading={detailLoading} detailError={detailError}
                    analyses={analyses} analysesError={analysesError} analyzingTarget={analyzingTarget}
                    clusterQuery={clusterQuery} clusterSev={clusterSev} clusterDiffMode={clusterDiffMode}
                    isCrossRunSearch={isCrossRunSearch} searchingClusters={searchingClusters}
                    searchError={searchError} filteredClusters={filteredClusters}
                    activeRunClusters={activeRunClusters} currentSnapAlign={currentSnapAlign}
                    onNotify={onNotify} onClusterQueryChange={setClusterQuery}
                    onClusterSevChange={setClusterSev} onClusterDiffModeChange={setClusterDiffMode}
                    onAnalyze={(clusterId) => void handleAnalyze(clusterId)}
                    onCopyClusterReport={() => void copyClusterReport()}
                    onSelectRun={(id) => {
                      pendingAlertAutoTabRef.current = false;
                      setSelectedRunId(id);
                    }}
                    onEditWorkflow={openEditSelected}
                    onRetryLoadDetail={(runId) => void loadRunDetail(runId)}
                    onOpenAITab={() => setSubTab('ai')}
                    onSwitchToRuns={() => setSubTab('runs')}
                    onOpenSourcePreview={setSourceTarget}
                  />
                )}

                {subTab === 'snapshots' && (
                  <WorkflowSnapshotsTab
                    repoPath={selectedWf.repoPath} snapshots={snapshots}
                    worktreesOpen={worktreesOpen} worktrees={worktrees}
                    wtBranch={wtBranch} wtLoading={wtLoading} wtMutating={wtMutating} wtError={wtError}
                    onNotify={onNotify} onWtBranchChange={setWtBranch}
                    onToggleWorktreesOpen={() => setWorktreesOpen((v) => !v)}
                    onAddWorktree={() => void handleAddWorktree()}
                    onRefreshWorktrees={() => void loadWorktrees()}
                    onRemoveWorktree={(wt) => void handleRemoveWorktree(wt)}
                  />
                )}
              </div>
            )}
          </>
        )}
      </main>

      <SourcePreviewModal
        target={sourceTarget}
        snapshot={
          sourceTarget && (!sourceTarget.runId || sourceTarget.runId === runDetail?.run.id)
            ? runDetail?.snapshot
            : undefined
        }
        onClose={() => setSourceTarget(null)}
        onNotify={onNotify}
      />

      <WorkflowModal
        open={modalOpen} editing={editing} servers={servers} defaultServerId={activeServerId}
        onClose={() => setModalOpen(false)}
        onSaved={(wf) => {
          pendingAlertAutoTabRef.current = false;
          void loadWorkflows();
          setSelectedId(wf.id);
        }}
      />
    </div>
  );
}
