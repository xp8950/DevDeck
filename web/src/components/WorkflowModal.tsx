import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, Loader2, Workflow } from 'lucide-react';
import { api } from '../api';
import type {
  ContainerSummary,
  ServerView,
  WorkflowDefinition,
  WorkflowInput,
  WorkflowItem,
} from '../types';
import { errorMessage, stateBadge } from '../utils';
import {
  DEFAULT_TAIL_LINES,
  applyWorkflowForm,
  hasWriteStepsInDef,
  readWorkflowForm,
  type WorkflowFormState,
} from '../workflowDef';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import Select from './Select';
import ToggleSwitch from './ToggleSwitch';

interface Props {
  open: boolean;
  editing: WorkflowItem | null;
  servers: ServerView[];
  defaultServerId: string;
  onClose: () => void;
  onSaved: (wf: WorkflowItem) => void;
}

const DEFAULT_DEF: WorkflowDefinition = {
  steps: [
    { id: 'git', name: '采集 Git 变更快照（只读）', type: 'git_snapshot', timeoutSec: 20, continueOnError: true },
    { id: 'collect', name: '采集容器日志', type: 'docker_log_collect', tail: DEFAULT_TAIL_LINES, timeoutSec: 30, maxRetries: 1 },
    { id: 'clean', name: '日志清洗脱敏与聚类', type: 'log_clean_cluster', dropDebug: true, maxClusters: 200, timeoutSec: 20 },
  ],
  edges: [
    { from: 'git', to: 'collect' },
    { from: 'collect', to: 'clean' },
  ],
};

function parseDefSafe(text: string): WorkflowDefinition | null {
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || !Array.isArray((raw as WorkflowDefinition).steps)) {
      return null;
    }
    const parsed = raw as WorkflowDefinition;
    const autoIntervalMin =
      typeof parsed.autoIntervalMin === 'number' && parsed.autoIntervalMin >= 5
        ? Math.round(parsed.autoIntervalMin)
        : undefined;
    return {
      ...(autoIntervalMin ? { autoIntervalMin } : {}),
      steps: parsed.steps,
      edges: Array.isArray(parsed.edges) ? parsed.edges : [],
    };
  } catch {
    return null;
  }
}

