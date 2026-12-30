import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { FolderLock, FolderUp, Loader2 } from 'lucide-react';
import { isAbortError } from '../aiStream';
import { ApiError, api } from '../api';
import {
  normalizeBackupArchiveName,
  suggestBackupArchiveName,
} from '../files/archiveHelpers';
import {
  resolveDragLeaveOverlayState,
  type TransferCompletedSignal,
} from '../files/transferState';
import { captureDroppedEntries } from '../files/uploadQueue';
import type { StartDropUploadInput } from '../hooks/useFileTransferManager';
import { LOCAL_SERVER_ID, type ConfirmFn, type FileBookmark, type FileEntry, type NotifyFn } from '../types';
import {
  errorMessage,
  formatBytes,
  formatPermBits,
  isEditableTarget,
  parseOctalPermBits,
  type PermBits,
} from '../utils';
import DisconnectedState from './DisconnectedState';
import FileEditorModal from './FileEditorModal';
import InlineAlert from './InlineAlert';
import LocalUploadModal, { type LocalUploadStartPayload } from './LocalUploadModal';
import FilesModals from './files/FilesModals';
import FilesTable, { type SortKey } from './files/FilesTable';
import FilesToolbar from './files/FilesToolbar';

interface Props {
  serverId: string;
  serverName: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  refreshTick: number;
  initialPath?: string;
  intentTick?: number;
  hotkeysDisabled?: boolean;
  isUploading: boolean;
  completedTransfer: TransferCompletedSignal | null;
  onStartDropUpload: (input: StartDropUploadInput) => Promise<void>;
  onStartLocalUpload: (serverName: string, payload: LocalUploadStartPayload) => Promise<void>;
  onAddServer: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
  onCurrentPathChange?: (cwd: string) => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

function joinPosix(dir: string, name: string): string {
  if (!dir || dir === '/') return `/${name}`;
  return `${dir.replace(/\/+$/, '')}/${name}`;
}

function baseNamePosix(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  if (!trimmed) return '/';
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function formatNamePreview(names: string[], max = 5): string {
  const shown = names.slice(0, max).map((n) => `· ${n}`);
  if (names.length > max) {
    shown.push(`· …等共 ${names.length} 项`);
  }
  return shown.join('\n');
}

export default function FilesView({
  serverId,
  serverName,
  isLocal,
  connecting = false,
  retrying = false,
  connected,
  connError,
  refreshTick,
  initialPath,
  intentTick,
  hotkeysDisabled = false,
  isUploading,
  completedTransfer,
  onStartDropUpload,
  onStartLocalUpload,
  onAddServer,
  onRetry,
  onResetHostKey,
  onCurrentPathChange,
  onNotify,
  onConfirm,
}: Props) {
  const [currentPath, setCurrentPath] = useState<string>('');
  const [parentPath, setParentPath] = useState<string>('');
  const [homePath, setHomePath] = useState<string>('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');

  const [query, setQuery] = useState('');
  const [showHidden, setShowHidden] = useState(true);
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortAsc, setSortAsc] = useState(true);

  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState('');

  const [editorPath, setEditorPath] = useState<string | null>(null);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState('');
  const [mkdirBusy, setMkdirBusy] = useState(false);

  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [renameName, setRenameName] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);

  const [chmodTarget, setChmodTarget] = useState<FileEntry | null>(null);
  const [chmodOctal, setChmodOctal] = useState('644');
  const [chmodBusy, setChmodBusy] = useState(false);

