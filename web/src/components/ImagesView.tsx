import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Download, Eraser, Loader2, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, ImageSummary, NotifyFn } from '../types';
import { errorMessage, formatBytes, formatUnixDate } from '../utils';
import DisconnectedState from './DisconnectedState';
import EmptyState from './EmptyState';
import SearchInput from './SearchInput';
import { TableSkeleton } from './Skeleton';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  refreshTick: number;
  initialQuery?: string;
  intentTick?: number;
  onAddServer: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

export default function ImagesView({
  serverId,
  isLocal,
  connecting = false,
  retrying = false,
  connected,
  connError,
  refreshTick,
  initialQuery,
  intentTick,
  onAddServer,
  onRetry,
  onResetHostKey,
  onNotify,
  onConfirm,
}: Props) {
  const [query, setQuery] = useState(initialQuery ?? '');

  useEffect(() => {
    if (initialQuery !== undefined) {
      setQuery(initialQuery);
    }
  }, [initialQuery, intentTick]);
  const [pullRef, setPullRef] = useState('');
  const [pulling, setPulling] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setPulling(false);
    setPruning(false);
    setDeletingId(null);
  }, [serverId]);

  const { data: images, loading, reload } = useServerData<ImageSummary[]>(
    serverId,
    api.listImages,
    { initial: [], enabled: connected, refreshKey: refreshTick, keepPreviousData: true, onError: (msg) => onNotify(false, msg) },
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = !q
      ? [...images]
      : images.filter(
          (i) =>
            i.shortId.toLowerCase().includes(q) ||
            (i.repoTags ?? []).some((t) => t.toLowerCase().includes(q)) ||
            (i.dangling && ('<none>'.includes(q) || '悬空'.includes(q))),
        );
    // 优先展示正常镜像，悬空镜像（<none>:<none>）归置在底部
    return list.sort((a, b) => (a.dangling ? 1 : 0) - (b.dangling ? 1 : 0));
  }, [images, query]);

  const handlePull = async (e: FormEvent) => {
    e.preventDefault();
    if (pulling) return;
    const ref = pullRef.trim();
    if (!ref) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    setPulling(true);
    try {
      const res = await api.pullImage(targetServer, ref);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, res.message || `已拉取 ${ref}`);
      setPullRef('');
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setPulling(false);
    }
  };

  const handleDelete = async (im: ImageSummary) => {
    if (deletingId) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const label = im.repoTags?.[0] || im.shortId;
    const ok = await onConfirm('删除镜像', `确定删除镜像「${label}」吗？`, {
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    setDeletingId(im.id);
    try {
      await api.removeImage(targetServer, im.id, false);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已删除镜像 ${label}`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      const msg = errorMessage(err);
      const lower = msg.toLowerCase();
      const isMultiTagConflict =
        !im.inUse &&
        (lower.includes('multiple repositories') ||
          ((im.repoTags?.length ?? 0) > 1 &&
            lower.includes('must be forced') &&
            !lower.includes('container') &&
            !lower.includes('cannot be forced')));
      if (!isMultiTagConflict) {
        onNotify(false, msg);
        return;
      }
      setDeletingId(null);
      const forceOk = await onConfirm(
        '强制移除多标签镜像',
        `镜像「${label}」同时关联了多个标签（当前未被容器使用），确定一并强制移除全部标签吗？`,
        { confirmLabel: '强制删除', danger: true },
      );
      if (!forceOk || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      setDeletingId(im.id);
      try {
        await api.removeImage(targetServer, im.id, true);
        if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
        onNotify(true, `已强制删除镜像 ${label}`);
        await reload(targetServer);
      } catch (err2) {
        if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) {
          onNotify(false, errorMessage(err2));
        }
      }
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) {
        setDeletingId(null);
      }
    }
  };

  const handlePrune = async () => {
    if (pruning) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('清理悬空镜像', '将清理所有 <none> 悬空镜像以释放磁盘空间，确定继续？', {
      confirmLabel: '清理',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    setPruning(true);
    try {
      const res = await api.pruneImages(targetServer);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `清理悬空镜像完成，释放 ${formatBytes(res.spaceReclaimed)}`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setPruning(false);
    }
  };

  const filteredSize = filtered.reduce((acc, i) => acc + i.size, 0);
  const danglingCount = images.filter((i) => i.dangling).length;
  const inUseCount = images.filter((i) => i.inUse).length;
  const maxSize = Math.max(1, ...images.map((i) => i.size));

  return (
    <main className="flex h-full flex-col bg-bg">
      <div className="dv-module-header shrink-0 px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <div>
              <h2 className="text-base font-semibold leading-tight tracking-tight text-fg">镜像管理</h2>
              <div className="mt-1 flex items-center gap-3 text-caption leading-none tabular-nums text-fg-3">
                <span>总计 <strong className="font-semibold text-fg">{images.length}</strong></span>
                <span aria-hidden="true">·</span>
                <span>使用中 <strong className="font-semibold text-fg-2">{inUseCount}</strong></span>
                <span aria-hidden="true">·</span>
                <span>
                  悬空{' '}
                  <strong className={`font-semibold ${danglingCount > 0 ? 'text-warning-fg' : 'text-fg-2'}`}>
                    {danglingCount}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>体积 <strong className="font-semibold text-fg-2">{formatBytes(filteredSize)}</strong></span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder="过滤镜像…"
              inputClassName="w-40 bg-surface-2 focus:bg-surface"
            />
            <form onSubmit={handlePull} className="flex items-center gap-2">
              <input
                type="text"
                aria-label="拉取镜像名称"
                placeholder="如 nginx:alpine"
                value={pullRef}
                onChange={(e) => setPullRef(e.target.value)}
                className={`dv-input h-8 w-44 bg-surface-2 px-3 focus:bg-surface ${pullRef ? 'font-mono-code' : ''}`}
              />
              <button type="submit" disabled={!connected || pulling || !pullRef.trim()} className="dv-btn-primary h-8 shrink-0 px-3 text-xs">
                {pulling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                <span>拉取</span>
              </button>
            </form>
            <button type="button" onClick={() => void handlePrune()} disabled={!connected || pruning} className="dv-btn-secondary h-8 px-3 text-xs">
              {pruning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5 text-fg-3" />}
              <span>清理悬空</span>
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
          {loading && images.length === 0 ? (
            <TableSkeleton rows={7} cols={5} />
          ) : (
          <div className="overflow-x-auto">
          <table className="w-full table-fixed text-left">
            <thead className="sticky top-0 z-10 border-b border-line bg-surface-2/90 text-xs text-fg-3 backdrop-blur-sm">
              <tr className="h-9">
                <th className="px-4 font-medium">镜像标签</th>
                <th className="hidden w-[108px] whitespace-nowrap px-3 font-medium xl:table-cell">ID</th>
                <th className="w-[90px] whitespace-nowrap px-3 font-medium">状态</th>
                <th className="w-[120px] whitespace-nowrap px-3 text-right font-medium">大小</th>
                <th className="hidden w-[104px] whitespace-nowrap px-3 font-medium lg:table-cell">创建</th>
                <th className="w-[78px] whitespace-nowrap px-4 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line text-sm">
              {filtered.map((im) => {
                const tags = im.repoTags?.length ? im.repoTags : [im.shortId];
                const pct = Math.max(4, Math.min(100, (im.size / maxSize) * 100));
                return (
                  <tr key={im.id} className="group h-11 transition-colors hover:bg-surface-2/70">
                    <td className="px-4 py-2">
                      <div className="flex flex-wrap gap-1">
                        {tags.map((tag) => (
                          <span
                            key={tag}
                            title={tag}
                            className={`font-mono-code inline-block h-[22px] max-w-full truncate rounded-sm px-1.5 align-middle text-xs leading-[22px] ${
                              im.dangling
                                ? 'bg-warning-soft text-warning-fg'
                                : 'bg-sunken font-medium text-fg'
                            }`}
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="font-mono-code hidden whitespace-nowrap px-3 py-2 text-xs text-fg-3 xl:table-cell">
                      {im.shortId}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      {im.inUse ? (
                        <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-sm bg-success-soft px-2 text-caption font-medium leading-none text-success-fg ring-1 ring-inset ring-success-border">
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
                          <span className="leading-none">使用中</span>
                        </span>
                      ) : im.dangling ? (
                        <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-sm bg-warning-soft px-2 text-caption font-medium leading-none text-warning-fg ring-1 ring-inset ring-warning-border">
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
                          <span className="leading-none">悬空</span>
                        </span>
                      ) : (
                        <span className="inline-flex h-[22px] items-center gap-1.5 whitespace-nowrap rounded-sm bg-sunken px-2 text-caption font-medium leading-none text-fg-2 ring-1 ring-inset ring-line">
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-fg-3" />
                          <span className="leading-none">未使用</span>
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <div className="font-mono-code tabular-nums text-xs text-fg-2">
                        {formatBytes(im.size)}
                      </div>
                      <div className="mt-1 ml-auto h-[3px] w-16 overflow-hidden rounded-full bg-fg/10">
                        <div
                          className={`h-full rounded-full ${im.dangling ? 'bg-warning' : 'bg-accent/75'}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </td>
                    <td className="font-mono-code tabular-nums hidden whitespace-nowrap px-3 py-2 text-xs text-fg-3 lg:table-cell">
                      {formatUnixDate(im.created)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2 text-right">
                      <button
                        type="button"
                        disabled={im.inUse || deletingId !== null}
                        title={im.inUse ? '使用中的镜像不可直接删除' : '删除镜像'}
                        onClick={() => void handleDelete(im)}
                        className="dv-btn-row-danger opacity-80 transition-opacity hover:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 disabled:border-line disabled:bg-transparent disabled:text-fg-3 disabled:opacity-55"
                      >
                        {deletingId === im.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                        <span>删除</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-4">
                    <EmptyState
                      variant="embedded"
                      icon={<Download className="h-5 w-5" />}
                      title={images.length === 0 ? '暂无镜像' : '无匹配镜像'}
                      description={images.length === 0 ? '可在上方输入镜像名（如 nginx:alpine）拉取镜像。' : '尝试调整搜索关键词。'}
                    />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
          )}
          <div className="flex items-center justify-between border-t border-line bg-surface-2/60 px-4 py-2 text-xs text-fg-3">
            <span>共 {filtered.length} 个镜像</span>
            <span className="font-mono-code tabular-nums">当前列表体积 {formatBytes(filteredSize)}</span>
          </div>
        </div>
      </div>
      )}
    </main>
  );
}
