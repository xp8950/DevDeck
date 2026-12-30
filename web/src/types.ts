export const LOCAL_SERVER_ID = 'local';

type AuthType = 'password' | 'key';
export type Module =
  | 'dashboard'
  | 'containers'
  | 'logs'
  | 'stacks'
  | 'images'
  | 'volumes'
  | 'networks'
  | 'files'
  | 'database'
  | 'workflows';
export type NavModule = Exclude<Module, 'dashboard' | 'workflows'>;
export type Tab = 'logs' | 'terminal' | 'overview';
export type ContainerAction = 'start' | 'stop' | 'restart';
export type LogLevel = 'ERR' | 'WARN' | 'INFO' | 'DEBUG';
export type LogFontSize = 12 | 13 | 14;

/** 结构化的跨视图导航跳转参数。 */
export interface NavIntent {
  focusStack?: string;
  logStack?: string;
  containerFilter?: 'all' | 'running' | 'abnormal';
  imageQuery?: string;
  volumeFilter?: 'all' | 'unused';
  filePath?: string;
  dbContainerId?: string;
  workflowId?: string;
  runId?: string;
}

export type ConfirmFn = (
  title: string,
  message: string,
  opts?: { confirmLabel?: string; danger?: boolean; holdToConfirm?: boolean },
) => Promise<boolean>;

export type NotifyFn = (ok: boolean, text: string) => void;

export interface HealthInfo {
  status: string;
  app: string;
  version: string;
  buildTime: string;
  dataDir: string;
  listenAddr: string;
}

