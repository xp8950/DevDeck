import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Eraser, Loader2, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, NotifyFn, VolumeSummary } from '../types';
import { errorMessage, formatBytes, formatDateTime } from '../utils';
import DisconnectedState from './DisconnectedState';
import RefreshIconButton from './RefreshIconButton';
import SearchInput from './SearchInput';
import SegmentedControl from './SegmentedControl';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  refreshTick: number;
  initialFilter?: 'all' | 'unused';
  intentTick?: number;
  onAddServer: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

export default function VolumesView({
  serverId,
  isLocal,
  connecting = false,
  retrying = false,
  connected,
  connError,
  refreshTick,
  initialFilter,
  intentTick,
  onAddServer,
  onRetry,
  onResetHostKey,
  onNotify,
  onConfirm,
}: Props) {
  const [query, setQuery] = useState('');
  const [usageFilter, setUsageFilter] = useState<'all' | 'unused'>(initialFilter ?? 'all');

  useEffect(() => {
    if (initialFilter) {
      setUsageFilter(initialFilter);
    }
  }, [initialFilter, intentTick]);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [pruning, setPruning] = useState(false);
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setCreating(false);
    setPruning(false);
  }, [serverId]);

  const { data: volumes, loading, reload } = useServerData<VolumeSummary[]>(
    serverId,
    api.listVolumes,
    { initial: [], enabled: connected, refreshKey: refreshTick, keepPreviousData: true, onError: (msg) => onNotify(false, msg) },
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return volumes.filter((v) => {
      if (usageFilter === 'unused' && v.inUse) return false;
      return !q || v.name.toLowerCase().includes(q) || v.mountpoint.toLowerCase().includes(q);
    });
  }, [volumes, query, usageFilter]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (creating) return;
    const name = newName.trim();
    if (!name) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    setCreating(true);
    try {
      await api.createVolume(targetServer, name, 'local');
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已创建数据卷 ${name}`);
      setNewName('');
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setCreating(false);
    }
  };

  const handleDelete = async (v: VolumeSummary) => {
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('删除数据卷', `确定删除数据卷「${v.name}」吗？数据将被永久删除！`, {
      confirmLabel: '永久删除',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    try {
      await api.removeVolume(targetServer, v.name, false);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已删除数据卷 ${v.name}`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    }
  };

  const handlePrune = async () => {
    if (pruning) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('清理未用数据卷', '将删除所有未被任何容器挂载的匿名数据卷，确定继续？', {
      confirmLabel: '清理',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    setPruning(true);
    try {
      const res = await api.pruneVolumes(targetServer);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已清理 ${res.count} 个未使用卷，释放 ${formatBytes(res.spaceReclaimed)}`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setPruning(false);
    }
  };

  return (
    <div className="flex h-full flex-col bg-[#F7FAFE]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE5F2] bg-white px-5 py-3">
        <form onSubmit={handleCreate} className="flex min-w-[240px] max-w-sm flex-1 items-center gap-2">
          <input
            type="text"
            aria-label="新数据卷名称"
            placeholder="输入新数据卷名称"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            className="dv-input font-mono-code flex-1 bg-[#F7FAFE] px-3 focus:bg-white"
          />
          <button type="submit" disabled={!connected || creating || !newName.trim()} className="dv-btn-primary shrink-0">
            {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            创建
          </button>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            ariaLabel="数据卷状态筛选"
            value={usageFilter}
            onChange={setUsageFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'unused', label: '未使用' },
            ]}
          />
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="过滤卷名或路径…"
            inputClassName="w-44 bg-[#F7FAFE] focus:bg-white"
          />
          <button type="button" onClick={() => void handlePrune()} disabled={!connected || pruning} className="dv-btn-secondary">
            {pruning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5 text-blue-600" />}
            清理未用卷
          </button>
          <RefreshIconButton loading={loading} disabled={!connected || loading} label="刷新数据卷列表" onClick={() => void reload(serverId)} />
        </div>
      </div>

      {!connected ? (
        <div className="min-h-0 flex-1">
          <DisconnectedState
            isLocal={isLocal}
            connecting={connecting}
            retrying={retrying}
            connError={connError}
            onAddServer={onAddServer}
            onRetry={onRetry}
            onResetHostKey={onResetHostKey}
          />
        </div>
      ) : (
      <div className="min-h-0 flex-1 overflow-auto p-5">
        <div className="dv-card overflow-x-auto">
          <table className="w-full min-w-[780px] text-left text-xs">
            <thead className="border-b border-[#DCE5F2] bg-[#F7FAFE] text-xs text-slate-500">
              <tr>
                <th className="px-4 py-2.5 font-semibold">名称</th>
                <th className="w-[78px] whitespace-nowrap px-4 py-2.5 font-semibold">驱动</th>
                <th className="w-[88px] whitespace-nowrap px-4 py-2.5 font-semibold">状态</th>
                <th className="px-4 py-2.5 font-semibold">宿主机挂载点</th>
                <th className="w-[152px] whitespace-nowrap px-4 py-2.5 font-semibold">创建时间</th>
                <th className="w-[92px] whitespace-nowrap px-4 py-2.5 text-right font-semibold">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EFF3F9]">
              {filtered.map((v) => (
                <tr key={v.name} className="hover:bg-blue-50/35">
                  <td className="font-mono-code max-w-[260px] truncate px-4 py-2.5 font-semibold text-slate-900" title={v.name}>
                    {v.name}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-slate-600">{v.driver}</td>
                  <td className="whitespace-nowrap px-4 py-2.5">
                    {v.inUse ? (
                      <span className="inline-flex h-5 items-center whitespace-nowrap rounded-[4px] bg-emerald-50 px-1.5 text-[11px] font-semibold text-emerald-700">
                        挂载中
                      </span>
                    ) : (
                      <span className="inline-flex h-5 items-center whitespace-nowrap rounded-[4px] bg-slate-100 px-1.5 text-[11px] font-medium text-slate-600">
                        未使用
                      </span>
                    )}
                  </td>
                  <td className="font-mono-code max-w-[340px] truncate px-4 py-2.5 text-slate-500" title={v.mountpoint}>
                    {v.mountpoint}
                  </td>
                  <td className="tabular-nums whitespace-nowrap px-4 py-2.5 text-slate-500">
                    {formatDateTime(v.createdAt)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right">
                    <button
                      type="button"
                      disabled={v.inUse}
                      onClick={() => void handleDelete(v)}
                      title={v.inUse ? '使用中的卷无法直接删除' : '删除数据卷'}
                      className="dv-btn-row-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      删除
                    </button>
                  </td>
                </tr>
              ))}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-400">
                    {loading
                      ? '加载中…'
                      : volumes.length === 0
                        ? '暂无数据卷'
                        : usageFilter === 'unused' && !query.trim()
                          ? '暂无未使用的数据卷'
                          : '无匹配数据卷'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div className="flex items-center justify-between border-t border-[#DCE5F2] bg-[#EFF5FC] px-4 py-2 text-[11px] text-slate-600">
            <span>共 {filtered.length} 个数据卷</span>
            <span className="tabular-nums">未使用 {filtered.filter((v) => !v.inUse).length} 个</span>
          </div>
        </div>
      </div>
      )}
    </div>
  );
}
