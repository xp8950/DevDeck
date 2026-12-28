import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Download, Eraser, Loader2, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, ImageSummary, NotifyFn } from '../types';
import { errorMessage, formatBytes, formatUnixDate } from '../utils';
import Badge from './Badge';
import DisconnectedState from './DisconnectedState';
import EmptyState from './EmptyState';
import SearchInput from './SearchInput';
import { TableSkeleton } from './Skeleton';
import { Counter } from './fx/AnimatedText';
import TopProgressBar from './fx/TopProgressBar';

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

  const isDanglingImage = (im: ImageSummary) =>
    im.dangling || !im.repoTags?.length || im.repoTags.every((t) => t === '<none>:<none>');

  const handleDelete = async (im: ImageSummary) => {
    if (deletingId) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const dangling = isDanglingImage(im);
    const label = dangling ? im.shortId : im.repoTags[0];
    const sizeText = formatBytes(im.size);
    const ok = await onConfirm(
      dangling ? '删除悬空镜像' : '删除镜像',
      dangling
        ? `确定删除未被引用的悬空镜像 ${im.shortId}（${sizeText}）吗？`
        : `确定删除「${label}」（${sizeText}）吗？`,
      {
        confirmLabel: '删除',
        danger: true,
      },
    );
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    setDeletingId(im.id);
    try {
      await api.removeImage(targetServer, im.id, false);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, dangling ? `已删除悬空镜像 ${im.shortId}` : `已删除镜像 ${label}`);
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
        `「${label}」同时关联了多个标签（当前未被容器使用），确定一并强制移除全部标签吗？`,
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
    const danglingImages = images.filter(isDanglingImage);
    const danglingTotalSize = danglingImages.reduce((acc, i) => acc + i.size, 0);
    const pruneMsg =
      danglingImages.length > 0
        ? `将清理 ${danglingImages.length} 个未被引用的悬空镜像（共 ${formatBytes(danglingTotalSize)}），确定继续？`
        : '将清理所有未被引用的悬空镜像以释放磁盘空间，确定继续？';
    const ok = await onConfirm('清理悬空镜像', pruneMsg, {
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
          <div>
            <h2 className="text-base font-semibold leading-tight tracking-tight text-fg">镜像管理</h2>
            <div className="mt-1 flex items-center gap-3 text-caption leading-none tabular-nums text-fg-3">
              <span>总计 <strong className="font-semibold text-fg"><Counter value={images.length} /></strong></span>
              <span aria-hidden="true">·</span>
              <span>使用中 <strong className="font-semibold text-fg-2"><Counter value={inUseCount} /></strong></span>
              <span aria-hidden="true">·</span>
              <span>
                悬空{' '}
                <strong className={`font-semibold ${danglingCount > 0 ? 'text-warning-fg' : 'text-fg-2'}`}>
                  <Counter value={danglingCount} />
                </strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>体积 <strong className="font-semibold text-fg-2">{formatBytes(filteredSize)}</strong></span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder="过滤镜像…"
              inputClassName="w-40 bg-surface-2 focus:bg-surface"
            />
            <button type="button" onClick={() => void handlePrune()} disabled={!connected || pruning} className="dv-btn-secondary h-8 px-3 text-xs">
              {pruning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5 text-fg-3" />}
              <span>清理悬空</span>
            </button>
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
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden p-5">
        <TopProgressBar visible={loading && images.length > 0} ariaLabel="正在刷新镜像列表" />
        <div className="dv-panel flex max-h-full min-h-0 flex-col">
          {loading && images.length === 0 ? (
            <TableSkeleton rows={7} cols={5} />
          ) : (
          <div className="min-h-0 flex-initial overflow-auto">
          <table className="w-full table-fixed text-left">
            <thead className="dv-thead-sticky sticky top-0 z-10 bg-surface-2/95 text-xs text-fg-3 backdrop-blur-sm">
              <tr className="h-9">
                <th className="px-4 font-medium">镜像标签</th>
                <th className="hidden w-[108px] whitespace-nowrap px-3 font-medium xl:table-cell">ID</th>
                <th className="w-[96px] whitespace-nowrap px-3 font-medium">状态</th>
                <th className="w-[120px] whitespace-nowrap px-3 text-right font-medium">大小</th>
                <th className="hidden w-[104px] whitespace-nowrap px-3 font-medium lg:table-cell">创建</th>
                <th className="w-[82px] whitespace-nowrap px-4 text-right font-medium">操作</th>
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
                        <Badge tone="success" dot>使用中</Badge>
                      ) : im.dangling ? (
                        <Badge tone="warning" dot>悬空</Badge>
                      ) : (
                        <Badge tone="neutral" dot>未使用</Badge>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <div className="font-mono-code tabular-nums text-xs text-fg-2">
                        {formatBytes(im.size)}
                      </div>
                      <div className="ml-auto mt-1.5 h-[3px] w-16 overflow-hidden rounded-full bg-fg/10">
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
                        className="dv-btn-row-danger opacity-80 transition-opacity hover:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 disabled:border-transparent disabled:bg-transparent disabled:text-fg-3 disabled:opacity-40"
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
          <div className="flex shrink-0 items-center justify-between border-t border-line bg-surface-2/60 px-4 py-2 text-xs text-fg-3">
            <span>共 {filtered.length} 个镜像</span>
            <span className="font-mono-code tabular-nums">当前列表体积 {formatBytes(filteredSize)}</span>
          </div>
        </div>
      </div>
      )}
    </main>
  );
}
