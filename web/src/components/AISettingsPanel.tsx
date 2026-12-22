import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import type {
  AIFormat,
  AIModelEntry,
  AIPreset,
  AIProviderView,
  AIWorkspaceView,
  ConfirmFn,
  NotifyFn,
} from '../types';
import { errorMessage } from '../utils';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import ProviderIcon from './ProviderIcon';
import SecretInput from './SecretInput';
import Select from './Select';
import ToggleSwitch from './ToggleSwitch';

interface Props {
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
  onClose: () => void;
  onChanged?: () => void;
}

const GROUP_ORDER = ['国际主流', '国产主流', '自定义'];

function buildResolvedEndpoint(format: AIFormat, baseURL: string, model: string): string {
  const raw = baseURL.trim().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
      return '';
    }
    const p = u.pathname.replace(/\/+$/, '');
    const lower = p.toLowerCase();
    if (format === 'anthropic') {
      u.pathname =
        lower.endsWith('/v1/messages') || lower.endsWith('/messages')
          ? p
          : lower.endsWith('/v1')
            ? `${p}/messages`
            : `${p}/v1/messages`;
    } else if (format === 'gemini') {
      if (!lower.endsWith(':generatecontent')) {
        const m = model.trim().replace(/^models\//, '');
        const escaped = m ? encodeURIComponent(m) : '{model}';
        u.pathname = lower.endsWith('/models')
          ? `${p}/${escaped}:generateContent`
          : lower.endsWith('/v1beta') || lower.endsWith('/v1alpha') || lower.endsWith('/v1')
            ? `${p}/models/${escaped}:generateContent`
            : `${p}/v1beta/models/${escaped}:generateContent`;
      }
    } else {
      u.pathname = lower.endsWith('/chat/completions')
        ? p
        : /\/v\d+$/.test(lower)
          ? `${p}/chat/completions`
          : `${p}/v1/chat/completions`;
    }
    return u.toString().replace(/%7Bmodel%7D/gi, '{model}');
  } catch {
    return '';
  }
}

