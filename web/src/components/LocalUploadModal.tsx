import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronRight,
  File,
  Folder,
  HardDrive,
  Loader2,
  Pencil,
  Upload,
} from 'lucide-react';
import { isAbortError } from '../aiStream';
import { api } from '../api';
import { summarizeLocalSelection } from '../files/archiveHelpers';
import type {
  LocalFSEntry,
  LocalFSRoot,
  LocalUploadCheckResult,
  NotifyFn,
} from '../types';
import { errorMessage, formatBytes, formatDateTime } from '../utils';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import RefreshIconButton from './RefreshIconButton';
import SearchInput from './SearchInput';
import LatticeLoader from './fx/LatticeLoader';
import SpringCheck from './fx/SpringCheck';

const LAST_LOCAL_DIR_KEY = 'devdeck_last_local_upload_dir';

export interface LocalUploadStartPayload {
  serverId: string;
  remoteDir: string;
  localPaths: string[];
  label: string;
  conflictPolicy: 'overwrite' | 'skip';
  check: LocalUploadCheckResult;
}

interface Props {
  open: boolean;
  serverId: string;
  remoteDir: string;
  onClose: () => void;
  onStartUpload: (payload: LocalUploadStartPayload) => void;
  onNotify: NotifyFn;
}

function readSavedLocalDir(): string {
  try {
    return localStorage.getItem(LAST_LOCAL_DIR_KEY) ?? '';
  } catch {
    return '';
  }
}

function saveLocalDir(dir: string) {
  if (!dir) return;
  try {
    localStorage.setItem(LAST_LOCAL_DIR_KEY, dir);
  } catch {
    // 忽略本地存储异常
  }
}