export default function WorkflowModal({
  open,
  editing,
  servers,
  defaultServerId,
  onClose,
  onSaved,
}: Props) {
  const [name, setName] = useState('');
  const [projectKind, setProjectKind] = useState('generic');
  const [repoPath, setRepoPath] = useState('');
  const [serverId, setServerId] = useState('');
  const [containerName, setContainerName] = useState('');
  const [defText, setDefText] = useState('');
  const [formState, setFormState] = useState<WorkflowFormState>(() => readWorkflowForm(DEFAULT_DEF));
  const [showAdvancedJson, setShowAdvancedJson] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [containerOptions, setContainerOptions] = useState<ContainerSummary[]>([]);
  const [loadingContainers, setLoadingContainers] = useState(false);
  const [containerFetchFailed, setContainerFetchFailed] = useState(false);
  const [manualContainerMode, setManualContainerMode] = useState(false);
  const wasOpenRef = useRef(false);
  const lastEditIdRef = useRef<string | null>(null);
  const ctrReqSeqRef = useRef(0);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      lastEditIdRef.current = null;
      return;
    }
    const editId = editing?.id ?? null;
    if (wasOpenRef.current && lastEditIdRef.current === editId) {
      return;
    }
    wasOpenRef.current = true;
    lastEditIdRef.current = editId;
    setError('');
    setShowAdvancedJson(false);
    setManualContainerMode(false);
    if (editing) {
      setName(editing.name);
      setProjectKind(editing.projectKind);
      setRepoPath(editing.repoPath);
      setServerId(editing.serverId);
      setContainerName(editing.containerName);
      setDefText(JSON.stringify(editing.definition, null, 2));
      setFormState(readWorkflowForm(editing.definition));
    } else {
      setName('');
      setProjectKind('generic');
      setRepoPath('');
      setServerId(defaultServerId);
      setContainerName('');
      setDefText(JSON.stringify(DEFAULT_DEF, null, 2));
      setFormState(readWorkflowForm(DEFAULT_DEF));
    }
  }, [open, editing, defaultServerId]);

  // 选中目标主机后自动拉取容器列表供下拉选择；切换/清空/关闭时递增序列号并清空旧列表。
  useEffect(() => {
    const seq = ++ctrReqSeqRef.current;
    setContainerOptions([]);
    setContainerFetchFailed(false);
    setManualContainerMode(false);
    if (!open || !serverId) {
      setLoadingContainers(false);
      return;
    }
    setLoadingContainers(true);
    void api
      .listContainers(serverId, true)
      .then((list) => {
        if (seq !== ctrReqSeqRef.current) return;
        setContainerOptions(list);
      })
      .catch(() => {
        if (seq !== ctrReqSeqRef.current) return;
        setContainerOptions([]);
        setContainerFetchFailed(true);
      })
      .finally(() => {
        if (seq === ctrReqSeqRef.current) setLoadingContainers(false);
      });
    return () => {
      ctrReqSeqRef.current++;
    };
  }, [open, serverId]);

  const parsedCurrentDef = parseDefSafe(defText);
  const hasCollectStep = parsedCurrentDef?.steps.some((s) => s.type === 'docker_log_collect') ?? false;
  const hasCleanStep = parsedCurrentDef?.steps.some((s) => s.type === 'log_clean_cluster') ?? false;
  const hasWriteSteps = parsedCurrentDef ? hasWriteStepsInDef(parsedCurrentDef) : false;

  const updateFormPatch = (patch: Partial<WorkflowFormState>) => {
    const base = parseDefSafe(defText);
    if (!base) return;
    const nextForm: WorkflowFormState = { ...formState, ...patch };
    setFormState(nextForm);
    setDefText(JSON.stringify(applyWorkflowForm(base, nextForm), null, 2));
    setError('');
  };

  const handleDefTextChange = (next: string) => {
    setDefText(next);
    const parsed = parseDefSafe(next);
    if (parsed) {
      setFormState(readWorkflowForm(parsed));
    }
  };

  const handleFormatJSON = () => {
    setError('');
    const parsed = parseDefSafe(defText);
    if (!parsed) {
      setError('JSON 格式有误，请检查括号、引号与逗号');
      return;
    }
    setDefText(JSON.stringify(parsed, null, 2));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const parsed = parseDefSafe(defText);
    if (!parsed) {
      setError('JSON 须为对象格式，且包含 steps 数组');
      return;
    }
    const payload: WorkflowInput = {
      name: name.trim(),
      projectKind,
      repoPath: repoPath.trim(),
      serverId,
      containerName: containerName.trim(),
      definition: parsed,
    };
    setSaving(true);
    try {
      const saved = editing
        ? await api.updateWorkflow(editing.id, payload)
        : await api.createWorkflow(payload);
      onSaved(saved);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const defLineCount = defText ? defText.split('\n').length : 0;
  const hasMissingServer =
    Boolean(serverId) && serverId !== 'local' && !servers.some((s) => s.id === serverId);
  const tailOptions = ['2000', '10000', '30000', '50000'];
  if (formState.tail && !tailOptions.includes(formState.tail)) {
    tailOptions.push(formState.tail);
  }
  const autoOptions = [
    { value: '0', label: '关闭（仅手动）' },
    { value: '30', label: '每 30 分钟' },
    { value: '60', label: '每 1 小时' },
    { value: '360', label: '每 6 小时' },
  ];
  if (
    formState.autoIntervalMin &&
    formState.autoIntervalMin !== '0' &&
    !autoOptions.some((o) => o.value === formState.autoIntervalMin)
  ) {
    autoOptions.push({ value: formState.autoIntervalMin, label: `每 ${formState.autoIntervalMin} 分钟` });
  }

  return (
    <Modal
      open={open}
      title={editing ? `编辑工作流 · ${editing.name}` : '新建工作流模板'}
      subtitle="可视化调整采集行数、时间窗与噪声过滤规则；高级场景可展开 JSON"
      icon={<Workflow className="h-4 w-4" />}
      maxWidthClass="max-w-2xl"
      closeLabel="关闭工作流弹窗"
      closeDisabled={saving}
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="wf-name" className="mb-1 block text-xs font-semibold text-slate-700">
                名称 *
              </label>
              <input
                id="wf-name"
                type="text"
                required
                placeholder="例如：订单服务日志排查"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="dv-input h-9 w-full px-3"
              />
            </div>
            <div>
              <label htmlFor="wf-kind" className="mb-1 block text-xs font-semibold text-slate-700">
                项目类型
              </label>
              <Select
                id="wf-kind"
                size="md"
                fullWidth
                value={projectKind}
                onChange={setProjectKind}
                options={[
                  { value: 'generic', label: '通用 Docker 服务' },
                  { value: 'java-maven-docker', label: 'Java Maven + Docker' },
                  { value: 'node-vite', label: 'Node / Vite 前端' },
                  { value: 'go-binary', label: 'Go 单二进制服务' },
                  { value: 'wxmini', label: '小程序 / uni-app' },
                ]}
              />
            </div>
            <div>
              <label htmlFor="wf-server" className="mb-1 block text-xs font-semibold text-slate-700">
                目标主机
              </label>
              <Select
                id="wf-server"
                size="md"
                fullWidth
                value={serverId}
                onChange={setServerId}
                options={[
                  { value: '', label: '暂不绑定' },
                  { value: 'local', label: '本机 Docker' },
                  ...(hasMissingServer
                    ? [{ value: serverId, label: `已删除主机（${serverId.slice(0, 12).replace(/-+$/, '')}）` }]
                    : []),
                  ...servers.map((s) => ({ value: s.id, label: `${s.name} (${s.host})` })),
                ]}
              />
            </div>
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label htmlFor="wf-ctr" className="text-xs font-semibold text-slate-700">
                  目标容器名
                </label>
                {loadingContainers ? (
                  <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    获取容器…
                  </span>
                ) : containerOptions.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => setManualContainerMode((v) => !v)}
                    className="text-[11px] font-medium text-[#2563EB] hover:underline"
                  >
                    {manualContainerMode ? '从列表选择' : '手动输入'}
                  </button>
                ) : containerFetchFailed && serverId ? (
                  <span className="text-[11px] text-slate-400">主机暂未连通，支持手动输入</span>
                ) : null}
              </div>
              {containerOptions.length > 0 && !manualContainerMode ? (
                <Select
                  id="wf-ctr"
                  size="md"
                  fullWidth
                  value={containerName}
                  onChange={setContainerName}
                  options={[
                    { value: '', label: '请选择目标容器…' },
                    ...(containerName && !containerOptions.some((c) => c.name === containerName)
                      ? [{ value: containerName, label: `${containerName}（当前配置）` }]
                      : []),
                    ...containerOptions.map((c) => ({
                      value: c.name,
                      label: `${c.name} (${stateBadge(c.state, c.status).label})`,
                    })),
                  ]}
                />
              ) : (
                <input
                  id="wf-ctr"
                  type="text"
                  placeholder="例如：my-service-prod"
                  value={containerName}
                  onChange={(e) => setContainerName(e.target.value)}
                  className="dv-input font-mono-code h-9 w-full px-3"
                />
              )}
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="wf-repo" className="mb-1 block text-xs font-semibold text-slate-700">
                本地 Git 仓库路径（可选，用于关联代码快照）
              </label>
              <input
                id="wf-repo"
                type="text"
                placeholder="例如：D:\project\my-service"
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
          </div>

          <section className="space-y-3 rounded-[8px] border border-[#DCE5F2] bg-[#F8FAFD] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-bold text-slate-800">采集与清洗参数</span>
              {!parsedCurrentDef && (
                <span className="text-[11px] font-medium text-amber-700">
                  高级 JSON 语法待修复，暂不可通过表单修改
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="wf-tail" className="mb-1 block text-[11px] font-semibold text-slate-600">
                  默认日志行数
                </label>
                <Select
                  id="wf-tail"
                  size="md"
                  fullWidth
                  disabled={!parsedCurrentDef || !hasCollectStep}
                  value={formState.tail}
                  onChange={(v) => updateFormPatch({ tail: v })}
                  options={tailOptions.map((n) => ({ value: n, label: `${n} 行` }))}
                />
              </div>
              <div>
                <label htmlFor="wf-since" className="mb-1 block text-[11px] font-semibold text-slate-600">
                  默认时间范围
                </label>
                <Select
                  id="wf-since"
                  size="md"
                  fullWidth
                  disabled={!parsedCurrentDef || !hasCollectStep}
                  value={formState.since}
                  onChange={(v) => updateFormPatch({ since: v })}
                  options={[
                    { value: '', label: '不限时间' },
                    { value: 'last_run', label: '自上次运行' },
                    { value: '15m', label: '近 15 分钟' },
                    { value: '1h', label: '近 1 小时' },
                    { value: '6h', label: '近 6 小时' },
                    { value: '24h', label: '近 24 小时' },
                  ]}
                />
              </div>
              <div title={hasWriteSteps ? '含写操作步骤的工作流不支持开启自动巡检' : undefined}>
                <label htmlFor="wf-auto" className="mb-1 block text-[11px] font-semibold text-slate-600">
                  自动巡检
                </label>
                <Select
                  id="wf-auto"
                  size="md"
                  fullWidth
                  disabled={!parsedCurrentDef || hasWriteSteps}
                  value={hasWriteSteps ? '0' : formState.autoIntervalMin}
                  onChange={(v) => updateFormPatch({ autoIntervalMin: v })}
                  options={autoOptions}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex items-center justify-between gap-2 rounded-[6px] border border-[#E7EEF7] bg-white px-3 py-2">
                <span className="text-xs font-medium text-slate-700">采集 Git 只读快照</span>
                <ToggleSwitch
                  checked={formState.includeGitSnapshot}
                  disabled={!parsedCurrentDef}
                  onChange={(checked) => updateFormPatch({ includeGitSnapshot: checked })}
                  ariaLabel="采集 Git 只读快照"
                />
              </label>
              <label className="flex items-center justify-between gap-2 rounded-[6px] border border-[#E7EEF7] bg-white px-3 py-2">
                <span className="text-xs font-medium text-slate-700">过滤 DEBUG 噪声</span>
                <ToggleSwitch
                  checked={formState.dropDebug}
                  disabled={!parsedCurrentDef || !hasCleanStep}
                  onChange={(checked) => updateFormPatch({ dropDebug: checked })}
                  ariaLabel="过滤 DEBUG 噪声"
                />
              </label>
            </div>

            {hasCleanStep && (
              <div>
                <label htmlFor="wf-noise" className="mb-1 block text-[11px] font-semibold text-slate-600">
                  额外噪声正则（每行一条，命中则过滤）
                </label>
                <textarea
                  id="wf-noise"
                  rows={2}
                  spellCheck={false}
                  disabled={!parsedCurrentDef}
                  placeholder="例如：^.*(health|heartbeat).*$"
                  value={formState.noisePatternsText}
                  onChange={(e) => updateFormPatch({ noisePatternsText: e.target.value })}
                  className="font-mono-code w-full resize-y rounded-[6px] border border-[#D4E2F4] bg-white px-3 py-2 text-xs text-slate-800 focus:border-[#2563EB] focus:outline-none focus:shadow-[0_0_0_2px_rgba(37,99,235,0.16)] disabled:opacity-60"
                />
              </div>
            )}
          </section>

          <div className="rounded-[8px] border border-[#DCE5F2] bg-white">
            <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
              <button
                type="button"
                aria-expanded={showAdvancedJson}
                aria-controls="wf-def"
                onClick={() => setShowAdvancedJson((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 transition hover:text-[#2563EB]"
              >
                {showAdvancedJson ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>高级步骤定义（JSON）</span>
                <span className="font-mono-code text-[11px] font-normal text-slate-400">
                  {defLineCount} 行
                </span>
              </button>
              {showAdvancedJson && (
                <button type="button" onClick={handleFormatJSON} className="dv-btn-tint-xs">
                  格式化 JSON
                </button>
              )}
            </div>
            {showAdvancedJson && (
              <div className="border-t border-[#E7EEF7] p-3">
                <textarea
                  id="wf-def"
                  aria-label="高级步骤定义 JSON"
                  rows={10}
                  required
                  spellCheck={false}
                  value={defText}
                  onChange={(e) => handleDefTextChange(e.target.value)}
                  className="font-mono-code max-h-[34vh] min-h-[160px] w-full resize-y rounded-[6px] border border-[#D4E2F4] bg-[#F4F8FF] px-3.5 py-2.5 text-xs leading-relaxed text-slate-900 focus:border-[#2563EB] focus:bg-white focus:outline-none focus:shadow-[0_0_0_2px_rgba(37,99,235,0.16)]"
                />
                <p className="mt-1.5 text-[11px] text-slate-400">
                  如需自定义 local_cmd 或 ssh_cmd 步骤，请在此显式设置 allowWrite: true。
                </p>
              </div>
            )}
          </div>

          {error && <InlineAlert message={error} />}
        </div>

        <div className="flex shrink-0 justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="dv-btn-secondary"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={saving || !name.trim()}
            className="dv-btn-primary"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {editing ? '保存修改' : '创建工作流'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
