import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  Loader2,
  PlugZap,
  Plus,
  Save,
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
import ProviderIcon from './ProviderIcon';
import SecretInput from './SecretInput';
import Select from './Select';

interface Props {
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
  onClose: () => void;
  onChanged?: () => void;
  onBusyChange?: (busy: boolean) => void;
}

const GROUP_ORDER = ['国际主流', '国产主流', '自定义'];

export default function AISettingsPanel({ onNotify, onConfirm, onClose, onChanged, onBusyChange }: Props) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [presets, setPresets] = useState<AIPreset[]>([]);
  const [workspace, setWorkspace] = useState<AIWorkspaceView | null>(null);
  const [mode, setMode] = useState<'detail' | 'picker'>('detail');
  const [selectedId, setSelectedId] = useState<string>('');
  const [addingPresetKey, setAddingPresetKey] = useState<string | null>(null);

  // 当前选中供应商草稿（直接绑定真实 API Key，掩码展示，无需“留空保留”）
  const [name, setName] = useState('');
  const [format, setFormat] = useState<AIFormat>('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState<AIModelEntry[]>([]);

  // 内联快速添加模型（取代繁琐的 5 字段二级弹窗）
  const [addingModelOpen, setAddingModelOpen] = useState(false);
  const [newModelId, setNewModelId] = useState('');

  // 全局推理参数
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [maxTokensText, setMaxTokensText] = useState('4096');
  const [timeoutSecText, setTimeoutSecText] = useState('90');

  const [saving, setSaving] = useState(false);
  const [deletingProvider, setDeletingProvider] = useState(false);
  const [mutatingModels, setMutatingModels] = useState(false);
  const [testingModel, setTestingModel] = useState<string | null>(null);
  const [modelLatencies, setModelLatencies] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [errorMsg, setErrorMsg] = useState('');

  const mountedRef = useRef(true);
  const selectedIdRef = useRef(selectedId);
  const addModelInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const isPanelBusy = saving || deletingProvider || mutatingModels || addingPresetKey !== null;
  useEffect(() => {
    onBusyChange?.(isPanelBusy);
    return () => {
      onBusyChange?.(false);
    };
  }, [isPanelBusy, onBusyChange]);

  const syncDraftFromProvider = useCallback((p: AIProviderView | undefined) => {
    setErrorMsg('');
    setNewModelId('');
    setAddingModelOpen(false);
    if (!p) {
      setName('');
      setFormat('openai');
      setBaseUrl('');
      setApiKey('');
      setModels([]);
      return;
    }
    setName(p.name);
    setFormat(p.format);
    setBaseUrl(p.baseUrl);
    setApiKey(p.apiKey ?? '');
    setModels(Array.isArray(p.models) ? p.models.map((m) => ({ ...m, enabled: true })) : []);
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

  const handleAddPreset = async (preset: AIPreset) => {
    if (addingPresetKey) return;
    setAddingPresetKey(preset.key);
    try {
      const initialModels: AIModelEntry[] = preset.presetModels?.length
        ? preset.presetModels.map((m) => ({ id: m.id, enabled: true }))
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
      onChanged?.();
      if (!mountedRef.current) return;
      setWorkspace(ws);
      setMode('detail');
      setSelectedId(created.id);
      syncDraftFromProvider(created);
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
      // 若旧数据中该供应商或模型曾被单独停用，设为默认时自动激活，避免无开关可恢复。
      const targetProv = workspace?.providers.find((p) => p.id === providerId);
      if (
        targetProv &&
        targetProv.baseUrl.trim() &&
        (!targetProv.enabled || targetProv.models.some((m) => !m.enabled))
      ) {
        await api.updateAIProvider(providerId, {
          presetKey: targetProv.presetKey,
          name: targetProv.name,
          format: targetProv.format,
          baseUrl: targetProv.baseUrl,
          enabled: true,
          models: targetProv.models.map((m) => ({ ...m, enabled: true })),
        });
      }
      const patch = modelId
        ? { activeProviderId: providerId, activeModelId: modelId }
        : { activeProviderId: providerId };
      const updated = await api.updateAIWorkspace(patch);
      onChanged?.();
      if (!mountedRef.current) return;
      setWorkspace(updated);
    } catch (e) {
      if (mountedRef.current) onNotify(false, errorMessage(e, '切换默认项失败'));
    }
  };

  const persistSavedModels = async (nextModels: AIModelEntry[]): Promise<AIProviderView | null> => {
    if (!selectedProvider) return null;
    const targetId = selectedProvider.id;
    const normalized = nextModels.map((m) => ({ ...m, enabled: true }));
    setMutatingModels(true);
    try {
      const updated = await api.updateAIProvider(targetId, {
        presetKey: selectedProvider.presetKey,
        name: selectedProvider.name,
        format: selectedProvider.format,
        baseUrl: selectedProvider.baseUrl,
        enabled: Boolean(selectedProvider.baseUrl.trim()),
        models: normalized,
      });
      const ws = await api.getAIWorkspace();
      onChanged?.();
      if (!mountedRef.current) return null;
      setWorkspace(ws);
      if (selectedIdRef.current === targetId) {
        setModels(updated.models.map((m) => ({ ...m, enabled: true })));
      }
      return updated;
    } finally {
      if (mountedRef.current) setMutatingModels(false);
    }
  };

  const handleAddModelInline = async () => {
    if (!selectedProvider || mutatingModels) return;
    const id = newModelId.trim();
    if (!id) return;
    if (models.some((m) => m.id === id)) {
      setErrorMsg(`模型「${id}」已在列表中`);
      return;
    }
    setErrorMsg('');
    const nextList = [...models, { id, enabled: true }];
    try {
      await persistSavedModels(nextList);
      if (!mountedRef.current) return;
      setNewModelId('');
      setAddingModelOpen(false);
    } catch (err) {
      if (mountedRef.current) setErrorMsg(errorMessage(err, '添加模型失败'));
    }
  };

  const handleDeleteModel = async (entry: AIModelEntry) => {
    if (mutatingModels) return;
    const nextList = models.filter((m) => m.id !== entry.id);
    setErrorMsg('');
    try {
      await persistSavedModels(nextList);
    } catch (err) {
      if (mountedRef.current) setErrorMsg(errorMessage(err, '移除模型失败'));
    }
  };

  const handleSave = async (e?: FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedProvider || !workspace) return;
    const targetId = selectedProvider.id;
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKey.trim();

    if (!trimmedName) {
      setErrorMsg('供应商名称不能为空');
      return;
    }
    if (!trimmedUrl) {
      setErrorMsg('请填写 Base URL');
      return;
    }
    const maxTokens = Number.parseInt(maxTokensText.trim(), 10);
    const timeoutSec = Number.parseInt(timeoutSecText.trim(), 10);
    if (!Number.isInteger(maxTokens) || maxTokens < 256 || maxTokens > 16384) {
      setErrorMsg('最大输出 Token 须为 256–16384 之间的整数');
      return;
    }
    if (!Number.isInteger(timeoutSec) || timeoutSec < 10 || timeoutSec > 180) {
      setErrorMsg('请求超时须为 10–180 秒之间的整数');
      return;
    }

    setSaving(true);
    setErrorMsg('');
    try {
      const updated = await api.updateAIProvider(targetId, {
        presetKey: selectedProvider.presetKey,
        name: trimmedName,
        format,
        baseUrl: trimmedUrl,
        apiKey: trimmedKey || undefined,
        clearApiKey: trimmedKey === '',
        enabled: true,
        models: models.map((m) => ({ ...m, enabled: true })),
      });
      if (mountedRef.current) {
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                providers: prev.providers.map((p) => (p.id === updated.id ? updated : p)),
              }
            : prev,
        );
        if (selectedIdRef.current === targetId) {
          setApiKey(updated.apiKey ?? trimmedKey);
          setModels(updated.models.map((m) => ({ ...m, enabled: true })));
        }
      }
      const ws = await api.updateAIWorkspace({ enabled: true, maxTokens, timeoutSec });
      onChanged?.();
      if (!mountedRef.current) return;
      setWorkspace(ws);
      onNotify(true, `已保存 ${updated.name}`);
    } catch (err) {
      if (mountedRef.current && selectedIdRef.current === targetId) {
        setErrorMsg(errorMessage(err, '保存配置失败'));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleDeleteProvider = async () => {
    if (!selectedProvider || deletingProvider || saving) return;
    const target = selectedProvider;
    const ok = await onConfirm(
      '删除供应商',
      `确定删除「${target.name}」吗？`,
      { confirmLabel: '确认删除', danger: true },
    );
    if (!ok) return;
    setDeletingProvider(true);
    try {
      const ws = await api.deleteAIProvider(target.id);
      onChanged?.();
      if (!mountedRef.current) return;
      setWorkspace(ws);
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
    } finally {
      if (mountedRef.current) setDeletingProvider(false);
    }
  };

  const handleTestModel = async (modelId: string) => {
    if (!selectedProvider) return;
    const targetId = selectedProvider.id;
    const m = modelId.trim();
    if (!m) {
      setErrorMsg('请先添加要测试的模型');
      return;
    }
    if (!baseUrl.trim()) {
      setErrorMsg('请先填写 Base URL');
      return;
    }
    const trimmedKey = apiKey.trim();
    const latencyKey = `${targetId}:${m}`;
    setTestingModel(latencyKey);
    setErrorMsg('');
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
        apiKey: trimmedKey || undefined,
        clearApiKey: trimmedKey === '',
        maxTokens: Number.parseInt(maxTokensText, 10) || 4096,
        timeoutSec: Number.parseInt(timeoutSecText, 10) || 90,
      });
      if (!mountedRef.current) return;
      setModelLatencies((prev) => ({
        ...prev,
        [latencyKey]: { ok: true, text: `${res.latencyMs}ms` },
      }));
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = errorMessage(err, '测试连接失败');
      setModelLatencies((prev) => ({ ...prev, [latencyKey]: { ok: false, text: '失败' } }));
      if (selectedIdRef.current === targetId) {
        setErrorMsg(`模型 ${m} 测试失败：${msg}`);
      }
    } finally {
      if (mountedRef.current) setTestingModel(null);
    }
  };

  const isSelectedActive = selectedProvider?.id === workspace?.activeProviderId;
  const effectiveActiveModelId = isSelectedActive
    ? workspace?.activeModelId || models[0]?.id || ''
    : '';

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col text-xs">
        <div className="flex h-64 flex-1 items-center justify-center gap-2 text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
          <span>正在读取 AI 配置…</span>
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

  // 添加供应商列表视图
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
          <h3 className="text-[13px] font-bold text-slate-900">选择要添加的供应商</h3>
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
                        <div className="flex min-w-0 items-center gap-1.5">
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
          <button type="button" disabled={isPanelBusy} onClick={onClose} className="dv-btn-secondary">
            关闭
          </button>
        </div>
      </div>
    );
  }

  const showInlineAddModel = addingModelOpen || models.length === 0;

  return (
    <form onSubmit={(e) => void handleSave(e)} className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:grid md:grid-cols-[224px_1fr]">
        {/* 左栏：已添加供应商列表与推理参数 */}
        <aside className="flex max-md:max-h-[34vh] flex-col border-b border-[#DCE5F2] bg-[#F7FAFE] p-3 md:border-b-0 md:border-r">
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
              const configured = p.hasApiKey || (p.presetKey === 'custom' && Boolean(p.baseUrl.trim()));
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
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          configured ? 'bg-emerald-500' : 'bg-amber-400'
                        }`}
                        title={configured ? '已配置' : '待填 API Key'}
                      />
                      <span className="truncate text-xs font-semibold">{p.name}</span>
                      {active && (
                        <span className="ml-auto inline-flex h-5 shrink-0 items-center rounded-[4px] bg-blue-50 px-1.5 text-[11px] font-semibold text-[#2563EB]">
                          默认
                        </span>
                      )}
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
              className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-xs font-medium text-slate-600 hover:bg-white hover:text-slate-900"
            >
              <span className="inline-flex items-center gap-1.5">
                <SlidersHorizontal className="h-3.5 w-3.5 text-slate-400" />
                推理参数
              </span>
              <span className="font-mono-code text-slate-400">{maxTokensText}</span>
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

        {/* 右栏：简洁直观的供应商配置区 */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-white p-5">
          {selectedProvider && (
            <div className="space-y-4">
              {/* 供应商标题栏 */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E7EEF7] pb-3">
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
                <div className="flex shrink-0 items-center gap-2">
                  {!isSelectedActive ? (
                    <button
                      type="button"
                      onClick={() => void handleSetActive(selectedProvider.id)}
                      className="dv-btn-tint-xs h-7 px-2.5 text-xs"
                    >
                      <Sparkles className="h-3 w-3" />
                      设为默认
                    </button>
                  ) : (
                    <span className="inline-flex h-6 items-center rounded-[4px] bg-blue-50 px-2 text-xs font-semibold text-[#2563EB] ring-1 ring-inset ring-blue-200/80">
                      默认供应商
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleDeleteProvider()}
                    title="删除该供应商"
                    aria-label={`删除供应商 ${name || '当前供应商'}`}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Base URL 与 API 格式 */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_220px]">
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
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="ai-format" className="block font-semibold text-slate-700">
                    接口协议
                  </label>
                  <Select
                    id="ai-format"
                    ariaLabel="接口协议"
                    size="md"
                    fullWidth
                    value={format}
                    onChange={(v) => handleFormatChange(v as AIFormat)}
                    options={[
                      { value: 'anthropic', label: 'Anthropic (/v1/messages)' },
                      { value: 'openai', label: 'OpenAI (/v1/chat/completions)' },
                      { value: 'gemini', label: 'Google Gemini 原生' },
                    ]}
                  />
                </div>
              </div>

              {/* API Key：直接显示真实掩码值，支持小眼睛查看与一键清空，无任何“留空保留”逻辑 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="ai-api-key" className="font-semibold text-slate-700">
                    API Key
                  </label>
                  {selectedProvider.apiKeyUrl && (
                    <a
                      href={selectedProvider.apiKeyUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs font-medium text-[#2563EB] hover:underline"
                    >
                      获取 API Key
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
                <SecretInput
                  key={selectedProvider.id}
                  id="ai-api-key"
                  value={apiKey}
                  allowClear
                  onChange={setApiKey}
                  placeholder="输入 API Key（如 sk-...）"
                  className="h-9"
                />
              </div>

              {/* 模型列表 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-700">
                    模型 <span className="tabular-nums font-normal text-slate-400">({models.length})</span>
                  </span>
                  {!showInlineAddModel && (
                    <button
                      type="button"
                      onClick={() => {
                        setAddingModelOpen(true);
                        requestAnimationFrame(() => addModelInputRef.current?.focus());
                      }}
                      className="dv-btn-tint-xs h-7 px-2.5 text-xs"
                    >
                      <Plus className="h-3 w-3" />
                      添加模型
                    </button>
                  )}
                </div>

                {showInlineAddModel && (
                  <div className="flex items-center gap-2">
                    <input
                      ref={addModelInputRef}
                      type="text"
                      aria-label="新模型 ID"
                      value={newModelId}
                      onChange={(e) => {
                        setNewModelId(e.target.value);
                        if (errorMsg) setErrorMsg('');
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleAddModelInline();
                        } else if (e.key === 'Escape' && models.length > 0) {
                          e.preventDefault();
                          e.stopPropagation();
                          setNewModelId('');
                          setAddingModelOpen(false);
                        }
                      }}
                      placeholder={
                        selectedProvider.presetKey === 'doubao'
                          ? '输入火山方舟接入点 ID（ep-...）或模型名'
                          : '输入模型 ID（如 deepseek-chat），按回车添加'
                      }
                      className="dv-input font-mono-code h-8 flex-1 px-3"
                    />
                    <button
                      type="button"
                      disabled={!newModelId.trim() || mutatingModels}
                      onClick={() => void handleAddModelInline()}
                      className="dv-btn-primary h-8 px-3"
                    >
                      {mutatingModels ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : '添加'}
                    </button>
                    {models.length > 0 && (
                      <button
                        type="button"
                        disabled={mutatingModels}
                        onClick={() => {
                          setNewModelId('');
                          setAddingModelOpen(false);
                        }}
                        className="dv-btn-secondary h-8 px-2.5"
                      >
                        取消
                      </button>
                    )}
                  </div>
                )}

                {models.length > 0 && (
                  <div className="divide-y divide-[#E7EEF7] overflow-hidden rounded-[8px] border border-[#DCE5F2] bg-white">
                    {models.map((m) => {
                      const isActiveModel = effectiveActiveModelId === m.id;
                      const latencyKey = `${selectedProvider.id}:${m.id}`;
                      const testInfo = modelLatencies[latencyKey];
                      const testingThis = testingModel === latencyKey;
                      return (
                        <div
                          key={m.id}
                          className="flex items-center justify-between gap-2 px-3.5 py-2 transition hover:bg-blue-50/30"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="font-mono-code truncate text-xs font-semibold text-slate-900">
                              {m.id}
                            </span>
                            {isActiveModel && (
                              <span className="inline-flex h-5 shrink-0 items-center rounded-[4px] bg-blue-50 px-1.5 text-[11px] font-semibold text-[#2563EB] ring-1 ring-inset ring-blue-200/80">
                                默认
                              </span>
                            )}
                            {testInfo && (
                              <span
                                className={`font-mono-code inline-flex h-5 shrink-0 items-center rounded-[4px] px-1.5 text-[11px] font-semibold ${
                                  testInfo.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                                }`}
                              >
                                {testInfo.text}
                              </span>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            {!isActiveModel && (
                              <button
                                type="button"
                                disabled={mutatingModels}
                                onClick={() => void handleSetActive(selectedProvider.id, m.id)}
                                className="rounded-[5px] px-2 py-1 text-xs font-medium text-[#2563EB] transition hover:bg-blue-50 disabled:opacity-40"
                              >
                                设为默认
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={testingModel !== null || mutatingModels}
                              onClick={() => void handleTestModel(m.id)}
                              title={`测试模型 ${m.id}`}
                              className="inline-flex h-7 items-center gap-1 rounded-[6px] px-2 text-xs font-medium text-slate-600 transition hover:bg-blue-50 hover:text-[#2563EB] disabled:opacity-40"
                            >
                              {testingThis ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" />
                              ) : (
                                <PlugZap className="h-3.5 w-3.5" />
                              )}
                              <span>{testingThis ? '测试中' : '测试'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={mutatingModels}
                              onClick={() => void handleDeleteModel(m)}
                              title="移除模型"
                              aria-label={`移除模型 ${m.id}`}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {errorMsg && <InlineAlert tone="error" mono={false} message={errorMsg} />}
            </div>
          )}
        </div>
      </div>

      {/* 底部操作栏 */}
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
        <button
          type="button"
          disabled={isPanelBusy}
          onClick={onClose}
          className="dv-btn-secondary"
        >
          关闭
        </button>
        <button type="submit" disabled={!selectedProvider || isPanelBusy} className="dv-btn-primary">
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          保存配置
        </button>
      </div>
    </form>
  );
}
