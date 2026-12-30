import { consumeSSEStream, upsertToolStep, type AISSEEvent } from './aiStream.ts';

function applyToolStepEvent(
  ev: AISSEEvent,
  steps: AIToolStep[],
  onToolStep?: (steps: AIToolStep[]) => void,
): AIToolStep[] | null {
  if (ev.type === 'tool_call' && ev.tool) {
    const next = upsertToolStep(steps, {
      callId: ev.callId,
      tool: ev.tool,
      label: ev.label || ev.tool,
      ok: true,
      running: true,
    });
    onToolStep?.(next);
    return next;
  }
  if (ev.type === 'tool_result' && ev.tool) {
    const next = upsertToolStep(steps, {
      callId: ev.callId,
      tool: ev.tool,
      label: ev.label || ev.tool,
      summary: ev.summary,
      ok: ev.ok !== false,
      durationMs: ev.durationMs,
      running: false,
    });
    onToolStep?.(next);
    return next;
  }
  return null;
}
import type {
  AIAnalysis,
  AIChatMessage,
  AIConfigInput,
  AIPreset,
  AIProviderInput,
  AIProviderView,
  AITestResult,
  AIToolStep,
  AIWorkspacePatch,
  AIWorkspaceView,
  ContainerAction,
  ContainerCreateInput,
  ContainerDetail,
  ContainerStats,
  ContainerSummary,
  DBConnInput,
  DBConnView,
  DBDatabaseSummary,
  DBEngineType,
  DBExportFormat,
  DBMutateRowsInput,
  DBMutateRowsResult,
  DBSqlExecuteInput,
  DBSqlExecuteResult,
  DBSqlHistoryEntry,
  DBSqlScript,
  DBSqlScriptInput,
  DBTableDetail,
  DBTableRowsQuery,
  DBTableRowsResult,
  DBTableSummary,
  DBTestResult,
  DiscoveredDBContainer,
  RedisDeleteInput,
  RedisDeleteResult,
  RedisExecInput,
  RedisExecResult,
  RedisKeyDetail,
  RedisKeyDetailInput,
  RedisKeySetInput,
  RedisRenameInput,
  RedisScanInput,
  RedisScanResult,
  RedisServerSummary,
  RedisTTLInput,
  FileBookmark,
  FileDeleteBatchResult,
  FileEntry,
  FileListResult,
  FileReadResult,
  FileWriteResult,
  HealthInfo,
  HostInspectResult,
  HostMetrics,
  ImageSummary,
  LocalFSListResult,
  LocalUploadCheckResult,
  MCPInfo,
  NetworkSummary,
  OpenIDEResult,
  PruneResult,
  ServerInfo,
  ServerInput,
  ServerView,
  StackConfigResult,
  StackSummary,
  TerminalHistoryEntry,
  TerminalSnippet,
  TerminalSnippetInput,
  TerminalSnippetScope,
  TunnelCreateInput,
  TunnelView,
  VolumeSummary,
  ErrorCluster,
  GitRepoRefsResult,
  GitSourceExcerpt,
  GitWorktree,
  ReleaseSnapshot,
  WorkflowInput,
  WorkflowItem,
  WorkflowRun,
  WorkflowRunDetail,
} from './types';

function parseApiError(text: string, status: number, fallbackPrefix = '请求失败'): ApiError {
  if (text) {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; code?: unknown };
      if (typeof parsed.error === 'string' && parsed.error) {
        return new ApiError(parsed.error, status, typeof parsed.code === 'string' ? parsed.code : undefined);
      }
    } catch {
      const clean = text.trim();
      if (clean && !clean.startsWith('<')) {
        return new ApiError(clean.slice(0, 300), status);
      }
    }
  }
  return new ApiError(`${fallbackPrefix} (${status})`, status);
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    ...init,
    headers: {
      ...headers,
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 204) {
    return undefined as T;
  }
  const text = await res.text();
  if (!res.ok) {
    throw parseApiError(text, res.status);
  }
  if (!text) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError('服务响应格式异常', res.status);
  }
}

async function requestList<T>(url: string, init?: RequestInit): Promise<T[]> {
  const data = await request<T[] | null>(url, init);
  return Array.isArray(data) ? data : [];
}

async function streamSSE(
  url: string,
  body: unknown,
  opts: {
    signal?: AbortSignal;
    onEvent: (ev: AISSEEvent) => void;
  },
): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: opts.signal,
  });
  if (!res.ok) {
    const text = await res.text();
    throw parseApiError(text, res.status);
  }
  if (!res.body) {
    throw new ApiError('服务端未返回流式数据通道', res.status);
  }
  await consumeSSEStream(res.body, (ev) => {
    if (ev.type === 'error') {
      throw new ApiError(ev.error || '流式请求处理失败', 502);
    }
    opts.onEvent(ev);
  });
}

const enc = encodeURIComponent;