  const [bookmarks, setBookmarks] = useState<FileBookmark[]>([]);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);

  const [localUploadOpen, setLocalUploadOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const [extractingByDir, setExtractingByDir] = useState<Record<string, string>>({});
  const [compressOpen, setCompressOpen] = useState(false);
  const [compressName, setCompressName] = useState('');
  const [compressBusy, setCompressBusy] = useState(false);

  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [deletingPaths, setDeletingPaths] = useState<Set<string>>(() => new Set());
  const [batchDeletingDirs, setBatchDeletingDirs] = useState<Set<string>>(() => new Set());
  const [deleteElapsedSec, setDeleteElapsedSec] = useState(0);

  const batchDeleting = Boolean(currentPath && batchDeletingDirs.has(currentPath));
  const extractingPath = currentPath ? (extractingByDir[currentPath] ?? null) : null;

  const markBatchDeletingDir = useCallback((targetDir: string, active: boolean) => {
    if (!targetDir) return;
    setBatchDeletingDirs((prev) => {
      const has = prev.has(targetDir);
      if (active === has) return prev;
      const next = new Set(prev);
      if (active) next.add(targetDir);
      else next.delete(targetDir);
      return next;
    });
  }, []);

  const activeServerRef = useRef(serverId);
  const currentPathRef = useRef(currentPath);
  const lastServerRef = useRef(serverId);
  const lastClickedIdxRef = useRef<number | null>(null);
  const reqIdRef = useRef(0);
  const modalOpSeqRef = useRef(0);
  const listDirCtrlRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const consumedIntentRef = useRef<number>(0);
  const consumedTransferTickRef = useRef<number>(0);

  activeServerRef.current = serverId;

  useEffect(() => {
    currentPathRef.current = currentPath;
    onCurrentPathChange?.(currentPath);
  }, [currentPath, onCurrentPathChange]);

  // 按远程主机加载已置顶目录书签。
  useEffect(() => {
    if (isLocal || !connected || !serverId) {
      setBookmarks([]);
      return;
    }
    let cancelled = false;
    void api
      .listFileBookmarks(serverId)
      .then((list) => {
        if (!cancelled) setBookmarks(list);
      })
      .catch(() => {
        if (!cancelled) setBookmarks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [serverId, isLocal, connected]);

  const currentBookmark = useMemo(
    () => (currentPath ? bookmarks.find((b) => b.path === currentPath) ?? null : null),
    [bookmarks, currentPath],
  );

  const handleTogglePinCurrent = async () => {
    if (!currentPath || bookmarkBusy || isLocal) return;
    const targetServer = serverId;
    const targetPath = currentPath;
    const existing = currentBookmark;
    setBookmarkBusy(true);
    try {
      if (existing) {
        await api.deleteFileBookmark(targetServer, existing.id);
        if (targetServer !== activeServerRef.current) return;
        setBookmarks((prev) => prev.filter((b) => b.id !== existing.id));
        onNotify(true, `已取消置顶 ${targetPath}`);
      } else {
        const added = await api.addFileBookmark(targetServer, targetPath);
        if (targetServer !== activeServerRef.current) return;
        setBookmarks((prev) => [...prev.filter((b) => b.id !== added.id && b.path !== added.path), added]);
        onNotify(true, `已置顶常用目录：${added.path}`);
      }
    } catch (e) {
      if (targetServer === activeServerRef.current) {
        onNotify(false, errorMessage(e, '更新目录书签失败'));
      }
    } finally {
      if (targetServer === activeServerRef.current) setBookmarkBusy(false);
    }
  };

  const handleRemoveBookmark = async (bm: FileBookmark) => {
    if (bookmarkBusy) return;
    const targetServer = serverId;
    setBookmarkBusy(true);
    try {
      await api.deleteFileBookmark(targetServer, bm.id);
      if (targetServer !== activeServerRef.current) return;
      setBookmarks((prev) => prev.filter((b) => b.id !== bm.id));
    } catch (e) {
      if (targetServer === activeServerRef.current) {
        onNotify(false, errorMessage(e, '移除目录书签失败'));
      }
    } finally {
      if (targetServer === activeServerRef.current) setBookmarkBusy(false);
    }
  };

  const openChmodModal = (entry: FileEntry) => {
    if (entry.isSymlink) return;
    const raw = (entry.modeOctal || '0644').slice(-3);
    setChmodTarget(entry);
    setChmodOctal(/^[0-7]{3}$/.test(raw) ? raw : '644');
  };

  const chmodBits: PermBits | null = useMemo(() => parseOctalPermBits(chmodOctal), [chmodOctal]);

  const toggleChmodBit = (role: keyof PermBits, bit: 'r' | 'w' | 'x') => {
    const base = chmodBits ?? {
      owner: { r: true, w: true, x: false },
      group: { r: true, w: false, x: false },
      other: { r: true, w: false, x: false },
    };
    const next: PermBits = {
      ...base,
      [role]: { ...base[role], [bit]: !base[role][bit] },
    };
    const prefix = /^0[0-7]{3}$/.test(chmodOctal.trim()) ? '0' : '';
    setChmodOctal(prefix + formatPermBits(next).octal);
  };

  const handleChmodSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!chmodTarget || !chmodBits || chmodBusy) return;
    const targetServer = serverId;
    const targetPath = chmodTarget.path;
    const prefix = /^0[0-7]{3}$/.test(chmodOctal.trim()) ? '0' : '';
    const normalized = prefix + formatPermBits(chmodBits).octal;
    const opSeq = ++modalOpSeqRef.current;
    setChmodBusy(true);
    try {
      const updated = await api.chmodFile(targetServer, targetPath, normalized);
      if (opSeq !== modalOpSeqRef.current || targetServer !== activeServerRef.current) return;
      setEntries((prev) => prev.map((item) => (item.path === targetPath ? updated : item)));
      onNotify(true, `已修改 ${chmodTarget.name} 权限为 ${updated.modeOctal} (${updated.mode})`);
      setChmodTarget(null);
    } catch (err) {
      if (opSeq === modalOpSeqRef.current && targetServer === activeServerRef.current) {
        onNotify(false, errorMessage(err, '修改权限失败'));
      }
    } finally {
      if (opSeq === modalOpSeqRef.current && targetServer === activeServerRef.current) {
        setChmodBusy(false);
      }
    }
  };

  useEffect(() => {
    return () => {
      listDirCtrlRef.current?.abort();
      listDirCtrlRef.current = null;
    };
  }, []);

  const loadDir = useCallback(async (srvId: string, targetPath: string) => {
    if (!srvId || srvId === LOCAL_SERVER_ID) return;
    listDirCtrlRef.current?.abort();
    const ctrl = new AbortController();
    listDirCtrlRef.current = ctrl;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setListError('');
    try {
      const res = await api.listFiles(srvId, targetPath, ctrl.signal);
      if (ctrl.signal.aborted || reqId !== reqIdRef.current || srvId !== activeServerRef.current) {
        return;
      }
      const nextEntries = Array.isArray(res.entries) ? res.entries : [];
      const changedDir = currentPathRef.current !== res.path;
      setCurrentPath(res.path);
      setParentPath(res.parent);
      setHomePath(res.home || '');
      setEntries(nextEntries);
      setPathDraft(res.path);
      setEditingPath(false);
      if (changedDir) {
        setSelectedPaths(new Set());
        lastClickedIdxRef.current = null;
      } else {
        const alive = new Set(nextEntries.map((item) => item.path));
        setSelectedPaths((prev) => {
          if (prev.size === 0) return prev;
          const next = new Set<string>();
          for (const p of prev) {
            if (alive.has(p)) next.add(p);
          }
          return next.size === prev.size ? prev : next;
        });
      }
    } catch (e) {
      if (
        ctrl.signal.aborted ||
        isAbortError(e) ||
        reqId !== reqIdRef.current ||
        srvId !== activeServerRef.current
      ) {
        return;
      }
      const msg = errorMessage(e, '加载目录失败');
      // 挂载卷若为单文件挂载（如 /app/nginx.conf），自动回退打开父目录并弹出在线预览。
      const isNotDir = e instanceof ApiError ? e.code === 'not_dir' : msg.includes('不是目录');
      if (isNotDir && targetPath.startsWith('/') && targetPath !== '/') {
        const trimmedPath = targetPath.replace(/\/+$/, '') || '/';
        const idx = trimmedPath.lastIndexOf('/');
        const parentDir = idx > 0 ? trimmedPath.slice(0, idx) : '/';
        setEditorPath(trimmedPath);
        void loadDir(srvId, parentDir);
        return;
      }
      if (!currentPathRef.current && targetPath.startsWith('/')) {
        const trimmedPath = targetPath.replace(/\/+$/, '') || '/';
        const idx = trimmedPath.lastIndexOf('/');
        const parentDir = trimmedPath === '/' ? '' : idx > 0 ? trimmedPath.slice(0, idx) : '/';
        setCurrentPath(trimmedPath);
        currentPathRef.current = trimmedPath;
        setParentPath(parentDir);
        setPathDraft(trimmedPath);
      }
      setListError(targetPath ? `${targetPath}：${msg}` : msg);
    } finally {
      if (listDirCtrlRef.current === ctrl) {
        listDirCtrlRef.current = null;
      }
      if (reqId === reqIdRef.current && srvId === activeServerRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // 切换主机或接收到挂载卷跳转参数时重置并拉取目标目录（后台全局传输保持不断流）。
  const lastTargetRef = useRef<string>('');
  useEffect(() => {
    const serverChanged = lastServerRef.current !== serverId;
    if (serverChanged) {
      listDirCtrlRef.current?.abort();
      listDirCtrlRef.current = null;
      lastServerRef.current = serverId;
      modalOpSeqRef.current++;
      setEntries([]);
      setListError('');
      setEditorPath(null);
      setLocalUploadOpen(false);
      setMkdirOpen(false);
      setMkdirBusy(false);
      setCompressOpen(false);
      setCompressBusy(false);
      setExtractingByDir({});
      setRenameTarget(null);
      setRenameBusy(false);
      setChmodTarget(null);
      setChmodBusy(false);
      setBookmarkBusy(false);
      setEditingPath(false);
      setSelectedPaths(new Set());
      setDeletingPaths(new Set());
      setBatchDeletingDirs(new Set());
      lastClickedIdxRef.current = null;
      setCurrentPath('');
      currentPathRef.current = '';
      setParentPath('');
      setHomePath('');
      setPathDraft('');
      setQuery('');
      setDragOver(false);
      dragDepthRef.current = 0;
      lastTargetRef.current = '';
    }
    if (isLocal || !connected) {
      listDirCtrlRef.current?.abort();
      listDirCtrlRef.current = null;
      modalOpSeqRef.current++;
      setLoading(false);
      setLocalUploadOpen(false);
      setCompressOpen(false);
      setCompressBusy(false);
      setExtractingByDir({});
      setEditorPath(null);
      setMkdirOpen(false);
      setMkdirBusy(false);
      setRenameTarget(null);
      setRenameBusy(false);
      setChmodTarget(null);
      setChmodBusy(false);
      setDragOver(false);
      dragDepthRef.current = 0;
      lastTargetRef.current = '';
      return;
    }
    let desired = serverChanged ? '/' : currentPathRef.current || '/';
    if (initialPath && intentTick && intentTick !== consumedIntentRef.current) {
      consumedIntentRef.current = intentTick;
      desired = initialPath;
    }
    const key = `${serverId}:${desired}:${refreshTick}:intent:${consumedIntentRef.current}`;
    if (key === lastTargetRef.current) return;
    lastTargetRef.current = key;
    void loadDir(serverId, desired);
  }, [serverId, isLocal, connected, initialPath, intentTick, refreshTick, loadDir]);

  // 后台传输完成且恰好位于当前主机与目录时自动静默刷新列表。
  useEffect(() => {
    if (!completedTransfer || completedTransfer.tick === consumedTransferTickRef.current) return;
    consumedTransferTickRef.current = completedTransfer.tick;
    if (
      connected &&
      !isLocal &&
      completedTransfer.serverId === activeServerRef.current &&
      completedTransfer.targetDir === currentPathRef.current
    ) {
      void loadDir(serverId, currentPathRef.current);
    }
  }, [completedTransfer, connected, isLocal, serverId, loadDir]);

  const navigateTo = (target: string) => {
    if (!connected || isLocal) return;
    setEditingPath(false);
    lastTargetRef.current = `${serverId}:${target}:nav:${Date.now()}`;
    void loadDir(serverId, target);
  };

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = entries.filter((e) => {
      if (!showHidden && e.name.startsWith('.')) return false;
      if (q && !e.name.toLowerCase().includes(q)) return false;
      return true;
    });
    const dirFactor = (e: FileEntry) => (e.isDir || e.isLinkDir ? 0 : 1);
    return [...list].sort((a, b) => {
      const df = dirFactor(a) - dirFactor(b);
      if (df !== 0) return df;
      let cmp = 0;
      if (sortKey === 'name') {
        cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      } else if (sortKey === 'size') {
        cmp = a.size - b.size;
      } else {
        const ta = Date.parse(a.modTime) || 0;
        const tb = Date.parse(b.modTime) || 0;
        cmp = ta - tb;
      }
      return sortAsc ? cmp : -cmp;
    });
  }, [entries, query, showHidden, sortKey, sortAsc]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortAsc((v) => !v);
    else {
      setSortKey(key);
      setSortAsc(key === 'name');
    }
  };

  const handlePathSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = pathDraft.trim();
    if (!trimmed) return;
    navigateTo(trimmed);
  };

  useEffect(() => {
    if (isUploading) setLocalUploadOpen(false);
  }, [isUploading]);

  useEffect(() => {
    lastClickedIdxRef.current = null;
  }, [query, showHidden, sortKey, sortAsc]);

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    setLocalUploadOpen(false);
    if (!connected || isLocal || !currentPath) return;
    // 必须在首个 await 之前同步提取 DataTransferItem 列表，避免 Chromium 清空句柄。
    const { entries: droppedEntries, fallbackFiles } = captureDroppedEntries(e.dataTransfer);
    if (droppedEntries.length === 0 && fallbackFiles.length === 0) return;

    await onStartDropUpload({
      serverId,
      serverName,
      remoteDir: currentPath,
      entries: droppedEntries,
      fallbackFiles,
    });
  };

  const handleMkdir = async (e: FormEvent) => {
    e.preventDefault();
    const name = mkdirName.trim();
    const srvId = serverId;
    const dir = currentPath;
    if (!name || !dir) return;
    if (name.includes('/') || name.includes('\\')) {
      onNotify(false, '文件夹名称不能包含斜杠');
      return;
    }
    const opSeq = ++modalOpSeqRef.current;
    setMkdirBusy(true);
    try {
      const target = joinPosix(dir, name);
      await api.makeDir(srvId, target);
      if (opSeq !== modalOpSeqRef.current || srvId !== activeServerRef.current) return;
      onNotify(true, `已创建文件夹 ${name}`);
      setMkdirOpen(false);
      setMkdirName('');
      if (currentPathRef.current === dir) void loadDir(srvId, dir);
    } catch (err) {
      if (opSeq === modalOpSeqRef.current && srvId === activeServerRef.current) {
        onNotify(false, errorMessage(err, '创建文件夹失败'));
      }
    } finally {
      if (opSeq === modalOpSeqRef.current && srvId === activeServerRef.current) {
        setMkdirBusy(false);
      }
    }
  };

  const handleRename = async (e: FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    const srvId = serverId;
    const dir = currentPath;
    const name = renameName.trim();
    if (!name || name === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    if (name.includes('/') || name.includes('\\')) {
      onNotify(false, '新名称不能包含斜杠');
      return;
    }
    const opSeq = ++modalOpSeqRef.current;
    setRenameBusy(true);
    try {
      const to = joinPosix(dir, name);
      await api.renameFile(srvId, renameTarget.path, to);
      if (opSeq !== modalOpSeqRef.current || srvId !== activeServerRef.current) return;
      onNotify(true, `已重命名为 ${name}`);
      setRenameTarget(null);
      if (currentPathRef.current === dir) void loadDir(srvId, dir);
    } catch (err) {
      if (opSeq === modalOpSeqRef.current && srvId === activeServerRef.current) {
        onNotify(false, errorMessage(err, '重命名失败'));
      }
    } finally {
      if (opSeq === modalOpSeqRef.current && srvId === activeServerRef.current) {
        setRenameBusy(false);
      }
    }
  };

  useEffect(() => {
    if (deletingPaths.size === 0) {
      setDeleteElapsedSec(0);
      return;
    }
    const start = Date.now();
    const timer = window.setInterval(() => {
      setDeleteElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [deletingPaths.size]);

  const deletingLabel = useMemo(() => {
    if (deletingPaths.size === 0) return '';
    const first = deletingPaths.values().next().value as string;
    const name = baseNamePosix(first);
    return deletingPaths.size === 1 ? `「${name}」` : `「${name}」等 ${deletingPaths.size} 项`;
  }, [deletingPaths]);

  const visibleSelectedCount = useMemo(() => {
    let count = 0;
    for (const item of visibleEntries) {
      if (selectedPaths.has(item.path)) count++;
    }
    return count;
  }, [visibleEntries, selectedPaths]);

  const selectedEntries = useMemo(
    () => entries.filter((item) => selectedPaths.has(item.path)),
    [entries, selectedPaths],
  );
  const selectedNames = useMemo(() => selectedEntries.map((item) => item.name), [selectedEntries]);

  const selectedBreakdown = useMemo(() => {
    let dirs = 0;
    let files = 0;
    for (const item of selectedEntries) {
      if (item.isDir) dirs++;
      else files++;
    }
    const parts: string[] = [];
    if (dirs > 0) parts.push(`${dirs} 个文件夹`);
    if (files > 0) parts.push(`${files} 个文件`);
    return parts.join(' · ');
  }, [selectedEntries]);

  const handleExtractArchive = async (entry: FileEntry, askBeforeStart = true) => {
    const srvId = serverId;
    const dir = currentPath;
    if (!dir) return;
    if (extractingByDir[dir] || batchDeletingDirs.has(dir) || deletingPaths.has(entry.path)) {
      return;
    }
    if (askBeforeStart) {
      const ok = await onConfirm(
        '解压归档包到当前目录',
        `确定将「${entry.name}」解压到当前目录 ${dir} 吗？`,
        { confirmLabel: '解压到此' },
      );
      if (!ok || srvId !== activeServerRef.current) return;
    }

    const runExtract = async (overwrite: boolean): Promise<boolean> => {
      setExtractingByDir((prev) => ({ ...prev, [dir]: entry.path }));
      try {
        const res = await api.extractRemoteArchive(srvId, {
          path: entry.path,
          targetDir: dir,
          overwrite,
        });
        if (srvId !== activeServerRef.current) return true;
        onNotify(true, `已解压 ${entry.name}（共 ${res.extracted} 项）`);
        if (currentPathRef.current === dir) {
          void loadDir(srvId, dir);
        }
        return true;
      } catch (err) {
        if (srvId !== activeServerRef.current) return true;
        const isConflict =
          err instanceof ApiError
            ? err.status === 409 || err.code === 'file_exists'
            : errorMessage(err).includes('已存在');
        if (!overwrite && isConflict) {
          return false;
        }
        onNotify(false, errorMessage(err, '解压归档失败'));
        return true;
      } finally {
        if (srvId === activeServerRef.current) {
          setExtractingByDir((prev) => {
            if (prev[dir] !== entry.path) return prev;
            const copy = { ...prev };
            delete copy[dir];
            return copy;
          });
        }
      }
    };

    const finished = await runExtract(false);
    if (finished || srvId !== activeServerRef.current) return;

    const confirmOverwrite = await onConfirm(
      '覆盖同名文件解压',
      `当前目录下已存在「${entry.name}」内的同名文件，确定覆盖解压吗？`,
      { confirmLabel: '覆盖解压', danger: true },
    );
    if (!confirmOverwrite || srvId !== activeServerRef.current) return;
    await runExtract(true);
  };

  const openCompressModal = () => {
    if (selectedNames.length === 0 || !currentPath) return;
    if (selectedNames.length > 500) {
      onNotify(false, '单次打包最多支持选择 500 项，请分批操作');
      return;
    }
    setCompressName(suggestBackupArchiveName(currentPath, selectedNames));
    setCompressOpen(true);
  };

  const handleCompressSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (compressBusy || selectedNames.length === 0 || !currentPath) return;
    const normalized = normalizeBackupArchiveName(compressName);
    if (!normalized) {
      onNotify(false, '请输入合法的备份归档包文件名（不含斜杠或 ..）');
      return;
    }
    const srvId = serverId;
    const dir = currentPath;
    const names = [...selectedNames];
    const compressedPathSet = new Set(names.map((n) => joinPosix(dir, n)));
    const opSeq = ++modalOpSeqRef.current;

    const runCompress = async (overwrite: boolean): Promise<'done' | 'conflict'> => {
      setCompressBusy(true);
      try {
        const created = await api.compressRemoteFiles(srvId, {
          dir,
          names,
          archiveName: normalized,
          overwrite,
        });
        if (opSeq !== modalOpSeqRef.current || srvId !== activeServerRef.current) return 'done';
        setCompressOpen(false);
        if (currentPathRef.current === dir) {
          setSelectedPaths((prev) => {
            if (prev.size === 0) return prev;
            const next = new Set(prev);
            for (const p of compressedPathSet) next.delete(p);
            return next;
          });
        }
        onNotify(true, `已打包备份为 ${created.name} (${formatBytes(created.size)})`);
        if (currentPathRef.current === dir) {
          void loadDir(srvId, dir);
        }
        return 'done';
      } catch (err) {
        if (opSeq !== modalOpSeqRef.current || srvId !== activeServerRef.current) return 'done';
        const isConflict =
          err instanceof ApiError
            ? err.status === 409 || err.code === 'file_exists'
            : errorMessage(err).includes('已存在');
        if (!overwrite && isConflict) {
          return 'conflict';
        }
        onNotify(false, errorMessage(err, '打包备份失败'));
        return 'done';
      } finally {
        if (opSeq === modalOpSeqRef.current && srvId === activeServerRef.current) {
          setCompressBusy(false);
        }
      }
    };

    const status = await runCompress(false);
    if (status !== 'conflict' || opSeq !== modalOpSeqRef.current || srvId !== activeServerRef.current) return;

    const confirmOverwrite = await onConfirm(
      '覆盖同名归档包',
      `当前目录已存在「${normalized}」，确定覆盖该备份文件吗？`,
      { confirmLabel: '覆盖备份', danger: true },
    );
    if (!confirmOverwrite || opSeq !== modalOpSeqRef.current || srvId !== activeServerRef.current) return;
    await runCompress(true);
  };

  const allVisibleSelected = visibleEntries.length > 0 && visibleSelectedCount === visibleEntries.length;

  const toggleSelectRow = (entry: FileEntry, idx: number, shiftKey: boolean) => {
    if (batchDeleting || deletingPaths.has(entry.path)) return;
    if (shiftKey) {
      window.getSelection()?.removeAllRanges();
    }
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastClickedIdxRef.current !== null && lastClickedIdxRef.current < visibleEntries.length) {
        const start = Math.min(lastClickedIdxRef.current, idx);
        const end = Math.max(lastClickedIdxRef.current, idx);
        const shouldSelect = !prev.has(entry.path);
        for (let i = start; i <= end; i++) {
          const item = visibleEntries[i];
          if (deletingPaths.has(item.path)) continue;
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
    if (batchDeleting || visibleEntries.length === 0) return;
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const item of visibleEntries) next.delete(item.path);
      } else {
        for (const item of visibleEntries) {
          if (!deletingPaths.has(item.path)) next.add(item.path);
        }
      }
      return next;
    });
    lastClickedIdxRef.current = null;
  };

  const markDeleting = (paths: string[], active: boolean) => {
    setDeletingPaths((prev) => {
      const next = new Set(prev);
      for (const p of paths) {
        if (active) next.add(p);
        else next.delete(p);
      }
      return next;
    });
  };

  const handleDelete = async (entry: FileEntry) => {
    if (batchDeleting || deletingPaths.has(entry.path)) return;
    const srvId = serverId;
    const dir = currentPath;
    const label = entry.isDir ? '文件夹' : entry.isSymlink ? '符号链接' : '文件';
    const ok = await onConfirm(
      `删除${label}`,
      `确定删除${label}「${entry.name}」吗？${entry.isSymlink ? '（仅移除链接本身，不影响目标目录）' : ''}`,
      { confirmLabel: '确认删除', danger: true },
    );
    if (!ok || srvId !== activeServerRef.current) return;
    markDeleting([entry.path], true);
    let needRecursiveConfirm = false;
    try {
      await api.deleteFile(srvId, entry.path, false);
      if (srvId !== activeServerRef.current) return;
      setSelectedPaths((prev) => {
        if (!prev.has(entry.path)) return prev;
        const next = new Set(prev);
        next.delete(entry.path);
        return next;
      });
      onNotify(true, `已删除 ${entry.name}`);
      if (currentPathRef.current === dir) void loadDir(srvId, dir);
    } catch (err) {
      if (srvId !== activeServerRef.current) return;
      const msg = errorMessage(err, '删除失败');
      const isNotEmpty = err instanceof ApiError ? err.code === 'dir_not_empty' : msg.includes('非空');
      if (entry.isDir && isNotEmpty) {
        needRecursiveConfirm = true;
      } else {
        onNotify(false, msg);
      }
    } finally {
      if (srvId === activeServerRef.current) markDeleting([entry.path], false);
    }
    if (!needRecursiveConfirm || srvId !== activeServerRef.current) return;

    const confirmRec = await onConfirm(
      '递归删除非空文件夹',
      `文件夹「${entry.name}」非空。确定永久删除其中全部文件与子目录吗？（不会穿透软链目标）`,
      { confirmLabel: '永久递归删除', danger: true, holdToConfirm: true },
    );
    if (!confirmRec || srvId !== activeServerRef.current) return;
    markDeleting([entry.path], true);
    try {
      await api.deleteFile(srvId, entry.path, true);
      if (srvId !== activeServerRef.current) return;
      setSelectedPaths((prev) => {
        if (!prev.has(entry.path)) return prev;
        const next = new Set(prev);
        next.delete(entry.path);
        return next;
      });
      onNotify(true, `已递归删除 ${entry.name}`);
      if (currentPathRef.current === dir) void loadDir(srvId, dir);
    } catch (recErr) {
      if (srvId === activeServerRef.current) onNotify(false, errorMessage(recErr, '递归删除失败'));
    } finally {
      if (srvId === activeServerRef.current) markDeleting([entry.path], false);
    }
  };

  const handleBatchDelete = async () => {
    if (!currentPath || batchDeletingDirs.has(currentPath) || selectedPaths.size === 0) return;
    const srvId = serverId;
    const dir = currentPath;
    const targets = entries.filter((e) => selectedPaths.has(e.path));
    const paths = targets.length > 0 ? targets.map((e) => e.path) : Array.from(selectedPaths);
    const names = targets.length > 0 ? targets.map((e) => e.name) : paths.map(baseNamePosix);

    const ok = await onConfirm(
      '批量删除',
      `确定删除选中的 ${paths.length} 项吗？\n${formatNamePreview(names)}`,
      { confirmLabel: `删除 ${paths.length} 项`, danger: true },
    );
    if (!ok || srvId !== activeServerRef.current) return;

    markBatchDeletingDir(dir, true);
    markDeleting(paths, true);
    let totalDeleted: string[] = [];
    let finalFailed: { path: string; error: string; code?: string }[] = [];
    let nonEmpty: { path: string; error: string; code?: string }[] = [];
    try {
      const res1 = await api.deleteFiles(srvId, paths, false);
      if (srvId !== activeServerRef.current) return;
      totalDeleted = Array.isArray(res1.deleted) ? res1.deleted : [];
      const failed1 = Array.isArray(res1.failed) ? res1.failed : [];
      nonEmpty = failed1.filter((f) => f.code === 'dir_not_empty');
      finalFailed = failed1.filter((f) => f.code !== 'dir_not_empty');
      if (totalDeleted.length > 0 && currentPathRef.current === dir) {
        const deletedSet = new Set(totalDeleted);
        setSelectedPaths((prev) => {
          const next = new Set(prev);
          for (const p of deletedSet) next.delete(p);
          return next;
        });
      }
    } catch (err) {
      if (srvId === activeServerRef.current) {
        onNotify(false, errorMessage(err, '批量删除失败'));
      }
      return;
    } finally {
      if (srvId === activeServerRef.current) {
        markDeleting(paths, false);
        markBatchDeletingDir(dir, false);
      }
    }

    if (nonEmpty.length > 0 && srvId === activeServerRef.current) {
      const nonEmptyPaths = nonEmpty.map((f) => f.path);
      const nonEmptyNames = nonEmptyPaths.map(baseNamePosix);
      const confirmRec = await onConfirm(
        '递归删除非空文件夹',
        `以下 ${nonEmpty.length} 个文件夹非空：\n${formatNamePreview(nonEmptyNames)}\n\n确定永久删除其中全部文件与子目录吗？（不会穿透软链目标）`,
        { confirmLabel: '永久递归删除', danger: true, holdToConfirm: true },
      );
      if (srvId !== activeServerRef.current) return;
      if (confirmRec) {
        markBatchDeletingDir(dir, true);
        markDeleting(nonEmptyPaths, true);
        try {
          const res2 = await api.deleteFiles(srvId, nonEmptyPaths, true);
          if (srvId !== activeServerRef.current) return;
          const deleted2 = Array.isArray(res2.deleted) ? res2.deleted : [];
          const failed2 = Array.isArray(res2.failed) ? res2.failed : [];
          totalDeleted = [...totalDeleted, ...deleted2];
          finalFailed = [...finalFailed, ...failed2];
          if (deleted2.length > 0 && currentPathRef.current === dir) {
            const deletedSet = new Set(deleted2);
            setSelectedPaths((prev) => {
              const next = new Set(prev);
              for (const p of deletedSet) next.delete(p);
              return next;
            });
          }
        } catch (recErr) {
          if (srvId === activeServerRef.current) {
            finalFailed = [
              ...finalFailed,
              { path: nonEmptyPaths[0], error: errorMessage(recErr, '递归删除失败') },
            ];
          }
        } finally {
          if (srvId === activeServerRef.current) {
            markDeleting(nonEmptyPaths, false);
            markBatchDeletingDir(dir, false);
          }
        }
      } else {
        if (totalDeleted.length > 0 && currentPathRef.current === dir) {
          void loadDir(srvId, dir);
        }
        onNotify(
          true,
          totalDeleted.length > 0
            ? `已删除 ${totalDeleted.length} 项，已保留 ${nonEmpty.length} 个非空文件夹`
            : `已保留 ${nonEmpty.length} 个非空文件夹`,
        );
        return;
      }
    }

    if (totalDeleted.length > 0 && srvId === activeServerRef.current && currentPathRef.current === dir) {
      void loadDir(srvId, dir);
    }
    if (finalFailed.length === 0 && totalDeleted.length > 0) {
      onNotify(true, `已批量删除 ${totalDeleted.length} 项`);
    } else if (totalDeleted.length > 0) {
      onNotify(false, `已删除 ${totalDeleted.length} 项，失败 ${finalFailed.length} 项：${finalFailed[0].error}`);
    } else if (finalFailed.length > 0) {
      onNotify(false, `删除失败：${finalFailed[0].error}`);
    }
  };

  const hasOpenFileModal =
    editorPath !== null ||
    localUploadOpen ||
    compressOpen ||
    mkdirOpen ||
    renameTarget !== null ||
    chmodTarget !== null;
  const canAcceptDrop = Boolean(currentPath) && !isUploading && !hasOpenFileModal;

  useEffect(() => {
    if (!canAcceptDrop && dragOver) {
      dragDepthRef.current = 0;
      setDragOver(false);
    }
  }, [canAcceptDrop, dragOver]);

  const kbStateRef = useRef({
    hotkeysDisabled,
    isLocal,
    connected,
    editingPath,
    hasOpenFileModal,
    parentPath,
    loading,
    batchDeleting,
    selectedEntries,
    selectedPathsSize: selectedPaths.size,
    deletingPaths,
    navigateTo,
    handleDelete,
    handleBatchDelete,
  });
  kbStateRef.current = {
    hotkeysDisabled,
    isLocal,
    connected,
    editingPath,
    hasOpenFileModal,
    parentPath,
    loading,
    batchDeleting,
    selectedEntries,
    selectedPathsSize: selectedPaths.size,
    deletingPaths,
    navigateTo,
    handleDelete,
    handleBatchDelete,
  };

  // 文件列表键盘快捷键：Backspace / Alt+↑ 返回上级目录，F2 重命名单选项，Delete 删除所选项。
  useEffect(() => {
    if (isLocal || !connected) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const st = kbStateRef.current;
      if (
        st.hotkeysDisabled ||
        st.isLocal ||
        !st.connected ||
        st.editingPath ||
        st.hasOpenFileModal
      ) {
        return;
      }
      if (isEditableTarget(e.target)) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
        )
      ) {
        return;
      }

      const goParent =
        (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) ||
        (e.key === 'ArrowUp' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey);
      if (goParent) {
        if (st.parentPath && !st.loading) {
          e.preventDefault();
          st.navigateTo(st.parentPath);
        }
        return;
      }

      if (e.key === 'F2' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (st.selectedEntries.length === 1 && !st.batchDeleting) {
          const only = st.selectedEntries[0];
          if (!st.deletingPaths.has(only.path)) {
            e.preventDefault();
            setRenameTarget(only);
            setRenameName(only.name);
          }
        }
        return;
      }

      if (e.key === 'Delete' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (st.batchDeleting || st.selectedPathsSize === 0) return;
        e.preventDefault();
        if (st.selectedPathsSize === 1 && st.selectedEntries.length === 1) {
          void st.handleDelete(st.selectedEntries[0]);
        } else {
          void st.handleBatchDelete();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isLocal, connected]);

  if (isLocal) {
    return (
      <DisconnectedState
        isLocal
        icon={<FolderLock className="h-5 w-5" />}
        tagLabel="仅限远程 SSH"
        title="文件管理仅支持远程 SSH 主机"
        description="为避免通过本地 HTTP 接口暴露本机磁盘，SFTP 文件浏览、上传下载与在线编辑仅对已连接的远程 Linux SSH 主机开放。"
        onAddServer={onAddServer}
      />
    );
  }

  if (!connected) {
    return (
      <DisconnectedState
        isLocal={false}
        connecting={connecting}
        retrying={retrying}
        connError={connError}
        onAddServer={onAddServer}
        onRetry={onRetry}
        onResetHostKey={onResetHostKey}
      />
    );
  }

  return (
    <div
      className="relative flex h-full min-h-0 flex-col bg-bg"
      onDragEnter={(e) => {
        if (!canAcceptDrop || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current++;
        setDragOver(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = canAcceptDrop ? 'copy' : 'none';
        if (canAcceptDrop && !dragOver) {
          if (dragDepthRef.current === 0) dragDepthRef.current = 1;
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!dragOver && dragDepthRef.current === 0) return;
        e.preventDefault();
        const next = e.relatedTarget as Node | null;
        const rect = e.currentTarget.getBoundingClientRect();
        const resolved = resolveDragLeaveOverlayState({
          dragDepth: dragDepthRef.current,
          dragOver,
          hasRelatedTarget: next !== null,
          containsRelated: next !== null && e.currentTarget.contains(next),
          clientX: e.clientX,
          clientY: e.clientY,
          rect,
        });
        dragDepthRef.current = resolved.nextDepth;
        if (dragOver !== resolved.nextDragOver) {
          setDragOver(resolved.nextDragOver);
        }
      }}
      onDrop={(e) => {
        if (!canAcceptDrop) {
          e.preventDefault();
          dragDepthRef.current = 0;
          setDragOver(false);
          if (isUploading && !hasOpenFileModal && currentPath) {
            onNotify(false, '当前已有上传任务正在进行，请等待完成或先取消');
          }
          return;
        }
        void handleDrop(e);
      }}
    >
      <FilesToolbar
        currentPath={currentPath}
        parentPath={parentPath}
        homePath={homePath}
        loading={loading}
        isUploading={isUploading}
        editingPath={editingPath}
        pathDraft={pathDraft}
        bookmarks={bookmarks}
        currentBookmark={currentBookmark}
        bookmarkBusy={bookmarkBusy}
        query={query}
        showHidden={showHidden}
        onNavigate={navigateTo}
        onPathDraftChange={setPathDraft}
        onStartEditPath={() => {
          setPathDraft(currentPath);
          setEditingPath(true);
        }}
        onCancelEditPath={() => {
          setPathDraft(currentPath);
          setEditingPath(false);
        }}
        onPathSubmit={handlePathSubmit}
        onTogglePinCurrent={() => void handleTogglePinCurrent()}
        onRemoveBookmark={(bm) => void handleRemoveBookmark(bm)}
        onOpenMkdir={() => {
          setMkdirName('');
          setMkdirOpen(true);
        }}
        onOpenUpload={() => setLocalUploadOpen(true)}
        onRefresh={() => void loadDir(serverId, currentPath || '/')}
        onQueryChange={setQuery}
        onToggleShowHidden={() => setShowHidden((v) => !v)}
      />

      {/* 列表主体（单层直连滚动容器确保粘性表头在长目录滚动时常驻吸顶） */}
      <main aria-label="远端文件列表" className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 py-4">
        <div className="mx-auto flex min-h-0 w-full max-w-[var(--dv-page-max)] flex-1 flex-col gap-3">
          {listError && (
            <div className="shrink-0">
              <InlineAlert message={listError} />
            </div>
          )}

          <FilesTable
            serverId={serverId}
            currentPath={currentPath}
            entriesCount={entries.length}
            visibleEntries={visibleEntries}
            loading={loading}
            query={query}
            showHidden={showHidden}
            sortKey={sortKey}
            sortAsc={sortAsc}
            selectedPaths={selectedPaths}
            selectedNames={selectedNames}
            selectedBreakdown={selectedBreakdown}
            visibleSelectedCount={visibleSelectedCount}
            allVisibleSelected={allVisibleSelected}
            deletingPaths={deletingPaths}
            batchDeleting={batchDeleting}
            extractingPath={extractingPath}
            onToggleSort={toggleSort}
            onToggleSelectAll={toggleSelectAll}
            onToggleSelectRow={toggleSelectRow}
            onClearSelection={() => setSelectedPaths(new Set())}
            onOpenCompress={openCompressModal}
            onBatchDelete={() => void handleBatchDelete()}
            onNavigate={navigateTo}
            onOpenEditor={setEditorPath}
            onExtractArchive={(entry) => void handleExtractArchive(entry, true)}
            onOpenChmod={openChmodModal}
            onOpenRename={(entry) => {
              setRenameTarget(entry);
              setRenameName(entry.name);
            }}
            onDelete={(entry) => void handleDelete(entry)}
            onNotify={onNotify}
          />
        </div>
      </main>

      {/* 删除进行中状态条（不阻塞页面浏览，支持大目录长耗时反馈） */}
      {deletingPaths.size > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="border-t border-danger-border bg-danger-soft px-5 py-2 text-xs text-danger-fg"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex min-w-0 items-center gap-2 font-medium">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-danger-fg" />
              <span className="truncate">正在删除 {deletingLabel}…</span>
            </span>
            <div className="h-1.5 w-28 shrink-0 overflow-hidden rounded-full bg-danger/20">
              <div className="dv-indeterminate-bar h-full w-2/5 rounded-full bg-danger" />
            </div>
            <span className="tabular-nums shrink-0 text-xs text-danger-fg">
              {deleteElapsedSec > 0 ? `已耗时 ${deleteElapsedSec}s · ` : ''}
              大目录会在服务端直接递归清理（最长等待 30 分钟）
            </span>
          </div>
        </div>
      )}

      <footer className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-5 text-xs text-fg-2">
        <span title={currentPath || undefined} className="font-mono-code min-w-0 truncate font-medium text-fg-2">
          {currentPath || '—'}
        </span>
        <span className="tabular-nums shrink-0 whitespace-nowrap text-fg-3">
          共 {visibleEntries.length} / {entries.length} 项
        </span>
      </footer>

      {/* 拖拽上传遮罩 */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-accent/10 p-8 backdrop-blur-[1px]">
          <div className="rounded-lg border-2 border-dashed border-accent bg-surface/95 px-10 py-8 text-center shadow-lg">
            <FolderUp className="mx-auto h-9 w-9 text-accent-fg" />
            <p className="mt-2.5 text-sm font-semibold text-fg">松开鼠标上传文件或文件夹</p>
            <p className="font-mono-code mt-1 text-xs font-medium text-accent-fg">{currentPath}</p>
            <p className="mt-1.5 text-xs text-fg-3">
              自动保留嵌套子目录结构，切换页面后台继续传输
            </p>
          </div>
        </div>
      )}

      <LocalUploadModal
        open={localUploadOpen}
        serverId={serverId}
        remoteDir={currentPath || '/'}
        onClose={() => setLocalUploadOpen(false)}
        onStartUpload={(payload) => void onStartLocalUpload(serverName, payload)}
        onNotify={onNotify}
      />

      <FileEditorModal
        open={editorPath !== null}
        serverId={serverId}
        filePath={editorPath}
        onClose={() => setEditorPath(null)}
        onSaved={() => {
          if (currentPath) void loadDir(serverId, currentPath);
        }}
        onNotify={onNotify}
        onConfirm={onConfirm}
      />

      <FilesModals
        currentPath={currentPath}
        selectedCount={selectedNames.length}
        compressOpen={compressOpen}
        compressName={compressName}
        compressBusy={compressBusy}
        onCompressNameChange={setCompressName}
        onCloseCompress={() => setCompressOpen(false)}
        onSubmitCompress={(e) => void handleCompressSubmit(e)}
        mkdirOpen={mkdirOpen}
        mkdirName={mkdirName}
        mkdirBusy={mkdirBusy}
        onMkdirNameChange={setMkdirName}
        onCloseMkdir={() => setMkdirOpen(false)}
        onSubmitMkdir={(e) => void handleMkdir(e)}
        renameTarget={renameTarget}
        renameName={renameName}
        renameBusy={renameBusy}
        onRenameNameChange={setRenameName}
        onCloseRename={() => setRenameTarget(null)}
        onSubmitRename={(e) => void handleRename(e)}
        chmodTarget={chmodTarget}
        chmodOctal={chmodOctal}
        chmodBits={chmodBits}
        chmodBusy={chmodBusy}
        onChmodOctalChange={setChmodOctal}
        onToggleChmodBit={toggleChmodBit}
        onCloseChmod={() => setChmodTarget(null)}
        onSubmitChmod={(e) => void handleChmodSubmit(e)}
      />
    </div>
  );
}
