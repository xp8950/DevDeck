import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Download, Eraser, Loader2, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, ImageSummary, NotifyFn } from '../types';
import { errorMessage, formatBytes, formatUnixDate } from '../utils';
import DisconnectedState from './DisconnectedState';
import RefreshIconButton from './RefreshIconButton';
import SearchInput from './SearchInput';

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
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setPulling(false);
    setPruning(false);
  }, [serverId]);

  const { data: images, loading, reload } = useServerData<ImageSummary[]>(
    serverId,
    api.listImages,
    { initial: [], enabled: connected, refreshKey: refreshTick, keepPreviousData: true, onError: (msg) => onNotify(false, msg) },
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return images;
    return images.filter(
      (i) =>
        i.shortId.toLowerCase().includes(q) ||
        (i.repoTags ?? []).some((t) => t.toLowerCase().includes(q)),
    );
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
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const label = im.repoTags?.[0] || im.shortId;
    const ok = await onConfirm('删除镜像', `确定删除镜像「${label}」吗？`, {
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    try {
      await api.removeImage(targetServer, im.id, false);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已删除镜像 ${label}`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    }
  };

  const handlePrune = async () => {
    if (pruning) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('清理悬空镜像', '将清理所有 <none> 悬空镜像以释放磁盘空间，确定继续？', {
      confirmLabel: '清理',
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

  return (
    <div className="flex h-full flex-col bg-[#F7FAFE]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE5F2] bg-white px-5 py-3">
        <form onSubmit={handlePull} className="flex min-w-[260px] max-w-md flex-1 items-center gap-2">
          <input
            type="text"
            aria-label="拉取镜像名称"
            placeholder="拉取镜像，如 nginx:alpine 或 redis:7"
            value={pullRef}
            onChange={(e) => setPullRef(e.target.value)}
            className="dv-input font-mono-code flex-1 bg-[#F7FAFE] px-3 focus:bg-white"
          />
          <button type="submit" disabled={!connected || pulling || !pullRef.trim()} className="dv-btn-primary shrink-0">
            {pulling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
            拉取
          </button>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="过滤镜像…"
            inputClassName="w-44 bg-[#F7FAFE] focus:bg-white"
          />
          <button type="button" onClick={() => void handlePrune()} disabled={!connected || pruning} className="dv-btn-secondary">
            {pruning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5 text-blue-600" />}
            清理悬空
          </button>
          <RefreshIconButton loading={loading} disabled={!connected || loading} label="刷新镜像列表" onClick={() => void reload(serverId)} />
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
                <th className="px-4 py-2.5 font-semibold">镜像标签</th>
                <th className="w-[120px] whitespace-nowrap px-4 py-2.5 font-semibold">ID</th>
                <th className="w-[88px] whitespace-nowrap px-4 py-2.5 font-semibold">状态</th>
                <th className="w-[100px] whitespace-nowrap px-4 py-2.5 text-right font-semibold">大小</th>
                <th className="w-[112px] whitespace-nowrap px-4 py-2.5 font-semibold">创建时间</th>
                <th className="w-[92px] whitespace-nowrap px-4 py-2.5 text-right font-semibold">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E7EEF7]">
              {filtered.map((im) => {
                const tags = im.repoTags?.length ? im.repoTags : [im.shortId];
                return (
                  <tr key={im.id} className="hover:bg-blue-50/35">
                    <td className="max-w-[420px] px-4 py-2.5">
                      <div className="flex flex-wrap gap-1.5">
                        {tags.map((tag) => (
                          <span
                            key={tag}
                            title={tag}
                            className={`font-mono-code inline-flex h-5 max-w-[390px] items-center truncate rounded-[4px] px-1.5 text-[11px] leading-none ${
                              im.dangling
                                ? 'bg-amber-50 text-amber-700'
                                : 'bg-blue-50/70 font-medium text-slate-900'
                            }`}
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="font-mono-code whitespace-nowrap px-4 py-2.5 text-slate-500">
                      {im.shortId}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      {im.inUse ? (
                        <span className="inline-flex h-5 items-center whitespace-nowrap rounded-[4px] bg-emerald-50 px-1.5 text-[11px] font-semibold text-emerald-700">
                          使用中
                        </span>
                      ) : im.dangling ? (
                        <span className="inline-flex h-5 items-center whitespace-nowrap rounded-[4px] bg-amber-50 px-1.5 text-[11px] font-semibold text-amber-700">
                          悬空
                        </span>
                      ) : (
                        <span className="inline-flex h-5 items-center whitespace-nowrap rounded-[4px] bg-slate-100 px-1.5 text-[11px] font-medium text-slate-600">
                          未使用
                        </span>
                      )}
                    </td>
                    <td className="tabular-nums whitespace-nowrap px-4 py-2.5 text-right font-medium text-slate-700">
                      {formatBytes(im.size)}
                    </td>
                    <td className="tabular-nums whitespace-nowrap px-4 py-2.5 text-slate-500">
                      {formatUnixDate(im.created)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      <button
                        type="button"
                        disabled={im.inUse}
                        title={im.inUse ? '使用中的镜像不可直接删除' : '删除镜像'}
                        onClick={() => void handleDelete(im)}
                        className="dv-btn-row-danger"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        删除
                      </button>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-400">
                    {loading ? '加载中…' : images.length === 0 ? '暂无镜像' : '无匹配镜像'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div className="flex items-center justify-between border-t border-[#DCE5F2] bg-[#EFF5FC] px-4 py-2 text-[11px] text-slate-600">
            <span>共 {filtered.length} 个镜像</span>
            <span className="tabular-nums">当前列表体积 {formatBytes(filteredSize)}</span>
          </div>
        </div>
      </div>
      )}
    </div>
  );
}