/** 带 HTTP 状态码与可选错误码的 API 错误（如 SFTP 上传 409 冲突、dir_not_empty 等）。 */
export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function buildWsUrl(path: string, params?: Record<string, string | number | boolean>): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const qs = params
    ? '?' +
      Object.entries(params)
        .map(([k, v]) => `${enc(k)}=${enc(String(v))}`)
        .join('&')
    : '';
  return `${proto}//${window.location.host}${path}${qs}`;
}

export const api = {
  getAppInfo: () => request<HealthInfo>('/api/app/info'),
  shutdownApp: () => request<{ status: string }>('/api/app/shutdown', { method: 'POST' }),

  listServers: () => requestList<ServerView>('/api/servers'),
  createServer: (input: ServerInput) =>
    request<ServerView>('/api/servers', { method: 'POST', body: JSON.stringify(input) }),
  updateServer: (id: string, input: ServerInput) =>
    request<ServerView>(`/api/servers/${enc(id)}`, { method: 'PUT', body: JSON.stringify(input) }),
  deleteServer: (id: string) =>
    request<void>(`/api/servers/${enc(id)}`, { method: 'DELETE' }),
  testServer: (input: ServerInput) =>
    request<ServerInfo>('/api/servers/test', { method: 'POST', body: JSON.stringify(input) }),
  resetServerHostKey: (id: string) =>
    request<{ removed: boolean }>(`/api/servers/${enc(id)}/host-key`, { method: 'DELETE' }),
  resetHostKeyByAddr: (host: string, port: number, scopedKey?: string) =>
    request<{ removed: boolean }>('/api/servers/host-key/reset', {
      method: 'POST',
      body: JSON.stringify(scopedKey ? { host, port, scopedKey } : { host, port }),
    }),

  getInfo: (serverId: string) => request<ServerInfo>(`/api/servers/${enc(serverId)}/info`),
  getHostMetrics: (serverId: string) =>
    request<HostMetrics>(`/api/servers/${enc(serverId)}/host-metrics`),
  getHostInspect: (serverId: string) =>
    request<HostInspectResult>(`/api/servers/${enc(serverId)}/host-inspect`),

  // SSH 本地端口转发隧道
  listTunnels: () => requestList<TunnelView>('/api/tunnels'),
  createTunnel: (serverId: string, input: TunnelCreateInput) =>
    request<TunnelView>(`/api/servers/${enc(serverId)}/tunnels`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  stopTunnel: (tunnelId: string) =>
    request<void>(`/api/tunnels/${enc(tunnelId)}`, { method: 'DELETE' }),

  // 容器管理
  listContainers: (serverId: string, all = true) =>
    requestList<ContainerSummary>(`/api/servers/${enc(serverId)}/containers?all=${all}`),
  createContainer: (serverId: string, input: ContainerCreateInput) =>
    request<{ id: string }>(`/api/servers/${enc(serverId)}/containers`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  removeContainer: (serverId: string, cid: string, force = true) =>
    request<void>(`/api/servers/${enc(serverId)}/containers/${enc(cid)}?force=${force}`, {
      method: 'DELETE',
    }),
  inspectContainer: (serverId: string, cid: string) =>
    request<ContainerDetail>(`/api/servers/${enc(serverId)}/containers/${enc(cid)}`),
  containerAction: (serverId: string, cid: string, action: ContainerAction) =>
    request<{ status: string }>(
      `/api/servers/${enc(serverId)}/containers/${enc(cid)}/${action}`,
      { method: 'POST' },
    ),
  getStats: (serverId: string, cid: string) =>
    request<ContainerStats>(`/api/servers/${enc(serverId)}/containers/${enc(cid)}/stats`),
  downloadLogsBlob: async (serverId: string, cid: string, tail: number): Promise<Blob> => {
    const res = await fetch(`/api/servers/${enc(serverId)}/containers/${enc(cid)}/logs/download?tail=${tail}`);
    if (!res.ok) {
      const text = await res.text();
      throw parseApiError(text, res.status, '下载失败');
    }
    return res.blob();
  },
  diagnoseContainerLogsStream: async (
    serverId: string,
    cid: string,
    input: {
      containerName: string;
      image?: string;
      status?: string;
      filterDesc?: string;
      lines: string[];
      messages?: AIChatMessage[];
      question?: string;
    },
    opts: {
      signal?: AbortSignal;
      onMeta?: (meta: { model?: string; lineCount?: number; errCount?: number; warnCount?: number }) => void;
      onToolStep?: (steps: AIToolStep[]) => void;
      onDelta: (delta: string) => void;
    },
  ): Promise<{ reply: string; model: string; steps: AIToolStep[] }> => {
    let reply = '';
    let model = '';
    let steps: AIToolStep[] = [];
    await streamSSE(`/api/servers/${enc(serverId)}/containers/${enc(cid)}/logs/diagnose/stream`, input, {
      signal: opts.signal,
      onEvent: (ev) => {
        if (ev.type === 'meta') {
          if (ev.model) model = ev.model;
          opts.onMeta?.({
            model: ev.model,
            lineCount: ev.lineCount,
            errCount: ev.errCount,
            warnCount: ev.warnCount,
          });
        } else {
          const nextSteps = applyToolStepEvent(ev, steps, opts.onToolStep);
          if (nextSteps) {
            steps = nextSteps;
          } else if (ev.type === 'delta' && typeof ev.text === 'string') {
            reply += ev.text;
            opts.onDelta(ev.text);
          } else if (ev.type === 'done') {
            if (typeof ev.reply === 'string') reply = ev.reply;
            if (ev.model) model = ev.model;
            if (Array.isArray(ev.steps)) steps = ev.steps;
          }
        }
      },
    });
    return { reply, model, steps };
  },
  logsWsUrl: (serverId: string, cid: string, tail: number, timestamps = true) =>
    buildWsUrl(`/api/servers/${enc(serverId)}/containers/${enc(cid)}/logs/ws`, { tail, timestamps }),
  execWsUrl: (serverId: string, cid: string, shell: string, cols: number, rows: number) =>
    buildWsUrl(`/api/servers/${enc(serverId)}/containers/${enc(cid)}/exec/ws`, { shell, cols, rows }),
  hostTerminalWsUrl: (serverId: string, shell: string, cwd: string, cols: number, rows: number) => {
    const params: Record<string, string | number> = { shell, cols, rows };
    if (cwd) params.cwd = cwd;
    return buildWsUrl(`/api/servers/${enc(serverId)}/terminal/ws`, params);
  },
  listTerminalHistory: (serverId: string, q = '', limit = 120) => {
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    if (limit > 0) qs.set('limit', String(limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestList<TerminalHistoryEntry>(`/api/servers/${enc(serverId)}/terminal/history${suffix}`);
  },
  recordTerminalHistory: (serverId: string, command: string) =>
    request<{ saved: boolean }>(`/api/servers/${enc(serverId)}/terminal/history`, {
      method: 'POST',
      body: JSON.stringify({ command }),
    }),
  deleteTerminalHistory: (serverId: string, command?: string) =>
    request<void>(
      `/api/servers/${enc(serverId)}/terminal/history${command ? `?command=${enc(command)}` : ''}`,
      { method: 'DELETE' },
    ),
  listTerminalSnippets: (scope?: TerminalSnippetScope) =>
    requestList<TerminalSnippet>(`/api/terminal/snippets${scope ? `?scope=${enc(scope)}` : ''}`),
  createTerminalSnippet: (input: TerminalSnippetInput) =>
    request<TerminalSnippet>('/api/terminal/snippets', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateTerminalSnippet: (id: string, input: TerminalSnippetInput) =>
    request<TerminalSnippet>(`/api/terminal/snippets/${enc(id)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  deleteTerminalSnippet: (id: string) =>
    request<void>(`/api/terminal/snippets/${enc(id)}`, { method: 'DELETE' }),

  // 镜像管理
  listImages: (serverId: string, signal?: AbortSignal) =>
    requestList<ImageSummary>(`/api/servers/${enc(serverId)}/images`, { signal }),
  pullImage: (serverId: string, image: string) =>
    request<{ status: string; message: string }>(`/api/servers/${enc(serverId)}/images/pull`, {
      method: 'POST',
      body: JSON.stringify({ image }),
    }),
  removeImage: (serverId: string, imgId: string, force = false) =>
    request<void>(`/api/servers/${enc(serverId)}/images/${enc(imgId)}?force=${force}`, {
      method: 'DELETE',
    }),
  pruneImages: (serverId: string) =>
    request<PruneResult>(`/api/servers/${enc(serverId)}/images/prune`, { method: 'POST' }),

  // 数据卷管理
  listVolumes: (serverId: string, signal?: AbortSignal) =>
    requestList<VolumeSummary>(`/api/servers/${enc(serverId)}/volumes`, { signal }),
  createVolume: (serverId: string, name: string, driver = 'local') =>
    request<VolumeSummary>(`/api/servers/${enc(serverId)}/volumes`, {
      method: 'POST',
      body: JSON.stringify({ name, driver }),
    }),
  removeVolume: (serverId: string, name: string, force = false) =>
    request<void>(`/api/servers/${enc(serverId)}/volumes/${enc(name)}?force=${force}`, {
      method: 'DELETE',
    }),
  pruneVolumes: (serverId: string) =>
    request<PruneResult>(`/api/servers/${enc(serverId)}/volumes/prune`, { method: 'POST' }),

  // 网络管理
  listNetworks: (serverId: string, signal?: AbortSignal) =>
    requestList<NetworkSummary>(`/api/servers/${enc(serverId)}/networks`, { signal }),
  createNetwork: (
    serverId: string,
    input: { name: string; driver: string; subnet?: string; gateway?: string; internal?: boolean },
  ) =>
    request<{ id: string }>(`/api/servers/${enc(serverId)}/networks`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  removeNetwork: (serverId: string, nid: string) =>
    request<void>(`/api/servers/${enc(serverId)}/networks/${enc(nid)}`, { method: 'DELETE' }),
  pruneNetworks: (serverId: string) =>
    request<PruneResult>(`/api/servers/${enc(serverId)}/networks/prune`, { method: 'POST' }),

  // 编排栈（Compose）
  listStacks: (serverId: string, signal?: AbortSignal) =>
    requestList<StackSummary>(`/api/servers/${enc(serverId)}/stacks`, { signal }),
  getStackConfig: (serverId: string, name: string) =>
    request<StackConfigResult>(`/api/servers/${enc(serverId)}/stacks/${enc(name)}/config`),
  stackAction: (serverId: string, name: string, action: ContainerAction) =>
    request<{ status: string }>(
      `/api/servers/${enc(serverId)}/stacks/${enc(name)}/${action}`,
      { method: 'POST' },
    ),
  downStack: (serverId: string, name: string) =>
    request<{ status: string; output: string }>(
      `/api/servers/${enc(serverId)}/stacks/${enc(name)}/down`,
      { method: 'POST' },
    ),
  deployStack: (
    serverId: string,
    input: { name: string; yaml: string; workingDir?: string; configFile?: string; pull?: boolean },
  ) =>
    request<{ status: string; output: string }>(`/api/servers/${enc(serverId)}/stacks/deploy`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // 工作台（工作流、快照、聚类、Worktree）
  listWorkflows: () => requestList<WorkflowItem>('/api/workbench/workflows'),
  createWorkflow: (input: WorkflowInput) =>
    request<WorkflowItem>('/api/workbench/workflows', { method: 'POST', body: JSON.stringify(input) }),
  updateWorkflow: (id: string, input: WorkflowInput) =>
    request<WorkflowItem>(`/api/workbench/workflows/${enc(id)}`, { method: 'PUT', body: JSON.stringify(input) }),
  deleteWorkflow: (id: string) =>
    request<void>(`/api/workbench/workflows/${enc(id)}`, { method: 'DELETE' }),
  startWorkflowRun: (id: string, params: { tail?: number; since?: string; confirmWrite?: boolean }) =>
    request<WorkflowRun>(`/api/workbench/workflows/${enc(id)}/runs`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  listWorkflowRuns: (id: string) =>
    requestList<WorkflowRun>(`/api/workbench/workflows/${enc(id)}/runs`),
  getWorkflowRun: (runId: string) =>
    request<WorkflowRunDetail>(`/api/workbench/runs/${enc(runId)}`),
  cancelWorkflowRun: (runId: string) =>
    request<{ status: string }>(`/api/workbench/runs/${enc(runId)}/cancel`, { method: 'POST' }),
  deleteWorkflowRun: (runId: string) =>
    request<void>(`/api/workbench/runs/${enc(runId)}`, { method: 'DELETE' }),
  searchClusters: (params: { q?: string; severity?: string; workflowId?: string; runId?: string }) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.severity && params.severity !== 'ALL') qs.set('severity', params.severity);
    if (params.workflowId) qs.set('workflowId', params.workflowId);
    if (params.runId) qs.set('runId', params.runId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestList<ErrorCluster>(`/api/workbench/clusters${suffix}`);
  },
  listSnapshots: (workflowId?: string) =>
    requestList<ReleaseSnapshot>(
      `/api/workbench/snapshots${workflowId ? `?workflowId=${enc(workflowId)}` : ''}`,
    ),
  listGitRefs: (repoPath: string, signal?: AbortSignal) =>
    request<GitRepoRefsResult>(`/api/workbench/git/refs?repoPath=${enc(repoPath)}`, { signal }),
  getGitSource: (
    params: {
      workflowId: string;
      runId?: string;
      ref?: string;
      hint: string;
      line?: number;
      context?: number;
    },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    qs.set('workflowId', params.workflowId);
    qs.set('hint', params.hint);
    if (params.runId) qs.set('runId', params.runId);
    if (params.ref) qs.set('ref', params.ref);
    if (params.line && params.line > 0) qs.set('line', String(params.line));
    if (params.context && params.context > 0) qs.set('context', String(params.context));
    return request<GitSourceExcerpt>(`/api/workbench/git/source?${qs.toString()}`, { signal });
  },
  openGitSourceInIDE: (input: {
    workflowId: string;
    path: string;
    line?: number;
    editor?: string;
  }) =>
    request<OpenIDEResult>('/api/workbench/git/open-ide', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  listWorktrees: (repoPath: string) =>
    requestList<GitWorktree>(`/api/workbench/git/worktrees?repoPath=${enc(repoPath)}`),
  addWorktree: (input: { repoPath: string; ref?: string; branch?: string }) =>
    request<GitWorktree>('/api/workbench/git/worktrees', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  removeWorktree: (input: { repoPath: string; worktreePath: string }) =>
    request<void>(
      `/api/workbench/git/worktrees?repoPath=${enc(input.repoPath)}&worktreePath=${enc(input.worktreePath)}`,
      { method: 'DELETE' },
    ),

  // AI 多供应商工作区、设置及持久化的运行/聚类诊断记录
  getAIPresets: () => requestList<AIPreset>('/api/ai/presets'),
  getAIWorkspace: () => request<AIWorkspaceView>('/api/ai/workspace'),
  updateAIWorkspace: (patch: AIWorkspacePatch) =>
    request<AIWorkspaceView>('/api/ai/workspace', { method: 'PUT', body: JSON.stringify(patch) }),
  addAIProvider: (input: AIProviderInput) =>
    request<AIProviderView>('/api/ai/providers', { method: 'POST', body: JSON.stringify(input) }),
  updateAIProvider: (id: string, input: AIProviderInput) =>
    request<AIProviderView>(`/api/ai/providers/${enc(id)}`, { method: 'PUT', body: JSON.stringify(input) }),
  deleteAIProvider: (id: string) =>
    request<AIWorkspaceView>(`/api/ai/providers/${enc(id)}`, { method: 'DELETE' }),
  testAIConfig: (input: AIConfigInput) =>
    request<AITestResult>('/api/ai/test', { method: 'POST', body: JSON.stringify(input) }),
  analyzeRunStream: async (
    runId: string,
    opts: {
      clusterId?: string;
      question?: string;
      signal?: AbortSignal;
      onMeta?: (meta: { analysisId?: string; model?: string; promptSummary?: string }) => void;
      onToolStep?: (steps: AIToolStep[]) => void;
      onDelta: (delta: string) => void;
    },
  ): Promise<AIAnalysis> => {
    let saved: AIAnalysis | null = null;
    let steps: AIToolStep[] = [];
    await streamSSE(
      `/api/workbench/runs/${enc(runId)}/analyze/stream`,
      {
        ...(opts.clusterId ? { clusterId: opts.clusterId } : {}),
        ...(opts.question ? { question: opts.question } : {}),
      },
      {
        signal: opts.signal,
        onEvent: (ev) => {
          if (ev.type === 'meta') {
            opts.onMeta?.({
              analysisId: ev.analysisId,
              model: ev.model,
              promptSummary: ev.promptSummary,
            });
          } else {
            const nextSteps = applyToolStepEvent(ev, steps, opts.onToolStep);
            if (nextSteps) {
              steps = nextSteps;
            } else if (ev.type === 'delta' && typeof ev.text === 'string') {
              opts.onDelta(ev.text);
            } else if (ev.type === 'done' && ev.analysis) {
              saved = ev.analysis;
            }
          }
        },
      },
    );
    if (!saved) {
      throw new ApiError('流式诊断未返回保存结果', 502);
    }
    return saved;
  },
  replyRunAnalysisStream: async (
    runId: string,
    analysisId: string,
    message: string,
    opts: {
      signal?: AbortSignal;
      onMeta?: (meta: { model?: string }) => void;
      onToolStep?: (steps: AIToolStep[]) => void;
      onDelta: (delta: string) => void;
    },
  ): Promise<AIAnalysis> => {
    let saved: AIAnalysis | null = null;
    let steps: AIToolStep[] = [];
    await streamSSE(
      `/api/workbench/runs/${enc(runId)}/analyses/${enc(analysisId)}/messages/stream`,
      { message },
      {
        signal: opts.signal,
        onEvent: (ev) => {
          if (ev.type === 'meta') {
            opts.onMeta?.({ model: ev.model });
          } else {
            const nextSteps = applyToolStepEvent(ev, steps, opts.onToolStep);
            if (nextSteps) {
              steps = nextSteps;
            } else if (ev.type === 'delta' && typeof ev.text === 'string') {
              opts.onDelta(ev.text);
            } else if (ev.type === 'done' && ev.analysis) {
              saved = ev.analysis;
            }
          }
        },
      },
    );
    if (!saved) {
      throw new ApiError('流式对话未返回保存结果', 502);
    }
    return saved;
  },
  listRunAnalyses: (runId: string) =>
    requestList<AIAnalysis>(`/api/workbench/runs/${enc(runId)}/analyses`),
  deleteRunAnalysis: (runId: string, analysisId: string) =>
    request<void>(`/api/workbench/runs/${enc(runId)}/analyses/${enc(analysisId)}`, {
      method: 'DELETE',
    }),
  clearRunAnalyses: (runId: string) =>
    request<{ deleted: number }>(`/api/workbench/runs/${enc(runId)}/analyses`, {
      method: 'DELETE',
    }),

  // 本地只读 MCP 服务设置
  getMCPInfo: () => request<MCPInfo>('/api/mcp/info'),
  updateMCPConfig: (input: { enabled?: boolean; rotateToken?: boolean }) =>
    request<MCPInfo>('/api/mcp/config', { method: 'POST', body: JSON.stringify(input) }),

  // 宿主机 SFTP 文件管理（仅远程 SSH 主机）
  listFiles: (serverId: string, path: string, signal?: AbortSignal) =>
    request<FileListResult>(
      `/api/servers/${enc(serverId)}/files${path ? `?path=${enc(path)}` : ''}`,
      { signal },
    ),
  readFile: (serverId: string, path: string, signal?: AbortSignal) =>
    request<FileReadResult>(`/api/servers/${enc(serverId)}/files/read?path=${enc(path)}`, {
      signal,
    }),
  writeFile: (serverId: string, input: { path: string; content: string; backup: boolean }) =>
    request<FileWriteResult>(`/api/servers/${enc(serverId)}/files/write`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  fileDownloadUrl: (serverId: string, path: string) =>
    `/api/servers/${enc(serverId)}/files/download?path=${enc(path)}`,
  fileArchiveDownloadUrl: (serverId: string, dir: string, items: string[]) => {
    const qs = new URLSearchParams();
    qs.set('dir', dir);
    for (const item of items) qs.append('item', item);
    return `/api/servers/${enc(serverId)}/files/archive?${qs.toString()}`;
  },
  compressRemoteFiles: (
    serverId: string,
    input: { dir: string; names: string[]; archiveName: string; overwrite?: boolean },
  ) =>
    request<FileEntry>(`/api/servers/${enc(serverId)}/files/compress`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  extractRemoteArchive: (
    serverId: string,
    input: { path: string; targetDir?: string; overwrite?: boolean },
  ) =>
    request<{ status: string; extracted: number }>(`/api/servers/${enc(serverId)}/files/extract`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  listLocalFS: (path = '', signal?: AbortSignal) =>
    request<LocalFSListResult>(`/api/local/fs${path ? `?path=${enc(path)}` : ''}`, { signal }),
  checkLocalUpload: (serverId: string, remoteDir: string, localPaths: string[], signal?: AbortSignal) =>
    request<LocalUploadCheckResult>(`/api/servers/${enc(serverId)}/files/upload-local/check`, {
      method: 'POST',
      body: JSON.stringify({ remoteDir, localPaths }),
      signal,
    }),
  uploadLocalPathsStream: async (
    serverId: string,
    input: { remoteDir: string; localPaths: string[]; conflictPolicy: 'overwrite' | 'skip' },
    opts: {
      signal?: AbortSignal;
      onProgress: (p: {
        totalFiles: number;
        doneFiles: number;
        totalDirs: number;
        doneDirs: number;
        uploadedFiles: number;
        skippedFiles: number;
        totalBytes: number;
        loadedBytes: number;
        percent: number;
        currentPath: string;
      }) => void;
    },
  ): Promise<{
    uploaded: number;
    skipped: number;
    emptyDirsCreated: number;
    failed: Array<{ relPath: string; error: string }>;
  }> => {
    let gotDone = false;
    let result = {
      uploaded: 0,
      skipped: 0,
      emptyDirsCreated: 0,
      failed: [] as Array<{ relPath: string; error: string }>,
    };
    await streamSSE(`/api/servers/${enc(serverId)}/files/upload-local/stream`, input, {
      signal: opts.signal,
      onEvent: (ev) => {
        const raw = ev as unknown as Record<string, unknown>;
        if (ev.type === 'progress') {
          opts.onProgress({
            totalFiles: Number(raw.totalFiles ?? 0),
            doneFiles: Number(raw.doneFiles ?? 0),
            totalDirs: Number(raw.totalDirs ?? 0),
            doneDirs: Number(raw.doneDirs ?? 0),
            uploadedFiles: Number(raw.uploadedFiles ?? 0),
            skippedFiles: Number(raw.skippedFiles ?? 0),
            totalBytes: Number(raw.totalBytes ?? 0),
            loadedBytes: Number(raw.loadedBytes ?? 0),
            percent: Number(raw.percent ?? 0),
            currentPath: typeof raw.currentPath === 'string' ? raw.currentPath : '',
          });
        } else if (ev.type === 'done') {
          gotDone = true;
          result = {
            uploaded: Number(raw.uploaded ?? 0),
            skipped: Number(raw.skipped ?? 0),
            emptyDirsCreated: Number(raw.emptyDirsCreated ?? 0),
            failed: Array.isArray(raw.failed)
              ? (raw.failed as Array<{ relPath: string; error: string }>)
              : [],
          };
        }
      },
    });
    if (!gotDone) {
      throw new ApiError('上传连接意外中断，未收到服务端完成确认', 502);
    }
    return result;
  },
  uploadFile: (
    serverId: string,
    dir: string,
    file: File,
    overwrite: boolean,
    onProgress?: (percent: number, loaded: number, total: number) => void,
    signal?: AbortSignal,
    relPath?: string,
  ): Promise<FileEntry[]> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ApiError('上传已取消', 0, 'aborted'));
        return;
      }
      const xhr = new XMLHttpRequest();
      const qs = new URLSearchParams({ dir });
      if (overwrite) qs.set('overwrite', 'true');
      if (relPath) qs.set('relPath', relPath);
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => xhr.abort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      xhr.open('POST', `/api/servers/${enc(serverId)}/files/upload?${qs.toString()}`);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)), ev.loaded, ev.total);
        }
      };
      xhr.onload = () => {
        cleanup();
        const text = xhr.responseText ?? '';
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const parsed = JSON.parse(text) as { entries?: FileEntry[] };
            resolve(Array.isArray(parsed.entries) ? parsed.entries : []);
          } catch {
            reject(new ApiError('上传响应格式异常', xhr.status));
          }
          return;
        }
        reject(parseApiError(text, xhr.status, '上传失败'));
      };
      xhr.onerror = () => {
        cleanup();
        reject(new ApiError('网络中断，上传失败', 0));
      };
      xhr.onabort = () => {
        cleanup();
        reject(new ApiError('上传已取消', 0, 'aborted'));
      };
      const form = new FormData();
      form.append('file', file, file.name);
      xhr.send(form);
    }),
  makeDir: (serverId: string, path: string) =>
    request<{ status: string; path: string }>(`/api/servers/${enc(serverId)}/files/mkdir`, {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  makeUploadDir: (serverId: string, dir: string, relPath: string, signal?: AbortSignal) =>
    request<{ status: string; path: string; relPath: string }>(
      `/api/servers/${enc(serverId)}/files/mkdir`,
      {
        method: 'POST',
        body: JSON.stringify({ dir, relPath }),
        signal,
      },
    ),
  renameFile: (serverId: string, from: string, to: string) =>
    request<{ status: string; from: string; to: string }>(`/api/servers/${enc(serverId)}/files/rename`, {
      method: 'POST',
      body: JSON.stringify({ from, to }),
    }),
  chmodFile: (serverId: string, path: string, mode: string) =>
    request<FileEntry>(`/api/servers/${enc(serverId)}/files/chmod`, {
      method: 'POST',
      body: JSON.stringify({ path, mode }),
    }),
  listFileBookmarks: (serverId: string) =>
    requestList<FileBookmark>(`/api/servers/${enc(serverId)}/files/bookmarks`),
  addFileBookmark: (serverId: string, path: string, label?: string) =>
    request<FileBookmark>(`/api/servers/${enc(serverId)}/files/bookmarks`, {
      method: 'POST',
      body: JSON.stringify({ path, label: label ?? '' }),
    }),
  deleteFileBookmark: (serverId: string, bookmarkId: string) =>
    request<void>(`/api/servers/${enc(serverId)}/files/bookmarks/${enc(bookmarkId)}`, {
      method: 'DELETE',
    }),
  deleteFile: (serverId: string, path: string, recursive = false) =>
    request<void>(
      `/api/servers/${enc(serverId)}/files?path=${enc(path)}${recursive ? '&recursive=true' : ''}`,
      { method: 'DELETE' },
    ),
  deleteFiles: (serverId: string, paths: string[], recursive = false) =>
    request<FileDeleteBatchResult>(`/api/servers/${enc(serverId)}/files/delete`, {
      method: 'POST',
      body: JSON.stringify({ paths, recursive }),
    }),

  // MySQL / Redis 数据库工作台（SSH 隧道直连）
  listDBConnections: (serverId: string, signal?: AbortSignal) =>
    requestList<DBConnView>(`/api/servers/${enc(serverId)}/db/connections`, { signal }),
  createDBConnection: (serverId: string, input: DBConnInput) =>
    request<DBConnView>(`/api/servers/${enc(serverId)}/db/connections`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateDBConnection: (serverId: string, connId: string, input: DBConnInput) =>
    request<DBConnView>(`/api/servers/${enc(serverId)}/db/connections/${enc(connId)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  setDBConnectionReadOnly: (serverId: string, connId: string, readOnly: boolean) =>
    request<DBConnView>(`/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/readonly`, {
      method: 'PATCH',
      body: JSON.stringify({ readOnly }),
    }),
  deleteDBConnection: (serverId: string, connId: string) =>
    request<void>(`/api/servers/${enc(serverId)}/db/connections/${enc(connId)}`, {
      method: 'DELETE',
    }),
  testDBConnection: (serverId: string, input: DBConnInput) =>
    request<DBTestResult>(`/api/servers/${enc(serverId)}/db/connections/test`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  discoverDBContainers: (serverId: string, signal?: AbortSignal) =>
    requestList<DiscoveredDBContainer>(`/api/servers/${enc(serverId)}/db/discover`, { signal }),
  connectDiscoveredDBContainer: (
    serverId: string,
    cid: string,
    opts?: { name?: string; readOnly?: boolean; dbType?: DBEngineType },
  ) =>
    request<DBConnView>(`/api/servers/${enc(serverId)}/db/discover/${enc(cid)}/connect`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),
  listDatabases: (serverId: string, connId: string, signal?: AbortSignal) =>
    requestList<DBDatabaseSummary>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/databases`,
      { signal },
    ),
  listDBTables: (serverId: string, connId: string, db: string, signal?: AbortSignal) =>
    requestList<DBTableSummary>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/databases/${enc(db)}/tables`,
      { signal },
    ),
  inspectDBTable: (
    serverId: string,
    connId: string,
    db: string,
    table: string,
    signal?: AbortSignal,
  ) =>
    request<DBTableDetail>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/databases/${enc(db)}/tables/${enc(table)}/schema`,
      { signal },
    ),
  queryDBTableRows: (
    serverId: string,
    connId: string,
    db: string,
    table: string,
    query: DBTableRowsQuery,
    signal?: AbortSignal,
  ) =>
    request<DBTableRowsResult>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/databases/${enc(db)}/tables/${enc(table)}/rows`,
      {
        method: 'POST',
        body: JSON.stringify(query),
        signal,
      },
    ),
  mutateDBTableRows: (
    serverId: string,
    connId: string,
    db: string,
    table: string,
    input: DBMutateRowsInput,
  ) =>
    request<DBMutateRowsResult>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/databases/${enc(db)}/tables/${enc(table)}/mutate`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  executeDBSql: (
    serverId: string,
    connId: string,
    input: DBSqlExecuteInput,
    signal?: AbortSignal,
  ) =>
    request<DBSqlExecuteResult>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/query`,
      {
        method: 'POST',
        body: JSON.stringify(input),
        signal,
      },
    ),
  listDBSqlScripts: (serverId: string, connId: string, signal?: AbortSignal) =>
    requestList<DBSqlScript>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/scripts`,
      { signal },
    ),
  createDBSqlScript: (serverId: string, connId: string, input: DBSqlScriptInput) =>
    request<DBSqlScript>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/scripts`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  updateDBSqlScript: (
    serverId: string,
    connId: string,
    scriptId: string,
    input: DBSqlScriptInput,
  ) =>
    request<DBSqlScript>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/scripts/${enc(scriptId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    ),
  deleteDBSqlScript: (serverId: string, connId: string, scriptId: string) =>
    request<void>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/scripts/${enc(scriptId)}`,
      {
        method: 'DELETE',
      },
    ),
  listDBSqlHistory: (serverId: string, connId: string, signal?: AbortSignal) =>
    requestList<DBSqlHistoryEntry>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/history`,
      { signal },
    ),
  clearDBSqlHistory: (serverId: string, connId: string) =>
    request<void>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/history`,
      {
        method: 'DELETE',
      },
    ),
  dbExportUrl: (
    serverId: string,
    connId: string,
    params: { database: string; format: DBExportFormat; table?: string; where?: string; sql?: string },
  ): string => {
    const qs = new URLSearchParams();
    qs.set('database', params.database);
    qs.set('format', params.format);
    if (params.table) qs.set('table', params.table);
    if (params.where) qs.set('where', params.where);
    if (params.sql) qs.set('sql', params.sql);
    return `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/export?${qs.toString()}`;
  },
  assistDBSqlStream: async (
    serverId: string,
    connId: string,
    input: { database?: string; sql?: string; errorText?: string; question?: string },
    opts: {
      signal?: AbortSignal;
      onMeta?: (m: { model?: string }) => void;
      onDelta: (delta: string) => void;
    },
  ): Promise<{ reply: string; model: string }> => {
    let reply = '';
    let model = '';
    await streamSSE(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/ai/stream`,
      input,
      {
        signal: opts.signal,
        onEvent: (ev) => {
          if (ev.type === 'meta') {
            if (ev.model) model = ev.model;
            opts.onMeta?.({ model: ev.model });
          } else if (ev.type === 'delta') {
            const rawDelta = (ev as unknown as { delta?: unknown }).delta;
            const chunk =
              typeof ev.text === 'string'
                ? ev.text
                : typeof rawDelta === 'string'
                  ? rawDelta
                  : '';
            if (chunk) {
              reply += chunk;
              opts.onDelta(chunk);
            }
          } else if (ev.type === 'done') {
            if (typeof ev.reply === 'string' && ev.reply) reply = ev.reply;
            if (ev.model) model = ev.model;
          }
        },
      },
    );
    return { reply, model };
  },

  // Redis 工作台（SSH 隧道 / 本机直连）
  getRedisSummary: (serverId: string, connId: string, signal?: AbortSignal) =>
    request<RedisServerSummary>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/redis/summary`,
      { signal },
    ),
  scanRedisKeys: (
    serverId: string,
    connId: string,
    input: RedisScanInput,
    signal?: AbortSignal,
  ) =>
    request<RedisScanResult>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/redis/keys/scan`,
      {
        method: 'POST',
        body: JSON.stringify(input),
        signal,
      },
    ),
  getRedisKeyDetail: (
    serverId: string,
    connId: string,
    input: RedisKeyDetailInput,
    signal?: AbortSignal,
  ) =>
    request<RedisKeyDetail>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/redis/keys/get`,
      {
        method: 'POST',
        body: JSON.stringify(input),
        signal,
      },
    ),
  setRedisKey: (serverId: string, connId: string, input: RedisKeySetInput) =>
    request<{ status?: string }>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/redis/keys/set`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  updateRedisKeyTTL: (serverId: string, connId: string, input: RedisTTLInput) =>
    request<{ status?: string }>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/redis/keys/ttl`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  renameRedisKey: (serverId: string, connId: string, input: RedisRenameInput) =>
    request<{ status?: string }>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/redis/keys/rename`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  deleteRedisKeys: (serverId: string, connId: string, input: RedisDeleteInput) =>
    request<RedisDeleteResult>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/redis/keys/delete`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  execRedisCommand: (
    serverId: string,
    connId: string,
    input: RedisExecInput,
    signal?: AbortSignal,
  ) =>
    request<RedisExecResult>(
      `/api/servers/${enc(serverId)}/db/connections/${enc(connId)}/redis/exec`,
      {
        method: 'POST',
        body: JSON.stringify(input),
        signal,
      },
    ),
};