export default function AISettingsPanel({ onNotify, onConfirm, onClose, onChanged }: Props) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [presets, setPresets] = useState<AIPreset[]>([]);
  const [workspace, setWorkspace] = useState<AIWorkspaceView | null>(null);
  const [mode, setMode] = useState<'detail' | 'picker'>('detail');
  const [selectedId, setSelectedId] = useState<string>('');
  const [addingPresetKey, setAddingPresetKey] = useState<string | null>(null);

  // 当前选中供应商的编辑草稿
  const [name, setName] = useState('');
  const [format, setFormat] = useState<AIFormat>('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [providerEnabled, setProviderEnabled] = useState(true);
  const [models, setModels] = useState<AIModelEntry[]>([]);

  // 全局推理参数
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [maxTokensText, setMaxTokensText] = useState('4096');
  const [timeoutSecText, setTimeoutSecText] = useState('90');

  const [saving, setSaving] = useState(false);
  const [mutatingModels, setMutatingModels] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [modelError, setModelError] = useState('');
  const [testingModel, setTestingModel] = useState<string | null>(null);
  const [modelLatencies, setModelLatencies] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [feedback, setFeedback] = useState<{ tone: 'error' | 'success'; msg: string } | null>(null);

  // 添加/编辑模型小弹窗
  const [modelModalOpen, setModelModalOpen] = useState(false);
  const [editingModelOrigId, setEditingModelOrigId] = useState<string | null>(null);
  const [mId, setMId] = useState('');
  const [mName, setMName] = useState('');
  const [mCtx, setMCtx] = useState('');
  const [mVision, setMVision] = useState(false);
  const [mReasoning, setMReasoning] = useState(false);

  const mountedRef = useRef(true);
  const selectedIdRef = useRef(selectedId);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const syncDraftFromProvider = useCallback((p: AIProviderView | undefined) => {
    setFeedback(null);
    if (!p) {
      setName('');
      setFormat('openai');
      setBaseUrl('');
      setApiKey('');
      setClearApiKey(false);
      setProviderEnabled(true);
      setModels([]);
      return;
    }
    setName(p.name);
    setFormat(p.format);
    setBaseUrl(p.baseUrl);
    setApiKey('');
    setClearApiKey(false);
    setProviderEnabled(p.enabled);
    setModels(Array.isArray(p.models) ? p.models : []);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    Promise.all([api.getAIPresets(), api.getAIWorkspace()])
      .then(([presetList, ws]) => {
        if (cancelled) return;
        setPresets(presetList);
        setWorkspace(ws);
        setMaxTokensText(String(ws.maxTokens || 4096));
        setTimeoutSecText(String(ws.timeoutSec || 90));
        if (ws.providers.length === 0) {
          setMode('picker');
          setSelectedId('');
          syncDraftFromProvider(undefined);
        } else {
          const initial =
            ws.providers.find((p) => p.id === ws.activeProviderId) ?? ws.providers[0];
          setMode('detail');
          setSelectedId(initial.id);
          syncDraftFromProvider(initial);
        }
      })
      .catch((e) => {
        if (cancelled) return;
        setLoadError(errorMessage(e, '读取 AI 供应商配置失败'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadTick, syncDraftFromProvider]);

  const selectedProvider = useMemo(
    () => workspace?.providers.find((p) => p.id === selectedId),
    [workspace, selectedId],
  );
  const selectedPreset = useMemo(
    () => presets.find((p) => p.key === selectedProvider?.presetKey),
    [presets, selectedProvider],
  );

  const groupedPresets = useMemo(() => {
    const map = new Map<string, AIPreset[]>();
    for (const p of presets) {
      const g = p.group || '其他';
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(p);
    }
    const ordered: { group: string; items: AIPreset[] }[] = [];
    for (const g of GROUP_ORDER) {
      const items = map.get(g);
      if (items?.length) ordered.push({ group: g, items });
      map.delete(g);
    }
    for (const [group, items] of map.entries()) {
      ordered.push({ group, items });
    }
    return ordered;
  }, [presets]);

  const selectProvider = (p: AIProviderView) => {
    setMode('detail');
    setSelectedId(p.id);
    syncDraftFromProvider(p);
  };

  const handleToggleGlobal = async (next: boolean) => {
    if (!workspace) return;
    try {
      const updated = await api.updateAIWorkspace({ enabled: next });
      if (!mountedRef.current) return;
      setWorkspace(updated);
      onChanged?.();
      onNotify(true, next ? '已启用 AI 报错解读' : '已停用 AI 报错解读');
    } catch (e) {
      if (mountedRef.current) onNotify(false, errorMessage(e, '更新开关失败'));
    }
  };

  const handleAddPreset = async (preset: AIPreset) => {
    if (addingPresetKey) return;
    setAddingPresetKey(preset.key);
    try {
      const initialModels: AIModelEntry[] = preset.presetModels?.length
        ? preset.presetModels.map((m) => ({ ...m }))
        : [];
      const hasUrl = Boolean(preset.baseUrl.trim());
      const created = await api.addAIProvider({
        presetKey: preset.key,
        name: preset.key === 'custom' ? '自定义供应商' : preset.label,
        format: preset.format,
        baseUrl: preset.baseUrl,
        apiKeyUrl: preset.apiKeyUrl,
        enabled: hasUrl,
        models: initialModels,
      });
      const ws = await api.getAIWorkspace();
      if (!mountedRef.current) return;
      setWorkspace(ws);
      setMode('detail');
      setSelectedId(created.id);
      syncDraftFromProvider(created);
      onChanged?.();
      onNotify(
        true,
        hasUrl ? `已添加 ${created.name}，请填入 API Key` : `已添加 ${created.name}，请填写 Base URL 与 API Key 后启用`,
      );
    } catch (e) {
      if (mountedRef.current) onNotify(false, errorMessage(e, '添加供应商失败'));
    } finally {
      if (mountedRef.current) setAddingPresetKey(null);
    }
  };

  const handleFormatChange = (nextFmt: AIFormat) => {
    setFormat(nextFmt);
    const alts = selectedPreset?.altBaseUrls;
    if (!alts) return;
    const targetUrl = alts[nextFmt];
    if (!targetUrl) return;
    const knownUrls = Object.values(alts).map((u) => u.replace(/\/+$/, ''));
    const curNorm = baseUrl.trim().replace(/\/+$/, '');
    if (!curNorm || knownUrls.includes(curNorm)) {
      setBaseUrl(targetUrl);
    }
  };

  const handleSetActive = async (providerId: string, modelId?: string) => {
    try {
      const patch = modelId
        ? { activeProviderId: providerId, activeModelId: modelId }
        : { activeProviderId: providerId };
      const updated = await api.updateAIWorkspace(patch);
      if (!mountedRef.current) return;
      setWorkspace(updated);
      onChanged?.();
      onNotify(true, modelId ? `已切换默认模型为 ${modelId}` : '已切换默认供应商');
    } catch (e) {
      if (mountedRef.current) onNotify(false, errorMessage(e, '切换默认项失败'));
    }
  };

  // 仅更新模型列表（使用已保存供应商快照，避免顺带提交未保存的草稿或待清空密钥）。
  const persistSavedModels = async (nextModels: AIModelEntry[]): Promise<AIProviderView | null> => {
    if (!selectedProvider) return null;
    const targetId = selectedProvider.id;
    setMutatingModels(true);
    try {
      const updated = await api.updateAIProvider(targetId, {
        presetKey: selectedProvider.presetKey,
        name: selectedProvider.name,
        format: selectedProvider.format,
        baseUrl: selectedProvider.baseUrl,
        enabled: selectedProvider.enabled,
        models: nextModels,
      });
      const ws = await api.getAIWorkspace();
      if (!mountedRef.current) return null;
      setWorkspace(ws);
      if (selectedIdRef.current === targetId) {
        setModels(updated.models);
      }
      onChanged?.();
      return updated;
    } finally {
      if (mountedRef.current) setMutatingModels(false);
    }
  };

  const handleSave = async (e?: FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedProvider || !workspace) return;
    const targetId = selectedProvider.id;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFeedback({ tone: 'error', msg: '供应商名称不能为空' });
      return;
    }
    const maxTokens = Number.parseInt(maxTokensText.trim(), 10);
    const timeoutSec = Number.parseInt(timeoutSecText.trim(), 10);
    if (!Number.isInteger(maxTokens) || maxTokens < 256 || maxTokens > 16384) {
      setFeedback({ tone: 'error', msg: '最大输出 Token 须为 256–16384 之间的整数' });
      return;
    }
    if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 180) {
      setFeedback({ tone: 'error', msg: '请求超时须为 10–180 秒之间的整数' });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const updated = await api.updateAIProvider(targetId, {
        presetKey: selectedProvider.presetKey,
        name: trimmedName,
        format,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        clearApiKey,
        enabled: providerEnabled,
        models,
      });
      if (mountedRef.current) {
        // 供应商配置已落盘，先同步本地快照，避免后续 updateAIWorkspace 失败造成表单与后端状态不一致。
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                providers: prev.providers.map((p) => (p.id === updated.id ? updated : p)),
              }
            : prev,
        );
        if (selectedIdRef.current === targetId) {
          setApiKey('');
          setClearApiKey(false);
          setModels(updated.models);
          setProviderEnabled(updated.enabled);
        }
      }
      const ws = await api.updateAIWorkspace({ maxTokens, timeoutSec });
      if (!mountedRef.current) return;
      setWorkspace(ws);
      onChanged?.();
      if (selectedIdRef.current === targetId) {
        setFeedback({ tone: 'success', msg: `已保存「${updated.name}」配置` });
      }
      onNotify(true, `已保存 ${updated.name}`);
    } catch (err) {
      if (mountedRef.current && selectedIdRef.current === targetId) {
        setFeedback({ tone: 'error', msg: errorMessage(err, '保存配置失败') });
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleDeleteProvider = async () => {
    if (!selectedProvider) return;
    const target = selectedProvider;
    const ok = await onConfirm(
      '删除供应商',
      `确定删除「${target.name}」及其已保存的加密 API Key 吗？`,
      { confirmLabel: '确认删除', danger: true },
    );
    if (!ok) return;
    try {
      const ws = await api.deleteAIProvider(target.id);
      if (!mountedRef.current) return;
      setWorkspace(ws);
      onChanged?.();
      if (ws.providers.length === 0) {
        setMode('picker');
        setSelectedId('');
        syncDraftFromProvider(undefined);
      } else {
        const next = ws.providers.find((p) => p.id === ws.activeProviderId) ?? ws.providers[0];
        setMode('detail');
        setSelectedId(next.id);
        syncDraftFromProvider(next);
      }
      onNotify(true, `已删除 ${target.name}`);
    } catch (err) {
      if (mountedRef.current) onNotify(false, errorMessage(err, '删除供应商失败'));
    }
  };

  const handleTestModel = async (modelId: string) => {
    if (!selectedProvider) return;
    const targetId = selectedProvider.id;
    const m = modelId.trim();
    if (!m) {
      setFeedback({ tone: 'error', msg: '请先添加或选择要测试的模型' });
      return;
    }
    if (!baseUrl.trim()) {
      setFeedback({ tone: 'error', msg: '请先填写 Base URL' });
      return;
    }
    const latencyKey = `${targetId}:${m}`;
    setTestingModel(latencyKey);
    setFeedback(null);
    setModelLatencies((prev) => {
      const next = { ...prev };
      delete next[latencyKey];
      return next;
    });
    try {
      const res = await api.testAIConfig({
        providerId: targetId,
        enabled: true,
        format,
        baseUrl: baseUrl.trim(),
        model: m,
        apiKey: apiKey.trim() || undefined,
        clearApiKey,
        maxTokens: Number.parseInt(maxTokensText, 10) || 4096,
        timeoutSec: Number.parseInt(timeoutSecText, 10) || 90,
      });
      if (!mountedRef.current) return;
      setModelLatencies((prev) => ({ ...prev, [latencyKey]: { ok: true, text: `${res.latencyMs}ms` } }));
      if (selectedIdRef.current === targetId) {
        onNotify(true, `${m} 连通正常（${res.latencyMs}ms）`);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = errorMessage(err, '测试连接失败');
      setModelLatencies((prev) => ({ ...prev, [latencyKey]: { ok: false, text: '失败' } }));
      if (selectedIdRef.current === targetId) {
        setFeedback({ tone: 'error', msg: `模型 ${m} 测试失败：${msg}` });
      }
    } finally {
      if (mountedRef.current) setTestingModel(null);
    }
  };

  const openAddModel = () => {
    setEditingModelOrigId(null);
    setMId('');
    setMName('');
    setMCtx('');
    setMVision(false);
    setMReasoning(false);
    setModelError('');
    setModelModalOpen(true);
  };

  const openEditModel = (entry: AIModelEntry) => {
    setEditingModelOrigId(entry.id);
    setMId(entry.id);
    setMName(entry.name ?? '');
    setMCtx(entry.contextTag ?? '');
    setMVision(!!entry.vision);
    setMReasoning(!!entry.reasoning);
    setModelError('');
    setModelModalOpen(true);
  };

  const handleSubmitModel = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedProvider || savingModel) return;
    const id = mId.trim();
    if (!id) return;
    if (models.some((m) => m.id === id && m.id !== editingModelOrigId)) {
      setModelError(`模型「${id}」已存在`);
      return;
    }
    const nextEntry: AIModelEntry = {
      id,
      name: mName.trim() || undefined,
      contextTag: mCtx.trim() || undefined,
      vision: mVision || undefined,
      reasoning: mReasoning || undefined,
      enabled: true,
    };
    const nextList = editingModelOrigId
      ? models.map((m) => (m.id === editingModelOrigId ? { ...nextEntry, enabled: m.enabled } : m))
      : [...models, nextEntry];
    setSavingModel(true);
    setModelError('');
    try {
      await persistSavedModels(nextList);
      if (!mountedRef.current) return;
      setModelModalOpen(false);
      onNotify(true, editingModelOrigId ? `已更新模型 ${id}` : `已添加模型 ${id}`);
    } catch (err) {
      if (mountedRef.current) {
        setModelError(errorMessage(err, '保存模型列表失败'));
      }
    } finally {
      if (mountedRef.current) setSavingModel(false);
    }
  };

  const handleToggleModelEnabled = async (entry: AIModelEntry) => {
    if (mutatingModels) return;
    const nextList = models.map((m) => (m.id === entry.id ? { ...m, enabled: !m.enabled } : m));
    try {
      await persistSavedModels(nextList);
    } catch (err) {
      if (mountedRef.current) onNotify(false, errorMessage(err, '更新模型状态失败'));
    }
  };

  const handleDeleteModel = async (entry: AIModelEntry) => {
    if (mutatingModels) return;
    const nextList = models.filter((m) => m.id !== entry.id);
    try {
      await persistSavedModels(nextList);
      if (mountedRef.current) onNotify(true, `已移除模型 ${entry.id}`);
    } catch (err) {
      if (mountedRef.current) onNotify(false, errorMessage(err, '移除模型失败'));
    }
  };

  const isSelectedActive = selectedProvider?.id === workspace?.activeProviderId;
  const firstTestableModel =
    (isSelectedActive && workspace?.activeModelId) ||
    models.find((m) => m.enabled)?.id ||
    models[0]?.id ||
    '';

  const resolvedEndpoint = useMemo(
    () => buildResolvedEndpoint(format, baseUrl, firstTestableModel),
    [format, baseUrl, firstTestableModel],
  );

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="flex h-64 flex-1 items-center justify-center gap-2 text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
          <span>正在读取 AI 供应商配置…</span>
        </div>
        <div className="flex shrink-0 justify-end border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
          <button type="button" onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
        </div>
      </div>
    );
  }

  if (loadError || !workspace) {
    return (
      <div className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="flex-1 space-y-3 px-5 py-8 text-center">
          <InlineAlert message={loadError || '未读取到 AI 配置'} mono={false} className="text-left" />
          <button type="button" onClick={() => setReloadTick((t) => t + 1)} className="dv-btn-secondary">
            重试读取
          </button>
        </div>
        <div className="flex shrink-0 justify-end border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
          <button type="button" onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
        </div>
      </div>
    );
  }

  // 视图 2：添加供应商双列分组网格
  if (mode === 'picker') {
    return (
      <div className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="flex shrink-0 items-center gap-2 border-b border-[#E7EEF7] bg-white px-5 py-3">
          {workspace.providers.length > 0 && (
            <button
              type="button"
              onClick={() => setMode('detail')}
              aria-label="返回供应商列表"
              className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
          )}
          <div>
            <h3 className="text-[13px] font-bold text-slate-900">添加供应商</h3>
            <p className="text-[11px] text-slate-500">
              {workspace.providers.length === 0
                ? '选择主流模型供应商开始配置，每个供应商独立加密保存 API Key。'
                : '点选任意主流供应商或创建自定义兼容接口。'}
            </p>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto bg-[#F7FAFE] p-5">
          {groupedPresets.map(({ group, items }) => (
            <section key={group} className="space-y-2.5">
              <h4 className="text-xs font-semibold text-slate-500">{group}</h4>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {items.map((preset) => {
                  const busy = addingPresetKey === preset.key;
                  const alreadyCount = workspace.providers.filter((p) => p.presetKey === preset.key).length;
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      disabled={addingPresetKey !== null}
                      onClick={() => void handleAddPreset(preset)}
                      className="group flex items-center justify-between gap-3 rounded-[8px] border border-[#DCE5F2] bg-white px-3.5 py-3 text-left transition hover:border-[#2563EB] hover:bg-blue-50/40 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <ProviderIcon presetKey={preset.key} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-semibold text-slate-900 group-hover:text-[#2563EB]">
                              {preset.label}
                            </span>
                            {alreadyCount > 0 && preset.key !== 'custom' && (
                              <span className="inline-flex h-5 shrink-0 items-center rounded-[4px] bg-blue-50 px-1.5 text-[11px] font-medium text-[#2563EB]">
                                已添加
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      {busy ? (
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#2563EB]" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-slate-400 transition group-hover:translate-x-0.5 group-hover:text-[#2563EB]" />
                      )}
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>

        <div className="flex shrink-0 items-center justify-end border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
          <button type="button" onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
    <form onSubmit={(e) => void handleSave(e)} className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:grid md:grid-cols-[232px_1fr]">
        {/* 左栏：全局开关与已添加供应商列表 */}
        <aside className="flex max-md:max-h-[34vh] flex-col border-b border-[#DCE5F2] bg-[#F7FAFE] p-3 md:border-b-0 md:border-r">
          <div className="mb-3 flex items-center justify-between gap-2 rounded-[8px] border border-[#DCE5F2] bg-white px-3 py-2">
            <div>
              <div className="text-xs font-semibold text-slate-900">启用 AI 解读</div>
              <div className="text-[11px] text-slate-500">仅手动触发分析</div>
            </div>
            <ToggleSwitch
              checked={workspace.enabled}
              onChange={(v) => void handleToggleGlobal(v)}
              ariaLabel="启用 AI 解读"
            />
          </div>

          <button
            type="button"
            onClick={() => setMode('picker')}
            className="mb-2.5 flex h-8 w-full shrink-0 items-center justify-center gap-1.5 rounded-[6px] border border-dashed border-blue-300 bg-white text-xs font-semibold text-[#2563EB] transition hover:bg-blue-50"
          >
            <Plus className="h-3.5 w-3.5" />
            添加供应商
          </button>

          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
            {workspace.providers.map((p) => {
              const selected = p.id === selectedId;
              const active = p.id === workspace.activeProviderId;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => selectProvider(p)}
                  className={`flex w-full items-center gap-2.5 rounded-[6px] px-2.5 py-2 text-left transition ${
                    selected
                      ? 'bg-white text-slate-900 shadow-xs ring-1 ring-inset ring-blue-200'
                      : 'text-slate-700 hover:bg-white/70'
                  }`}
                >
                  <ProviderIcon presetKey={p.presetKey} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold">{p.name}</span>
                      {active && (
                        <span className="inline-flex h-5 shrink-0 items-center rounded-[4px] bg-blue-50 px-1.5 text-[11px] font-semibold text-[#2563EB]">
                          当前
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          p.enabled && p.hasApiKey
                            ? 'bg-emerald-500'
                            : p.hasApiKey
                              ? 'bg-slate-400'
                              : 'bg-amber-400'
                        }`}
                      />
                      <span>{p.hasApiKey ? (p.enabled ? '已配置' : '已停用') : '未填 Key'}</span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="mt-2 border-t border-[#E7EEF7] pt-2">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-[11px] font-semibold text-slate-600 hover:bg-white hover:text-slate-900"
            >
              <span className="inline-flex items-center gap-1.5">
                <SlidersHorizontal className="h-3.5 w-3.5 text-slate-400" />
                全局推理参数
              </span>
              <span className="font-mono-code text-slate-500">{maxTokensText}</span>
            </button>
            {advancedOpen && (
              <div className="mt-2 grid grid-cols-2 gap-2 px-1">
                <div>
                  <label htmlFor="ai-max-tokens" className="mb-1 block text-[11px] text-slate-500">
                    最大 Token
                  </label>
                  <input
                    id="ai-max-tokens"
                    type="number"
                    min={256}
                    max={16384}
                    step={1}
                    value={maxTokensText}
                    onChange={(e) => setMaxTokensText(e.target.value)}
                    className="dv-input font-mono-code h-8 w-full px-2"
                  />
                </div>
                <div>
                  <label htmlFor="ai-timeout" className="mb-1 block text-[11px] text-slate-500">
                    超时（秒）
                  </label>
                  <input
                    id="ai-timeout"
                    type="number"
                    min={10}
                    max={180}
                    value={timeoutSecText}
                    onChange={(e) => setTimeoutSecText(e.target.value)}
                    className="dv-input font-mono-code h-8 w-full px-2"
                  />
                </div>
              </div>
            )}
          </div>
        </aside>

        {/* 右栏：选中供应商详情卡片 */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-white p-5">
          {selectedProvider && (
            <div className="space-y-4">
              {/* 卡片头部 */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E7EEF7] pb-3.5">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <ProviderIcon presetKey={selectedProvider.presetKey} />
                  <input
                    type="text"
                    aria-label="供应商名称"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="h-8 min-w-[120px] flex-1 rounded-[6px] border border-transparent bg-transparent px-1.5 text-[15px] font-bold text-slate-900 transition hover:border-[#DCE5F2] focus:border-[#2563EB] focus:bg-white focus:outline-none focus:shadow-[0_0_0_2px_rgba(37,99,235,0.16)]"
                  />
                </div>
                <div className="flex shrink-0 items-center gap-2.5">
                  {!isSelectedActive ? (
                    <button
                      type="button"
                      onClick={() => void handleSetActive(selectedProvider.id)}
                      className="dv-btn-tint-xs h-7 px-2.5"
                    >
                      <Sparkles className="h-3 w-3" />
                      设为默认
                    </button>
                  ) : (
                    <span className="inline-flex h-5 items-center rounded-[4px] bg-blue-50 px-2 text-[11px] font-semibold text-[#2563EB] ring-1 ring-inset ring-blue-200/80">
                      当前默认
                    </span>
                  )}
                  <ToggleSwitch
                    checked={providerEnabled}
                    onChange={setProviderEnabled}
                    ariaLabel={`启用 ${name || '当前供应商'}`}
                  />
                  <button
                    type="button"
                    onClick={() => void handleDeleteProvider()}
                    title="删除该供应商"
                    aria-label={`删除供应商 ${name || '当前供应商'}`}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 transition hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {selectedPreset?.hint && (
                <div className="rounded-[6px] border border-blue-200/80 bg-blue-50/60 px-3 py-2 text-[11px] text-blue-900">
                  {selectedPreset.hint}
                </div>
              )}

              {/* Base URL */}
              <div className="space-y-1.5">
                <label htmlFor="ai-base-url" className="block font-semibold text-slate-700">
                  Base URL
                </label>
                <input
                  id="ai-base-url"
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.openai.com/v1"
                  className="dv-input font-mono-code h-9 w-full px-3"
                />
                {resolvedEndpoint && (
                  <div className="font-mono-code break-all rounded-[6px] border border-[#E7EEF7] bg-[#F7FAFE] px-2.5 py-1.5 text-[11px] leading-relaxed text-slate-600">
                    <span className="font-sans text-slate-500">实际请求：</span>
                    {resolvedEndpoint}
                  </div>
                )}
              </div>

              {/* API 格式 */}
              <div className="space-y-1.5">
                <label htmlFor="ai-format" className="block font-semibold text-slate-700">
                  API 格式
                </label>
                <Select
                  id="ai-format"
                  ariaLabel="API 格式"
                  size="md"
                  fullWidth
                  value={format}
                  onChange={(v) => handleFormatChange(v as AIFormat)}
                  options={[
                    { value: 'anthropic', label: 'Anthropic Messages (/v1/messages)' },
                    { value: 'openai', label: 'OpenAI Chat Completions (/v1/chat/completions)' },
                    { value: 'gemini', label: 'Google Gemini 原生 (:generateContent)' },
                  ]}
                />
              </div>

              {/* API Key */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="ai-api-key" className="inline-flex items-center gap-1.5 font-semibold text-slate-700">
                    API Key
                    {selectedProvider.hasApiKey && !clearApiKey && (
                      <span className="inline-flex h-5 items-center rounded-[4px] bg-emerald-50 px-1.5 text-[11px] font-medium text-emerald-700">
                        已保存
                      </span>
                    )}
                    {clearApiKey && (
                      <span className="inline-flex h-5 items-center rounded-[4px] bg-amber-50 px-1.5 text-[11px] font-medium text-amber-700">
                        保存后清空
                      </span>
                    )}
                  </label>
                  <div className="flex items-center gap-3">
                    {selectedProvider.hasApiKey && !clearApiKey && (
                      <button
                        type="button"
                        onClick={() => {
                          setClearApiKey(true);
                          setApiKey('');
                        }}
                        className="text-[11px] font-medium text-rose-600 hover:underline"
                      >
                        清空密钥
                      </button>
                    )}
                    {selectedProvider.apiKeyUrl && (
                      <a
                        href={selectedProvider.apiKeyUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[#2563EB] hover:underline"
                      >
                        获取 API Key
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>
                <SecretInput
                  id="ai-api-key"
                  value={apiKey}
                  onChange={(v) => {
                    setApiKey(v);
                    if (v) setClearApiKey(false);
                  }}
                  placeholder={selectedProvider.hasApiKey && !clearApiKey ? '留空则保留已加密密钥' : '输入 sk-...'}
                  className="h-9 px-3"
                />
              </div>

              {/* 模型列表 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-700">
                    模型列表 <span className="tabular-nums font-normal text-slate-500">({models.length})</span>
                  </span>
                  <button
                    type="button"
                    onClick={openAddModel}
                    className="dv-btn-tint-xs h-7 px-2.5"
                  >
                    <Plus className="h-3 w-3" />
                    添加模型
                  </button>
                </div>

                {models.length === 0 ? (
                  <div className="rounded-[8px] border border-dashed border-[#D4E2F4] bg-[#F7FAFE] px-4 py-6 text-center text-xs text-slate-500">
                    尚未添加模型，请点击右上角「+ 添加模型」填入模型 ID 或接入点 ID。
                  </div>
                ) : (
                  <div className="divide-y divide-[#E7EEF7] overflow-hidden rounded-[8px] border border-[#DCE5F2] bg-white">
                    {models.map((m) => {
                      const isActiveModel = isSelectedActive && workspace.activeModelId === m.id;
                      const latencyKey = `${selectedProvider.id}:${m.id}`;
                      const testInfo = modelLatencies[latencyKey];
                      const testingThis = testingModel === latencyKey;
                      return (
                        <div
                          key={m.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 transition hover:bg-blue-50/30"
                        >
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                            <span
                              title={m.name ? `${m.name} (${m.id})` : m.id}
                              className={`font-mono-code truncate text-xs font-semibold ${
                                m.enabled ? 'text-slate-900' : 'text-slate-400 line-through'
                              }`}
                            >
                              {m.id}
                            </span>
                            {m.contextTag && (
                              <span className="font-mono-code inline-flex h-5 items-center rounded-[4px] bg-slate-100 px-1.5 text-[11px] font-medium text-slate-600">
                                {m.contextTag}
                              </span>
                            )}
                            {m.vision && (
                              <span className="inline-flex h-5 items-center gap-0.5 rounded-[4px] bg-sky-50 px-1.5 text-[11px] font-medium text-sky-700">
                                <Eye className="h-2.5 w-2.5" />
                                视觉
                              </span>
                            )}
                            {m.reasoning && (
                              <span className="inline-flex h-5 items-center rounded-[4px] bg-indigo-50 px-1.5 text-[11px] font-medium text-indigo-700">
                                推理
                              </span>
                            )}
                            {isActiveModel && (
                              <span className="inline-flex h-5 items-center rounded-[4px] bg-blue-50 px-1.5 text-[11px] font-semibold text-[#2563EB] ring-1 ring-inset ring-blue-200/80">
                                默认
                              </span>
                            )}
                            {testInfo && (
                              <span
                                className={`font-mono-code inline-flex h-5 items-center rounded-[4px] px-1.5 text-[11px] font-semibold ${
                                  testInfo.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                                }`}
                              >
                                {testInfo.text}
                              </span>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {!isActiveModel && m.enabled && (
                              <button
                                type="button"
                                disabled={mutatingModels}
                                onClick={() => void handleSetActive(selectedProvider.id, m.id)}
                                className="dv-btn-tint-xs h-7 px-2 disabled:opacity-40"
                              >
                                设为默认
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={testingModel !== null || mutatingModels}
                              onClick={() => void handleTestModel(m.id)}
                              title={`测试模型 ${m.id}`}
                              aria-label={`测试模型 ${m.id}`}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 transition hover:bg-blue-50 hover:text-[#2563EB] disabled:opacity-40"
                            >
                              {testingThis ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" />
                              ) : (
                                <PlugZap className="h-3.5 w-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={mutatingModels}
                              onClick={() => openEditModel(m)}
                              title="编辑模型"
                              aria-label={`编辑模型 ${m.id}`}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={mutatingModels}
                              onClick={() => void handleDeleteModel(m)}
                              title="移除模型"
                              aria-label={`移除模型 ${m.id}`}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 transition hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                            <ToggleSwitch
                              checked={m.enabled}
                              disabled={mutatingModels}
                              onChange={() => void handleToggleModelEnabled(m)}
                              ariaLabel={`启用模型 ${m.id}`}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex items-start gap-2 rounded-[8px] border border-blue-200/80 bg-blue-50/70 px-3 py-2 text-[11px] leading-5 text-blue-900">
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-700" />
                <span>各供应商 API Key 独立以 AES-256-GCM 加密保存在本机，切换不丢 Key；测试连接仅在协议与主机端口一致时复用密钥。</span>
              </div>

              {feedback && <InlineAlert tone={feedback.tone} mono={false} message={feedback.msg} />}
            </div>
          )}
        </div>
      </div>

      {/* 粘性底栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
        <button
          type="button"
          disabled={!selectedProvider || !firstTestableModel || testingModel !== null || saving}
          onClick={() => void handleTestModel(firstTestableModel)}
          title={firstTestableModel ? `测试 ${firstTestableModel}` : '测试连接'}
          className="dv-btn-tint min-w-0 max-w-[240px]"
        >
          {testingModel ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <PlugZap className="h-3.5 w-3.5 shrink-0" />}
          <span className="truncate">{firstTestableModel ? `测试 ${firstTestableModel}` : '测试连接'}</span>
        </button>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
          <button type="submit" disabled={!selectedProvider || saving} className="dv-btn-primary">
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            保存配置
          </button>
        </div>
      </div>
    </form>

      {/* 添加/编辑模型弹窗（置于外层 form 之外，避免回车误触保存供应商配置） */}
      <Modal
        open={modelModalOpen}
        title={editingModelOrigId ? '编辑模型' : '添加模型'}
        subtitle={name ? `所属供应商：${name}` : undefined}
        maxWidthClass="max-w-md"
        closeLabel="关闭模型弹窗"
        onClose={() => !savingModel && setModelModalOpen(false)}
      >
        <form onSubmit={(e) => void handleSubmitModel(e)} className="flex min-h-0 flex-1 flex-col text-xs">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
            {modelError && <InlineAlert message={modelError} mono={false} />}
            <div className="space-y-1">
              <label htmlFor="ai-m-id" className="block font-semibold text-slate-700">
                模型 ID *
              </label>
              <input
                id="ai-m-id"
                type="text"
                autoFocus
                value={mId}
                onChange={(e) => {
                  setMId(e.target.value);
                  if (modelError) setModelError('');
                }}
                placeholder="例如：deepseek-flash 或 ep-xxxxx"
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="ai-m-name" className="block font-semibold text-slate-700">
                  显示名（可选）
                </label>
                <input
                  id="ai-m-name"
                  type="text"
                  value={mName}
                  onChange={(e) => setMName(e.target.value)}
                  placeholder="例如：主力诊断模型"
                  className="dv-input h-9 w-full px-3"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="ai-m-ctx" className="block font-semibold text-slate-700">
                  上下文标签（可选）
                </label>
                <input
                  id="ai-m-ctx"
                  type="text"
                  value={mCtx}
                  onChange={(e) => setMCtx(e.target.value)}
                  placeholder="例如：1M / 128K"
                  className="dv-input font-mono-code h-9 w-full px-3"
                />
              </div>
            </div>
            <div className="flex items-center gap-5 pt-1">
              <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-slate-700">
                <input
                  type="checkbox"
                  checked={mVision}
                  onChange={(e) => setMVision(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[#2563EB]"
                />
                视觉理解
              </label>
              <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-slate-700">
                <input
                  type="checkbox"
                  checked={mReasoning}
                  onChange={(e) => setMReasoning(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[#2563EB]"
                />
                深度推理
              </label>
            </div>
          </div>
          <div className="flex shrink-0 justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
            <button
              type="button"
              disabled={savingModel}
              onClick={() => setModelModalOpen(false)}
              className="dv-btn-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!mId.trim() || savingModel}
              className="dv-btn-primary"
            >
              {savingModel && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {editingModelOrigId ? '保存模型' : '添加到列表'}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