export default function LocalUploadModal({
  open,
  serverId,
  remoteDir,
  onClose,
  onStartUpload,
  onNotify,
}: Props) {
  const [currentDir, setCurrentDir] = useState('');
  const [parentDir, setParentDir] = useState('');
  const [roots, setRoots] = useState<LocalFSRoot[]>([]);
  const [entries, setEntries] = useState<LocalFSEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const [query, setQuery] = useState('');
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());

  const [checking, setChecking] = useState(false);
  const [pendingConflict, setPendingConflict] = useState<{
    serverId: string;
    remoteDir: string;
    localPaths: string[];
    label: string;
    check: LocalUploadCheckResult;
  } | null>(null);

  const reqRef = useRef(0);
  const sessionEpochRef = useRef(0);
  const listCtrlRef = useRef<AbortController | null>(null);
  const checkCtrlRef = useRef<AbortController | null>(null);
  const lastClickedIdxRef = useRef<number | null>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);

  const loadLocalDir = useCallback(async (targetPath: string, allowFallback = false) => {
    listCtrlRef.current?.abort();
    const ctrl = new AbortController();
    listCtrlRef.current = ctrl;
    const reqId = ++reqRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await api.listLocalFS(targetPath, ctrl.signal);
      if (ctrl.signal.aborted || reqId !== reqRef.current) return;
      setCurrentDir(res.path);
      setParentDir(res.parent);
      setRoots(Array.isArray(res.roots) ? res.roots : []);
      setEntries(Array.isArray(res.entries) ? res.entries : []);
      setPathDraft(res.path);
      setEditingPath(false);
      setSelectedPaths(new Set());
      setPendingConflict(null);
      lastClickedIdxRef.current = null;
      saveLocalDir(res.path);
    } catch (err) {
      if (ctrl.signal.aborted || isAbortError(err) || reqId !== reqRef.current) return;
      if (allowFallback && targetPath) {
        void loadLocalDir('', false);
        return;
      }
      setError(errorMessage(err, '读取本机目录失败'));
    } finally {
      if (listCtrlRef.current === ctrl) {
        listCtrlRef.current = null;
      }
      if (reqId === reqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    sessionEpochRef.current++;
    if (!open && listCtrlRef.current) {
      listCtrlRef.current.abort();
      listCtrlRef.current = null;
      setLoading(false);
    }
    if (checkCtrlRef.current) {
      checkCtrlRef.current.abort();
      checkCtrlRef.current = null;
    }
    setPendingConflict(null);
    setChecking(false);
  }, [open, serverId, remoteDir]);

  useEffect(() => {
    return () => {
      sessionEpochRef.current++;
      listCtrlRef.current?.abort();
      listCtrlRef.current = null;
      checkCtrlRef.current?.abort();
      checkCtrlRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setEntries([]);
      setRoots([]);
      setSelectedPaths(new Set());
      setError('');
      setEditingPath(false);
      lastClickedIdxRef.current = null;
      return;
    }
    const saved = readSavedLocalDir();
    void loadLocalDir(saved, true);
  }, [open, loadLocalDir]);

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, query]);

  useEffect(() => {
    lastClickedIdxRef.current = null;
  }, [query]);

  const visibleSelectedCount = useMemo(() => {
    let n = 0;
    for (const item of visibleEntries) {
      if (selectedPaths.has(item.path)) n++;
    }
    return n;
  }, [visibleEntries, selectedPaths]);

  const allVisibleSelected =
    visibleEntries.length > 0 && visibleSelectedCount === visibleEntries.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = visibleSelectedCount > 0 && !allVisibleSelected;
    }
  }, [visibleSelectedCount, allVisibleSelected]);

  const selectionSummary = useMemo(
    () => summarizeLocalSelection(entries, selectedPaths),
    [entries, selectedPaths],
  );

  const toggleItem = (entry: LocalFSEntry, idx: number, shiftKey: boolean) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (
        shiftKey &&
        lastClickedIdxRef.current !== null &&
        lastClickedIdxRef.current < visibleEntries.length
      ) {
        const start = Math.min(lastClickedIdxRef.current, idx);
        const end = Math.max(lastClickedIdxRef.current, idx);
        const shouldSelect = !prev.has(entry.path);
        for (let i = start; i <= end; i++) {
          const item = visibleEntries[i];
          if (shouldSelect) next.add(item.path);
          else next.delete(item.path);
        }
      } else if (next.has(entry.path)) {
        next.delete(entry.path);
      } else {
        next.add(entry.path);
      }
      return next;
    });
    lastClickedIdxRef.current = idx;
  };

  const toggleSelectAll = () => {
    if (visibleEntries.length === 0) return;
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const item of visibleEntries) next.delete(item.path);
      } else {
        for (const item of visibleEntries) next.add(item.path);
      }
      return next;
    });
    lastClickedIdxRef.current = null;
  };

  const handlePathSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = pathDraft.trim();
    if (!trimmed) return;
    void loadLocalDir(trimmed, false);
  };

  const handlePrecheckAndStart = async () => {
    if (selectedPaths.size === 0 || checking) return;
    // 保持与当前列表顺序一致，便于进度条按直观顺序展示
    const orderedPaths = entries
      .filter((e) => selectedPaths.has(e.path))
      .map((e) => e.path);
    const paths = orderedPaths.length > 0 ? orderedPaths : Array.from(selectedPaths);
    const label = selectionSummary.label || `${paths.length} 项`;
    const epoch = sessionEpochRef.current;
    const targetServerId = serverId;
    const targetRemoteDir = remoteDir;
    const ctrl = new AbortController();
    checkCtrlRef.current?.abort();
    checkCtrlRef.current = ctrl;

    setChecking(true);
    setError('');
    try {
      const check = await api.checkLocalUpload(targetServerId, targetRemoteDir, paths, ctrl.signal);
      if (ctrl.signal.aborted || epoch !== sessionEpochRef.current) return;
      if (check.totalFiles === 0 && check.totalDirs === 0) {
        onNotify(false, '未检测到可上传的文件或目录');
        return;
      }
      if (check.conflicts.length > 0) {
        setPendingConflict({
          serverId: targetServerId,
          remoteDir: targetRemoteDir,
          localPaths: paths,
          label,
          check,
        });
        return;
      }
      onStartUpload({
        serverId: targetServerId,
        remoteDir: targetRemoteDir,
        localPaths: paths,
        label,
        conflictPolicy: 'overwrite',
        check,
      });
      onClose();
    } catch (err) {
      if (ctrl.signal.aborted || epoch !== sessionEpochRef.current) return;
      setError(errorMessage(err, '扫描待上传文件失败'));
    } finally {
      if (checkCtrlRef.current === ctrl) {
        checkCtrlRef.current = null;
      }
      if (epoch === sessionEpochRef.current) {
        setChecking(false);
      }
    }
  };

  const confirmConflictPolicy = (policy: 'overwrite' | 'skip') => {
    if (!pendingConflict) return;
    if (pendingConflict.serverId !== serverId || pendingConflict.remoteDir !== remoteDir) {
      setPendingConflict(null);
      return;
    }
    onStartUpload({
      serverId: pendingConflict.serverId,
      remoteDir: pendingConflict.remoteDir,
      localPaths: pendingConflict.localPaths,
      label: pendingConflict.label,
      conflictPolicy: policy,
      check: pendingConflict.check,
    });
    setPendingConflict(null);
    onClose();
  };

  return (
    <Modal
      open={open}
      title="选择本机文件与文件夹上传"
      subtitle={`目标远端目录：${remoteDir}`}
      icon={<Upload className="h-4 w-4" />}
      maxWidthClass="max-w-3xl"
      closeLabel="关闭上传选择弹窗"
      closeDisabled={checking}
      onClose={() => !checking && onClose()}
    >
      {pendingConflict ? (
        <>
          <div className="space-y-3 p-5 text-xs text-fg-2">
            <div className="flex items-start gap-2.5 rounded-md border border-warning-border bg-warning-soft px-3.5 py-2.5 text-warning-fg">
              <AlertTriangle className="mt-[3px] h-4 w-4 shrink-0 text-warning-fg" />
              <div className="space-y-1">
                <p className="font-semibold leading-5">
                  远端目录已存在 {pendingConflict.check.conflicts.length} 个同名文件或目录
                </p>
                <p className="text-xs text-warning-fg">
                  本次共扫描 {pendingConflict.check.totalFiles} 个文件（
                  {formatBytes(pendingConflict.check.totalBytes)}）
                  {pendingConflict.check.totalDirs > 0
                    ? `、${pendingConflict.check.totalDirs} 个子目录`
                    : ''}
                  。请选择同名冲突处理策略：
                </p>
              </div>
            </div>

            <div className="max-h-44 overflow-y-auto rounded-md border border-line bg-surface-2 px-3 py-2 font-mono-code text-xs text-fg">
              {pendingConflict.check.conflicts.slice(0, 12).map((name) => (
                <div key={name} className="py-0.5">
                  · {name}
                </div>
              ))}
              {pendingConflict.check.conflicts.length > 12 && (
                <div className="pt-1 text-xs text-fg-3">
                  …等共 {pendingConflict.check.conflicts.length} 项
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface-2 px-5 py-3">
            <button
              type="button"
              onClick={() => setPendingConflict(null)}
              className="dv-btn-secondary"
            >
              返回修改选择
            </button>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => confirmConflictPolicy('skip')}
                className="dv-btn-secondary"
              >
                跳过已存在文件
              </button>
              <button
                type="button"
                onClick={() => confirmConflictPolicy('overwrite')}
                className="dv-btn-primary"
              >
                覆盖同名文件并上传
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* 顶部路径与快捷盘符 */}
          <div className="space-y-2 border-b border-line bg-surface-2 px-5 py-2.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={!parentDir || loading}
                onClick={() => parentDir && void loadLocalDir(parentDir, false)}
                title="返回上级目录"
                aria-label="返回上级目录"
                className="dv-btn-secondary h-8 w-8 shrink-0 bg-surface px-0"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>

              {editingPath ? (
                <form onSubmit={handlePathSubmit} className="flex min-w-0 flex-1 items-center gap-1.5">
                  <input
                    type="text"
                    autoFocus
                    value={pathDraft}
                    onChange={(e) => setPathDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setPathDraft(currentDir);
                        setEditingPath(false);
                      }
                    }}
                    placeholder="输入本机路径，如 D:\project\dist"
                    className="font-mono-code h-8 min-w-0 flex-1 rounded-md border border-accent bg-surface px-2.5 text-xs text-fg outline-none ring-2 ring-accent/20"
                  />
                  <button type="submit" className="dv-btn-primary h-8">
                    <Check className="h-3.5 w-3.5" />
                    跳转
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPathDraft(currentDir);
                      setEditingPath(false);
                    }}
                    className="dv-btn-secondary h-8 bg-surface"
                  >
                    取消
                  </button>
                </form>
              ) : (
                <div className="flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-md border border-line bg-surface px-2.5">
                  <span
                    title={currentDir}
                    className="font-mono-code min-w-0 flex-1 truncate text-xs font-medium text-fg"
                  >
                    {currentDir || '正在读取…'}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setPathDraft(currentDir);
                      setEditingPath(true);
                    }}
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-xs text-fg-3 hover:bg-bg hover:text-accent-fg"
                  >
                    <Pencil className="h-3 w-3" />
                    粘贴路径
                  </button>
                </div>
              )}

              <RefreshIconButton
                loading={loading}
                disabled={loading}
                label="刷新本机目录"
                onClick={() => void loadLocalDir(currentDir, false)}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                {roots.map((r) => {
                  const active = currentDir.toLowerCase() === r.path.toLowerCase();
                  return (
                    <button
                      key={r.path}
                      type="button"
                      onClick={() => void loadLocalDir(r.path, false)}
                      title={r.path}
                      className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-sm border px-2 text-xs font-medium transition ${
                        active
                          ? 'border-accent-border bg-accent-soft text-accent-fg'
                          : 'border-line bg-surface text-fg-2 hover:border-accent-border hover:text-accent-fg'
                      }`}
                    >
                      {r.label.endsWith(':') && <HardDrive className="h-3 w-3 opacity-70" />}
                      <span>{r.label}</span>
                    </button>
                  );
                })}
              </div>

              <SearchInput
                compact
                value={query}
                onChange={setQuery}
                placeholder="过滤当前目录…"
                ariaLabel="过滤本机当前目录"
                className="w-44 sm:w-52"
              />
            </div>
          </div>

          {error && (
            <div className="px-5 pt-3">
              <InlineAlert message={error} />
            </div>
          )}

          {/* 文件 + 文件夹混合多选列表 */}
          <div className="h-[360px] overflow-y-auto bg-surface">
            <table className="w-full table-fixed text-left text-xs">
              <colgroup>
                <col className="w-10" />
                <col />
                <col className="w-24" />
                <col className="w-40" />
                <col className="w-20" />
              </colgroup>
              <thead className="sticky top-0 z-10 border-b border-line bg-surface-2 text-xs font-semibold text-fg-3">
                <tr className="h-9">
                  <th className="px-3 text-center">
                    <SpringCheck
                      ref={selectAllRef}
                      ariaLabel="全选当前本机目录"
                      checked={allVisibleSelected}
                      indeterminate={visibleSelectedCount > 0 && !allVisibleSelected}
                      disabled={visibleEntries.length === 0 || checking}
                      onChange={toggleSelectAll}
                    />
                  </th>
                  <th className="px-2">名称（文件与文件夹可混合多选）</th>
                  <th className="px-3 text-right">大小</th>
                  <th className="px-3">修改时间</th>
                  <th className="px-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {loading && entries.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-16 text-center text-fg-3">
                      <span className="inline-flex items-center gap-2">
                        <LatticeLoader />
                        正在读取本机目录…
                      </span>
                    </td>
                  </tr>
                ) : visibleEntries.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-16 text-center text-fg-3">
                      {query.trim() ? '当前目录下无匹配项' : '该本机目录为空'}
                    </td>
                  </tr>
                ) : (
                  visibleEntries.map((entry, idx) => {
                    const checked = selectedPaths.has(entry.path);
                    return (
                      <tr
                        key={entry.path}
                        onClick={(e) => toggleItem(entry, idx, e.shiftKey)}
                        onDoubleClick={() => {
                          if (entry.isDir) {
                            void loadLocalDir(entry.path, false);
                          }
                        }}
                        className={`cursor-pointer select-none transition ${
                          checked ? 'dv-row-selected' : 'hover:bg-surface-2'
                        }`}
                      >
                        <td
                          className="px-3 py-2 text-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <SpringCheck
                            ariaLabel={`选择 ${entry.name}`}
                            checked={checked}
                            disabled={checking}
                            onClick={(e) => toggleItem(entry, idx, e.shiftKey)}
                          />
                        </td>
                        <td className="px-2 py-2">
                          <div className="flex min-w-0 items-center gap-2">
                            {entry.isDir ? (
                              <Folder className="h-4 w-4 shrink-0 text-accent-fg" />
                            ) : (
                              <File className="h-4 w-4 shrink-0 text-fg-3" />
                            )}
                            <span
                              title={entry.name}
                              className={`truncate font-medium ${
                                entry.isDir ? 'text-fg' : 'text-fg-2'
                              }`}
                            >
                              {entry.name}
                            </span>
                          </div>
                        </td>
                        <td className="font-mono-code whitespace-nowrap px-3 py-2 text-right text-fg-3">
                          {entry.isDir ? '文件夹' : formatBytes(entry.size)}
                        </td>
                        <td className="tabular-nums whitespace-nowrap px-3 py-2 text-fg-3">
                          {formatDateTime(entry.modTime)}
                        </td>
                        <td
                          className="whitespace-nowrap px-3 py-2 text-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {entry.isDir && (
                            <button
                              type="button"
                              onClick={() => void loadLocalDir(entry.path, false)}
                              title={`进入文件夹 ${entry.name}`}
                              className="inline-flex h-6 items-center gap-0.5 rounded-sm border border-transparent px-1.5 text-xs font-medium text-accent-fg hover:border-accent-border hover:bg-accent-soft"
                            >
                              进入
                              <ChevronRight className="h-3 w-3" />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* 底部统计与确认栏 */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-surface-2 px-5 py-3 text-xs">
            <div className="min-w-0 text-fg-2">
              {selectionSummary.count > 0 ? (
                <span className="font-medium text-fg">
                  已选 <strong className="text-accent-fg">{selectionSummary.count}</strong> 项（
                  {[
                    selectionSummary.dirCount > 0 ? `${selectionSummary.dirCount} 个文件夹` : '',
                    selectionSummary.fileCount > 0
                      ? `${selectionSummary.fileCount} 个文件 · ${formatBytes(selectionSummary.fileBytes)}`
                      : '',
                  ]
                    .filter(Boolean)
                    .join('，')}
                  ）
                </span>
              ) : (
                <span className="text-fg-3">
                  单击勾选任意文件与文件夹（支持 Shift 连选），双击文件夹或点「进入」查看下级
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={checking}
                onClick={onClose}
                className="dv-btn-secondary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={selectionSummary.count === 0 || checking}
                onClick={() => void handlePrecheckAndStart()}
                className="dv-btn-primary"
              >
                {checking ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Upload className="h-3.5 w-3.5" />
                )}
                {checking
                  ? '扫描中…'
                  : selectionSummary.count > 0
                    ? `开始上传 (${selectionSummary.count})`
                    : '开始上传'}
              </button>
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}