export interface ServerView {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  authType: AuthType;
  socketPath: string;
  proxyServerId?: string;
  hasPassword: boolean;
  hasPrivateKey: boolean;
  hasPassphrase: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ServerInput {
  id?: string;
  name: string;
  host: string;
  port: number;
  user: string;
  authType: AuthType;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  socketPath: string;
  proxyServerId?: string;
}

export interface ServerInfo {
  serverVersion: string;
  operatingSystem: string;
  architecture: string;
  name: string;
  ncpu: number;
  memTotal: number;
  containers: number;
  running: number;
  paused: number;
  stopped: number;
  transport: string;
}

export interface ContainerSummary {
  id: string;
  shortId: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: number;
  ports: string[];
  abnormal: boolean;
  stack?: string;
}

export interface ContainerCreateInput {
  name: string;
  image: string;
  ports: string[];
  volumes: string[];
  env: string[];
  cmd?: string[];
  network?: string;
  restartPolicy: string;
  pullAlways: boolean;
  autoStart: boolean;
}

interface MountInfo {
  type: string;
  source: string;
  destination: string;
  rw: boolean;
}

interface NetworkInfo {
  name: string;
  ip: string;
}

export interface ContainerDetail {
  id: string;
  shortId: string;
  name: string;
  image: string;
  state: string;
  running: boolean;
  paused: boolean;
  restarting: boolean;
  oomKilled: boolean;
  exitCode: number;
  restartCount: number;
  restartPolicy: string;
  created: string;
  startedAt: string;
  finishedAt: string;
  cmd: string[] | null;
  workingDir: string;
  tty: boolean;
  env: string[] | null;
  ports: string[];
  mounts: MountInfo[];
  networks: NetworkInfo[];
}

export interface ContainerStats {
  readAt: string;
  cpuPercent: number;
  memoryUsage: number;
  memoryLimit: number;
  memoryPercent: number;
  netRxBytes: number;
  netTxBytes: number;
  pids: number;
}

export interface LogEntry {
  stream: 'stdout' | 'stderr';
  ts?: string;
  line: string;
}

export interface ImageSummary {
  id: string;
  shortId: string;
  repoTags: string[];
  size: number;
  created: number;
  inUse: boolean;
  dangling: boolean;
}

export interface VolumeSummary {
  name: string;
  driver: string;
  mountpoint: string;
  createdAt: string;
  scope: string;
  inUse: boolean;
}

export interface NetworkSummary {
  id: string;
  shortId: string;
  name: string;
  driver: string;
  scope: string;
  subnet: string;
  gateway: string;
  containerCount: number;
  internal: boolean;
}

export interface PruneResult {
  count: number;
  spaceReclaimed: number;
}

export interface StackSummary {
  name: string;
  workingDir: string;
  configFile: string;
  total: number;
  running: number;
  abnormal: number;
  containers: ContainerSummary[];
}

export interface StackConfigResult {
  name: string;
  workingDir: string;
  configFile: string;
  configPath: string;
  yaml: string;
}

type WorkflowStepType =
  | 'git_snapshot'
  | 'docker_log_collect'
  | 'log_clean_cluster'
  | 'local_cmd'
  | 'ssh_cmd';

interface WorkflowStepDef {
  id: string;
  name: string;
  type: WorkflowStepType;
  timeoutSec?: number;
  maxRetries?: number;
  continueOnError?: boolean;
  allowWrite?: boolean;
  tail?: number;
  since?: string;
  dropDebug?: boolean;
  noisePatterns?: string[];
  maxClusters?: number;
  program?: string;
  args?: string[];
  cwd?: string;
  command?: string;
}

interface WorkflowEdgeDef {
  from: string;
  to: string;
}

export interface WorkflowDefinition {
  autoIntervalMin?: number;
  targetRef?: string;
  steps: WorkflowStepDef[];
  edges: WorkflowEdgeDef[];
}

export interface WorkflowItem {
  id: string;
  name: string;
  projectKind: string;
  repoPath: string;
  targetRef?: string;
  serverId: string;
  containerName: string;
  autoIntervalMin?: number;
  definition: WorkflowDefinition;
  createdAt: string;
  updatedAt: string;
  hasWriteSteps: boolean;
  lastRunStatus?: string;
  lastRunAt?: string;
  lastRunClusterCount?: number;
  lastRunErrCount?: number;
  lastRunWarnCount?: number;
}

export interface WorkflowInput {
  name: string;
  projectKind: string;
  repoPath: string;
  targetRef?: string;
  serverId: string;
  containerName: string;
  autoIntervalMin?: number;
  definition: WorkflowDefinition;
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  trigger: string;
  status: string;
  paramsJson: string;
  snapshotId: string;
  error: string;
  startedAt: string;
  finishedAt: string;
  clusterCount?: number;
  errCount?: number;
  warnCount?: number;
  infoCount?: number;
}

interface StepRun {
  id: string;
  runId: string;
  stepId: string;
  stepName?: string;
  stepType: string;
  attempt: number;
  status: string;
  outputRedacted: string;
  error: string;
  startedAt: string;
  finishedAt: string;
}

interface GitCommitInfo {
  sha: string;
  author: string;
  date: string;
  subject: string;
}

export type SnapshotMatchKind = 'exact_sha' | 'time_anchored' | 'target_ref' | 'local_head';

export interface ReleaseSnapshotMeta {
  matchKind?: SnapshotMatchKind;
  targetRef?: string;
  localBranch?: string;
  localHeadSha?: string;
  containerSha?: string;
  containerImage?: string;
  containerEnv?: string;
  imageCreatedAt?: string;
  commitCreatedAt?: string;
  behindCount?: number;
  mismatch?: boolean;
  warnings?: string[];
}

export interface ReleaseSnapshot {
  id: string;
  workflowId: string;
  runId: string;
  repoPath: string;
  branch: string;
  headSha: string;
  prevSha: string;
  dirtyCount: number;
  diffStat: string;
  commits: GitCommitInfo[];
  meta?: ReleaseSnapshotMeta;
  createdAt: string;
}

export interface ErrorCluster {
  id: string;
  workflowId: string;
  runId: string;
  snapshotId: string;
  serverId: string;
  containerName: string;
  fingerprint: string;
  template: string;
  severity: string;
  count: number;
  sampleRedacted: string;
  traceId: string;
  logger: string;
  firstSeen: string;
  lastSeen: string;
  diffStatus?: 'new' | 'continuing' | 'resolved';
  prevCount?: number;
  baselineCount?: number;
  spikeRatio?: number;
  isSpike?: boolean;
}

export interface WorkflowRunDetail {
  run: WorkflowRun;
  steps: StepRun[];
  snapshot?: ReleaseSnapshot;
  clusters: ErrorCluster[];
}

export interface GitWorktree {
  path: string;
  branch: string;
  headSha: string;
  dirty: boolean;
}

export interface GitRefItem {
  name: string;
  kind: 'local' | 'remote' | 'tag';
  shortSha: string;
  updatedAt?: string;
}

export interface GitRepoRefsResult {
  repoPath: string;
  currentBranch: string;
  headSha: string;
  dirtyCount: number;
  suggestedRef?: string;
  branches: GitRefItem[];
  tags: GitRefItem[];
}

export interface GitSourceLine {
  number: number;
  text: string;
}

export interface GitSourceExcerpt {
  repoPath?: string;
  ref: string;
  shortRef: string;
  branch?: string;
  path: string;
  candidates?: string[];
  totalLines: number;
  startLine: number;
  endLine: number;
  focusLine?: number;
  localExists: boolean;
  localMatchesRef: boolean;
  lines: GitSourceLine[];
  meta?: ReleaseSnapshotMeta;
}

export interface OpenIDEResult {
  editor: string;
  path: string;
  line: number;
}

export type SettingsTab = 'about' | 'ai' | 'mcp';
export type AIFormat = 'openai' | 'anthropic' | 'gemini';

export interface AIModelEntry {
  id: string;
  name?: string;
  contextTag?: string;
  vision?: boolean;
  reasoning?: boolean;
  enabled: boolean;
}

export interface AIPreset {
  key: string;
  group: string;
  label: string;
  format: AIFormat;
  baseUrl: string;
  altBaseUrls?: Record<string, string>;
  apiKeyUrl?: string;
  presetModels?: AIModelEntry[];
  hint?: string;
}

export interface AIProviderInput {
  presetKey: string;
  name: string;
  format: AIFormat;
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  apiKeyUrl?: string;
  enabled: boolean;
  models: AIModelEntry[];
}

export interface AIProviderView {
  id: string;
  presetKey: string;
  name: string;
  format: AIFormat;
  baseUrl: string;
  apiKey?: string;
  hasApiKey: boolean;
  apiKeyUrl?: string;
  enabled: boolean;
  models: AIModelEntry[];
  updatedAt?: string;
}

export interface AIWorkspaceView {
  enabled: boolean;
  activeProviderId: string;
  activeModelId: string;
  maxTokens: number;
  timeoutSec: number;
  providers: AIProviderView[];
}

export interface AIWorkspacePatch {
  enabled?: boolean;
  activeProviderId?: string;
  activeModelId?: string;
  maxTokens?: number;
  timeoutSec?: number;
}

export interface AIConfigInput {
  providerId?: string;
  enabled: boolean;
  format: AIFormat;
  baseUrl: string;
  model: string;
  apiKey?: string;
  clearApiKey?: boolean;
  maxTokens?: number;
  timeoutSec?: number;
}

export interface AITestResult {
  ok: boolean;
  model: string;
  reply: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

export interface AIToolStep {
  callId?: string;
  tool: string;
  label: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  running?: boolean;
}

export interface AIChatMessage {
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  steps?: AIToolStep[];
  createdAt?: string;
}

export interface AIAnalysis {
  id: string;
  workflowId: string;
  runId: string;
  clusterId?: string;
  providerFormat: AIFormat;
  model: string;
  promptSummary: string;
  resultMarkdown: string;
  messages?: AIChatMessage[];
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
}

interface MCPToolInfo {
  name: string;
  description: string;
}

export interface MCPInfo {
  enabled: boolean;
  httpUrl: string;
  token: string;
  stdioCommand: string;
  stdioConfigJson: string;
  httpConfigJson: string;
  tools: MCPToolInfo[];
}

export interface FileEntry {
  name: string;
  path: string;
  size: number;
  mode: string;
  modeOctal: string;
  modTime: string;
  isDir: boolean;
  isSymlink: boolean;
  isLinkDir: boolean;
  linkTarget?: string;
}

export interface FileListResult {
  path: string;
  parent: string;
  home: string;
  entries: FileEntry[];
}

export interface FileReadResult {
  path: string;
  size: number;
  mode: string;
  modeOctal: string;
  modTime: string;
  content: string;
  truncated: boolean;
  isBinary: boolean;
  writable: boolean;
}

export interface FileWriteResult {
  path: string;
  size: number;
  modTime: string;
  backupPath?: string;
}

export interface FileDeleteFailure {
  path: string;
  error: string;
  code?: string;
}

export interface FileDeleteBatchResult {
  deleted: string[];
  failed: FileDeleteFailure[];
}

export interface TerminalHistoryEntry {
  command: string;
  useCount: number;
  lastUsedAt: string;
}

export type TerminalSnippetScope = 'host' | 'container' | 'all';

export interface TerminalSnippet {
  id: string;
  name: string;
  command: string;
  scope: TerminalSnippetScope;
  autoRun: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface TerminalSnippetInput {
  name: string;
  command: string;
  scope: TerminalSnippetScope;
  autoRun: boolean;
}

export interface DiskMetric {
  mount: string;
  filesystem: string;
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
  usedPercent: number;
}

export interface HostMetrics {
  collectedAt: string;
  cpuPercent: number;
  cpuSampled: boolean;
  load1: number;
  load5: number;
  load15: number;
  memTotalBytes: number;
  memUsedBytes: number;
  memAvailBytes: number;
  memPercent: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  uptimeSec: number;
  disks: DiskMetric[];
}

export interface FileBookmark {
  id: string;
  serverId: string;
  label: string;
  path: string;
  createdAt: string;
}

export interface TunnelCreateInput {
  remoteHost?: string;
  remotePort: number;
  localPort?: number;
  label?: string;
}

export interface TunnelView {
  id: string;
  serverId: string;
  serverName: string;
  label?: string;
  localAddr: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  activeConns: number;
  totalBytes: number;
  createdAt: string;
  lastError?: string;
}

export interface HostProcess {
  pid: number;
  user: string;
  cpuPercent: number;
  memPercent: number;
  rssBytes: number;
  command: string;
  argsRedacted: string;
  containerId?: string;
  containerName?: string;
}

export interface HostListeningPort {
  proto: string;
  bindAddr: string;
  port: number;
  public: boolean;
  pid?: number;
  process?: string;
  containerId?: string;
  containerName?: string;
}

export interface HostInspectResult {
  collectedAt: string;
  topCpu: HostProcess[];
  topMem: HostProcess[];
  ports: HostListeningPort[];
}

export interface LocalFSRoot {
  label: string;
  path: string;
}

export interface LocalFSEntry {
  name: string;
  path: string;
  size: number;
  modTime: string;
  isDir: boolean;
}

export interface LocalFSListResult {
  path: string;
  parent: string;
  roots: LocalFSRoot[];
  entries: LocalFSEntry[];
}

export interface LocalUploadCheckResult {
  totalFiles: number;
  totalDirs: number;
  totalBytes: number;
  conflicts: string[];
}

export type AutoRefreshSec = 0 | 10 | 30;

export type DBEngineType = 'mysql' | 'redis';

export type DBTLSMode = 'false' | 'preferred' | 'skip-verify';

export interface DBConnView {
  id: string;
  serverId: string;
  name: string;
  type?: DBEngineType;
  host: string;
  port: number;
  user: string;
  hasPassword: boolean;
  defaultDatabase: string;
  charset: string;
  tlsMode: DBTLSMode;
  readOnly: boolean;
  containerId?: string;
  containerName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DBConnInput {
  id?: string;
  name: string;
  type?: DBEngineType;
  host: string;
  port: number;
  user: string;
  password?: string;
  clearPassword?: boolean;
  defaultDatabase?: string;
  charset?: string;
  tlsMode?: DBTLSMode;
  readOnly?: boolean;
  containerId?: string;
  containerName?: string;
}

export interface DiscoveredDBContainer {
  containerId: string;
  containerName: string;
  dbType?: DBEngineType;
  image: string;
  state: string;
  suggestedHost: string;
  suggestedPort: number;
  detectedUser: string;
  hasDetectedPassword: boolean;
  detectedDatabase: string;
  alreadySavedConnId?: string;
}

export interface DBTestResult {
  dbType?: DBEngineType;
  serverVersion: string;
  currentDatabase: string;
  latencyMs: number;
  mode?: string;
  usedMemoryHuman?: string;
  totalKeys?: number;
}

export interface DBDatabaseSummary {
  name: string;
  charset: string;
  collation: string;
  system: boolean;
}

export interface DBTableSummary {
  name: string;
  type: 'BASE TABLE' | 'VIEW';
  engine: string;
  rowsEstimate: number;
  dataLength: number;
  indexLength: number;
  collation: string;
  comment: string;
}

export interface DBColumnInfo {
  name: string;
  columnType: string;
  dataType: string;
  nullable: boolean;
  key: string;
  defaultValue: string | null;
  extra: string;
  comment: string;
}

export interface DBIndexInfo {
  name: string;
  unique: boolean;
  columns: string[];
  indexType: string;
  comment: string;
}

export interface DBTableDetail {
  database: string;
  table: string;
  type: 'BASE TABLE' | 'VIEW';
  columns: DBColumnInfo[];
  indexes: DBIndexInfo[];
  primaryKey: string[];
  ddl: string;
}

export type DBCellValue = string | number | boolean | null;

export interface DBTableRowsQuery {
  page?: number;
  pageSize?: number;
  orderBy?: string;
  orderDir?: 'ASC' | 'DESC';
  where?: string;
}

export interface DBTableRowsResult {
  columns: DBColumnInfo[];
  primaryKey: string[];
  rows: DBCellValue[][];
  page: number;
  pageSize: number;
  totalEstimate: number;
  hasMore: boolean;
  appliedSql: string;
  durationMs: number;
}

export interface DBRowUpdateItem {
  pk: Record<string, DBCellValue>;
  changes: Record<string, DBCellValue>;
}

export interface DBMutateRowsInput {
  inserts?: Record<string, DBCellValue>[];
  updates?: DBRowUpdateItem[];
  deletes?: Record<string, DBCellValue>[];
  dryRun?: boolean;
}

export interface DBMutateRowsResult {
  previewSql: string[];
  affectedRows: number;
  durationMs: number;
}

export interface DBSqlExecuteInput {
  database?: string;
  sql: string;
  maxRows?: number;
  confirmDangerous?: boolean;
}

export interface DBSqlStatementResult {
  statement: string;
  isQuery: boolean;
  columns?: string[];
  columnTypes?: string[];
  rows?: DBCellValue[][];
  truncated?: boolean;
  affectedRows?: number;
  lastInsertId?: number;
  durationMs: number;
}

export interface DBSqlExecuteResult {
  results: DBSqlStatementResult[];
  totalDurationMs: number;
}

export interface DBSqlScript {
  id: string;
  serverId: string;
  connId: string;
  database: string;
  name: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface DBSqlScriptInput {
  name: string;
  database?: string;
  content: string;
}

export interface DBSqlHistoryEntry {
  id: string;
  serverId: string;
  connId: string;
  database: string;
  sql: string;
  durationMs: number;
  statementCount: number;
  executedAt: string;
}

export type DBExportFormat = 'csv' | 'json' | 'sql';

export interface RedisDBSlot {
  db: number;
  keys: number;
  expires: number;
}

export interface RedisServerSummary {
  version: string;
  mode: string;
  role: string;
  uptimeSec: number;
  usedMemoryBytes: number;
  usedMemoryHuman: string;
  connectedClients: number;
  keyspaceHits: number;
  keyspaceMisses: number;
  hitRate: number;
  totalKeys: number;
  databases: RedisDBSlot[];
}

export interface RedisKeyMeta {
  key: string;
  type: string;
  ttlSec: number;
}

export interface RedisScanInput {
  db: number;
  pattern?: string;
  cursor?: number;
  count?: number;
  typeFilter?: string;
}

export interface RedisScanResult {
  keys: RedisKeyMeta[];
  nextCursor: number;
  hasMore: boolean;
  scannedCount: number;
  durationMs: number;
}

export interface RedisHashEntry {
  field: string;
  value: string;
}

export interface RedisListItem {
  index: number;
  value: string;
}

export interface RedisZSetItem {
  member: string;
  score: number;
}

export interface RedisKeyDetailInput {
  db: number;
  key: string;
  memberPattern?: string;
  memberCursor?: number;
  memberCount?: number;
}

export interface RedisKeyDetail {
  key: string;
  type: string;
  ttlSec: number;
  encoding: string;
  length: number;
  stringValue?: string;
  truncated?: boolean;
  hashEntries?: RedisHashEntry[];
  listItems?: RedisListItem[];
  setMembers?: string[];
  zsetItems?: RedisZSetItem[];
  nextCursor?: number;
  hasMore?: boolean;
  durationMs: number;
}

export type RedisKeyDataType = 'string' | 'hash' | 'list' | 'set' | 'zset';

export interface RedisKeySetInput {
  db: number;
  key: string;
  type: RedisKeyDataType;
  action?: 'set' | 'add' | 'update' | 'remove';
  value?: string;
  field?: string;
  oldField?: string;
  index?: number;
  score?: number;
  ttlSec?: number;
  keepTTL?: boolean;
  pushSide?: 'left' | 'right';
}

export interface RedisTTLInput {
  db: number;
  key: string;
  ttlSec: number;
}

export interface RedisRenameInput {
  db: number;
  oldKey: string;
  newKey: string;
}

export interface RedisDeleteInput {
  db: number;
  keys: string[];
}

export interface RedisDeleteResult {
  deleted: number;
}

export interface RedisExecInput {
  db: number;
  command: string;
  confirmDangerous?: boolean;
}

export interface RedisExecResult {
  command: string;
  output: string;
  outputType: string;
  isReadOnly: boolean;
  durationMs: number;
  truncated?: boolean;
}
