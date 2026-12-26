import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Eraser, FolderSearch, Loader2, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, NotifyFn, VolumeSummary } from '../types';
import { errorMessage, formatBytes, formatDateTime } from '../utils';
import DisconnectedState from './DisconnectedState';
import EmptyState from './EmptyState';
import SearchInput from './SearchInput';
import SegmentedControl from './SegmentedControl';
import { TableSkeleton } from './Skeleton';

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
  onOpenFilePath?: (path: string) => void;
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
  onOpenFilePath,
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
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setCreating(false);
    setPruning(false);
    setDeletingName(null);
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
    if (deletingName) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('删除数据卷', `确定删除数据卷「${v.name}」吗？数据将被永久删除！`, {
      confirmLabel: '永久删除',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    setDeletingName(v.name);
    try {
      await api.removeVolume(targetServer, v.name, false);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已删除数据卷 ${v.name}`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) {
        setDeletingName(null);
      }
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

  const inUseCount = volumes.filter((v) => v.inUse).length;
  const unusedCount = volumes.length - inUseCount;

  const shortVolName = (name: string) =>
    name.length > 28 ? `${name.slice(0, 12)}…${name.slice(-10)}` : name;

  return (
    <main className="flex h-full flex-col bg-bg">
      <div className="dv-module-header shrink-0 px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold leading-tight tracking-tight text-fg">数据卷管理</h2>
            <div className="mt-1 flex items-center gap-3 text-caption leading-none tabular-nums text-fg-3">
              <span>总计 <strong className="font-semibold text-fg">{volumes.length}</strong></span>
              <span aria-hidden="true">·</span>
              <span>挂载中 <strong className="font-semibold text-fg-2">{inUseCount}</strong></span>
              <span aria-hidden="true">·</span>
              <span>
                未使用{' '}
                <strong className={`font-semibold ${unusedCount > 0 ? 'text-warning-fg' : 'text-fg-2'}`}>
                  {unusedCount}
                </strong>
              </span>
            </div>
          </div>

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
              inputClassName="w-40 bg-surface-2 focus:bg-surface"
            />
            <form onSubmit={handleCreate} className="flex items-center gap-2">
              <input
                type="text"
                aria-label="新数据卷名称"
                placeholder="输入新卷名称"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className={`dv-input h-8 w-36 bg-surface-2 px-3 focus:bg-surface ${newName ? 'font-mono-code' : ''}`}
              />
              <button type="submit" disabled={!connected || creating || !newName.trim()} className="dv-btn-primary h-8 shrink-0 px-3 text-xs">
                {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                <span>创建</span>
              </button>
            </form>
            <button type="button" onClick={() => void handlePrune()} disabled={!connected || pruning} className="dv-btn-secondary h-8 px-3 text-xs">
              {pruning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5 text-fg-3" />}
              <span>清理未用</span>
            </button>
          </div>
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
        <div className="dv-panel">
          {loading && volumes.length === 0 ? (
            <TableSkeleton rows={6} cols={5} />
          ) : (
          <div className="overflow-x-auto">
          <table className="w-full table-fixed text-left">
            <thead className="sticky top-0 z-10 border-b border-line bg-surface-2/90 text-xs text-fg-3 backdrop-blur-sm">
              <tr className="h-9">
                <th className="w-[24%] px-4 font-medium">名称</th>
                <th className="w-[68px] whitespace-nowrap px-3 font-medium">驱动</th>
                <th className="w-[88px] whitespace-nowrap px-3 font-medium">状态</th>
                <th className="px-3 font-medium">宿主机挂载点</th>
                <th className="hidden w-[138px] whitespace-nowrap px-3 font-medium xl:table-cell">创建时间</th>
                <th className="w-[106px] whitespace-nowrap px-3 text-center font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line text-sm">
              {filtered.map((v) => (
                <tr key={v.name} className="group h-11 transition-colors hover:bg-surface-2/70">
                  <td className="font-mono-code truncate px-4 py-2 text-xs font-medium text-fg" title={v.name}>
                    {shortVolName(v.name)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-fg-2">{v.driver}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    {v.inUse ? (
                      <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-sm bg-success-soft px-2 text-caption font-medium leading-none text-success-fg ring-1 ring-inset ring-success-border">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
                        <span className="leading-none">挂载中</span>
                      </span>
                    ) : (
                      <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-sm bg-sunken px-2 text-caption font-medium leading-none text-fg-2 ring-1 ring-inset ring-line">
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-fg-3" />
                        <span className="leading-none">未使用</span>
                      </span>
                    )}
                  </td>
                  <td className="font-mono-code truncate px-3 py-2 text-xs text-fg-3" title={v.mountpoint}>
                    {v.mountpoint}
                  </td>
                  <td className="font-mono-code tabular-nums hidden whitespace-nowrap px-3 py-2 text-xs text-fg-3 xl:table-cell">
                    {formatDateTime(v.createdAt)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">
                    <div className="inline-flex items-center justify-end gap-1">
                      {!isLocal && onOpenFilePath && v.mountpoint.startsWith('/') && (
                        <button
                          type="button"
                          onClick={() => onOpenFilePath(v.mountpoint)}
                          title={`在文件管理中打开 ${v.mountpoint}`}
                          className="dv-btn-ghost h-7 w-7 p-0 text-fg-2 hover:text-fg"
                        >
                          <FolderSearch className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={v.inUse || deletingName !== null}
                        onClick={() => void handleDelete(v)}
                        title={v.inUse ? '使用中的卷无法直接删除' : '删除数据卷'}
                        className="dv-btn-row-danger opacity-80 transition-opacity hover:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 disabled:border-line disabled:bg-transparent disabled:text-fg-3 disabled:opacity-55"
                      >
                        {deletingName === v.name ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                        <span>删除</span>
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-4">
                    <EmptyState
                      variant="embedded"
                      icon={<Plus className="h-5 w-5" />}
                      title={
                        volumes.length === 0
                          ? '暂无数据卷'
                          : usageFilter === 'unused' && !query.trim()
                            ? '暂无未使用的数据卷'
                            : '无匹配数据卷'
                      }
                      description="可在上方输入卷名快速创建新的持久化数据卷。"
                    />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
          )}
          <div className="flex items-center justify-between border-t border-line bg-surface-2/60 px-4 py-2 text-xs text-fg-3">
            <span>共 {filtered.length} 个数据卷</span>
            <span className="font-mono-code tabular-nums">未使用 {unusedCount} 个</span>
          </div>
        </div>
      </div>
      )}
    </main>
  );
}
