import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode2,
  FileText,
  FileUp,
  Folder,
  FolderLock,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Home,
  Link2,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Shield,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { ApiError, api } from '../api';
import {
  captureDroppedEntries,
  collectFromEntries,
  collectInputFiles,
  runUploadBatch,
  type ConflictAction,
  type UploadBatchProgress,
  type UploadBatchSummary,
  type UploadPayload,
} from '../files/uploadQueue';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { LOCAL_SERVER_ID, type ConfirmFn, type FileBookmark, type FileEntry, type NotifyFn } from '../types';
import {
  copyWithNotify,
  errorMessage,
  formatBytes,
  formatDateTime,
  formatPermBits,
  parseOctalPermBits,
  type PermBits,
} from '../utils';
import DisconnectedState from './DisconnectedState';
import FileEditorModal from './FileEditorModal';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import RefreshIconButton from './RefreshIconButton';
import SearchInput from './SearchInput';
import LatticeLoader from './fx/LatticeLoader';
import SpringCheck from './fx/SpringCheck';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  refreshTick: number;
  initialPath?: string;
  intentTick?: number;
  onAddServer: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
  onOpenTerminal?: (cwd: string) => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

type SortKey = 'name' | 'size' | 'modTime';

interface TransferState {
  id: number;
  label: string;
  targetDir: string;
  status: 'scanning' | 'running' | 'done' | 'cancelled' | 'error';
  progress: UploadBatchProgress;
  summary?: UploadBatchSummary;
  showFailures?: boolean;
}

interface UploadConflictDialogState {
  relPath: string;
  remainingCount: number;
  targetDir: string;
}

const EMPTY_UPLOAD_PROGRESS: UploadBatchProgress = {
  totalFiles: 0,
  doneFiles: 0,
  totalDirs: 0,
  doneDirs: 0,
  uploadedFiles: 0,
  skippedFiles: 0,
  failedFiles: 0,
  totalBytes: 0,
  loadedBytes: 0,
  percent: 0,
  currentPath: '',
};

const BOOKMARKS = [
  { label: '根目录', path: '/' },
  { label: '/app', path: '/app' },
  { label: '/opt', path: '/opt' },
  { label: '/var/log', path: '/var/log' },
  { label: '/etc', path: '/etc' },
];

const ARCHIVE_EXT_RE = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|jar|war)$/i;
const TEXT_EXT_RE = /\.(ya?ml|json|xml|conf|cfg|ini|env|properties|sh|bash|zsh|py|js|ts|tsx|jsx|go|java|sql|md|txt|log|csv|dockerfile|gitignore|toml|service)$/i;

function renderEntryIcon(entry: FileEntry) {
  if (entry.isDir) return <Folder className="h-4 w-4 shrink-0 text-[#2563EB]" />;
  if (entry.isSymlink && entry.isLinkDir) return <FolderOpen className="h-4 w-4 shrink-0 text-sky-600" />;
  if (entry.isSymlink) return <Link2 className="h-4 w-4 shrink-0 text-slate-500" />;
  if (ARCHIVE_EXT_RE.test(entry.name)) return <FileArchive className="h-4 w-4 shrink-0 text-amber-600" />;
  if (TEXT_EXT_RE.test(entry.name)) return <FileCode2 className="h-4 w-4 shrink-0 text-slate-600" />;
  if (entry.name.startsWith('.')) return <FileText className="h-4 w-4 shrink-0 text-slate-500" />;
  return <File className="h-4 w-4 shrink-0 text-slate-400" />;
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
  isLocal,
  connecting = false,
  retrying = false,
  connected,
  connError,
  refreshTick,
  initialPath,
  intentTick,
  onAddServer,
  onRetry,
  onResetHostKey,
  onOpenTerminal,
  onNotify,
  onConfirm,
}: Props) {
  const [currentPath, setCurrentPath] = useState<string>('');
  const [parentPath, setParentPath] = useState<string>('');
  const [homePath, setHomePath] = useState<string>('/');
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

  const [transfer, setTransfer] = useState<TransferState | null>(null);
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false);
  const [conflictDialog, setConflictDialog] = useState<UploadConflictDialogState | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [deletingPaths, setDeletingPaths] = useState<Set<string>>(() => new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [deleteElapsedSec, setDeleteElapsedSec] = useState(0);

  const activeServerRef = useRef(serverId);
  const currentPathRef = useRef(currentPath);
  const lastServerRef = useRef(serverId);
  const lastClickedIdxRef = useRef<number | null>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const uploadBatchCtrlRef = useRef<AbortController | null>(null);
  const uploadBatchIdRef = useRef(0);
  const uploadRafRef = useRef(0);
  const pendingProgressRef = useRef<UploadBatchProgress | null>(null);
  const conflictResolveRef = useRef<((action: ConflictAction) => void) | null>(null);
  const uploadMenuRef = useRef<HTMLDivElement>(null);
  const uploadTriggerRef = useRef<HTMLButtonElement>(null);
  const uploadItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const uploadMenuFocusIdxRef = useRef(0);
  const reqIdRef = useRef(0);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const consumedIntentRef = useRef<number>(0);

  const closeUploadMenu = useCallback(() => setUploadMenuOpen(false), []);
  const closeUploadMenuAndFocusTrigger = useCallback(() => {
    setUploadMenuOpen(false);
    uploadTriggerRef.current?.focus();
  }, []);
  useClickOutside(uploadMenuRef, uploadMenuOpen, closeUploadMenu);
  useEscapeKey(uploadMenuOpen, closeUploadMenuAndFocusTrigger);

  useEffect(() => {
    if (!uploadMenuOpen) return;
    const idx = uploadMenuFocusIdxRef.current;
    uploadItemRefs.current[idx]?.focus();
  }, [uploadMenuOpen]);

  const attachFolderInput = useCallback((el: HTMLInputElement | null) => {
    folderInputRef.current = el;
    if (el) {
      el.setAttribute('webkitdirectory', '');
      el.setAttribute('directory', '');
    }
  }, []);

  useEffect(() => {
    activeServerRef.current = serverId;
  }, [serverId]);

  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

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
    setChmodBusy(true);
    try {
      const updated = await api.chmodFile(targetServer, targetPath, normalized);
      if (targetServer !== activeServerRef.current) return;
      setEntries((prev) => prev.map((item) => (item.path === targetPath ? updated : item)));
      onNotify(true, `已修改 ${chmodTarget.name} 权限为 ${updated.modeOctal} (${updated.mode})`);
      setChmodTarget(null);
    } catch (err) {
      if (targetServer === activeServerRef.current) {
        onNotify(false, errorMessage(err, '修改权限失败'));
      }
    } finally {
      if (targetServer === activeServerRef.current) setChmodBusy(false);
    }
  };

  const settleConflict = useCallback((action: ConflictAction) => {
    const resolver = conflictResolveRef.current;
    conflictResolveRef.current = null;
    setConflictDialog(null);
    if (action === 'cancel') {
      uploadBatchCtrlRef.current?.abort();
    }
    resolver?.(action);
  }, []);

  // 仅用于组件卸载与切换主机：递增 batchId 以丢弃在途异步收尾逻辑。
  const disposeActiveUploads = useCallback(() => {
    uploadBatchIdRef.current++;
    if (uploadRafRef.current) {
      cancelAnimationFrame(uploadRafRef.current);
      uploadRafRef.current = 0;
    }
    pendingProgressRef.current = null;
    if (uploadBatchCtrlRef.current) {
      uploadBatchCtrlRef.current.abort();
      uploadBatchCtrlRef.current = null;
    }
    const resolver = conflictResolveRef.current;
    conflictResolveRef.current = null;
    setConflictDialog(null);
    resolver?.('cancel');
  }, []);

  // 用户在界面上主动取消：扫描期直接复位，上传期保留 batchId 让 startUploadPayload 收敛为 cancelled 并刷新已上传文件。
  const cancelActiveUpload = useCallback(() => {
    if (transfer?.status === 'scanning') {
      uploadBatchIdRef.current++;
      if (uploadBatchCtrlRef.current) {
        uploadBatchCtrlRef.current.abort();
        uploadBatchCtrlRef.current = null;
      }
      setTransfer(null);
      onNotify(false, '已取消文件夹扫描');
      return;
    }
    if (uploadBatchCtrlRef.current) {
      uploadBatchCtrlRef.current.abort();
    }
    settleConflict('cancel');
  }, [transfer?.status, settleConflict, onNotify]);

  useEffect(() => {
    return () => {
      disposeActiveUploads();
    };
  }, [disposeActiveUploads]);

  const loadDir = useCallback(async (srvId: string, targetPath: string) => {
    if (!srvId || srvId === LOCAL_SERVER_ID) return;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setListError('');
    try {
      const res = await api.listFiles(srvId, targetPath);
      if (reqId !== reqIdRef.current || srvId !== activeServerRef.current) return;
      const nextEntries = Array.isArray(res.entries) ? res.entries : [];
      const changedDir = currentPathRef.current !== res.path;
      setCurrentPath(res.path);
      setParentPath(res.parent);
      setHomePath(res.home || '/');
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
      if (reqId !== reqIdRef.current || srvId !== activeServerRef.current) return;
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
      setListError(msg);
    } finally {
      if (reqId === reqIdRef.current && srvId === activeServerRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // 切换主机或接收到挂载卷跳转参数时重置并拉取目标目录（避免同批次读取旧主机的 currentPath）。
  const lastTargetRef = useRef<string>('');
  useEffect(() => {
    const serverChanged = lastServerRef.current !== serverId;
    if (serverChanged) {
      disposeActiveUploads();
      lastServerRef.current = serverId;
      setEntries([]);
      setListError('');
      setEditorPath(null);
      setTransfer(null);
      setUploadMenuOpen(false);
      setMkdirOpen(false);
      setRenameTarget(null);
      setChmodTarget(null);
      setChmodBusy(false);
      setBookmarkBusy(false);
      setEditingPath(false);
      setSelectedPaths(new Set());
      setDeletingPaths(new Set());
      setBatchDeleting(false);
      lastClickedIdxRef.current = null;
      setCurrentPath('');
      currentPathRef.current = '';
      lastTargetRef.current = '';
    }
    if (isLocal || !connected) {
      disposeActiveUploads();
      setTransfer(null);
      setUploadMenuOpen(false);
      setEditorPath(null);
      setMkdirOpen(false);
      setRenameTarget(null);
      setChmodTarget(null);
      setDragOver(false);
      dragDepthRef.current = 0;
      return;
    }
    let desired = serverChanged ? '/' : currentPathRef.current || '/';
    if (initialPath && intentTick && intentTick !== consumedIntentRef.current) {
      consumedIntentRef.current = intentTick;
      desired = initialPath;
    }
    const key = `${serverId}:${desired}:${refreshTick}`;
    if (key === lastTargetRef.current) return;
    lastTargetRef.current = key;
    void loadDir(serverId, desired);
  }, [serverId, isLocal, connected, initialPath, intentTick, refreshTick, loadDir, disposeActiveUploads]);

  const navigateTo = (target: string) => {
    if (!connected || isLocal) return;
    lastTargetRef.current = `${serverId}:${target}:nav:${Date.now()}`;
    void loadDir(serverId, target);
  };

  const breadcrumbs = useMemo(() => {
    if (!currentPath || currentPath === '/') return [];
    const parts = currentPath.split('/').filter(Boolean);
    return parts.map((name, idx) => ({
      name,
      path: '/' + parts.slice(0, idx + 1).join('/'),
    }));
  }, [currentPath]);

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

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) return <ArrowUpDown className="h-3 w-3 opacity-40" />;
    return sortAsc ? <ArrowUp className="h-3 w-3 text-[#2563EB]" /> : <ArrowDown className="h-3 w-3 text-[#2563EB]" />;
  };

  const handlePathSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = pathDraft.trim();
    if (!trimmed) return;
    navigateTo(trimmed);
  };

  const isUploading = transfer?.status === 'scanning' || transfer?.status === 'running';

  useEffect(() => {
    if (isUploading) setUploadMenuOpen(false);
  }, [isUploading]);

  useEffect(() => {
    lastClickedIdxRef.current = null;
  }, [query, showHidden, sortKey, sortAsc]);

  const startUploadPayload = async (payload: UploadPayload, srvId: string, dir: string, batchId: number) => {
    if (batchId !== uploadBatchIdRef.current || srvId !== activeServerRef.current) return;
    if (payload.files.length === 0 && payload.emptyDirs.length === 0) {
      if (payload.scanErrors.length > 0) {
        const failedSummary: UploadBatchSummary = {
          uploaded: 0,
          skipped: 0,
          emptyDirsCreated: 0,
          failed: payload.scanErrors,
          cancelled: false,
        };
        setTransfer({
          id: batchId,
          label: payload.label,
          targetDir: dir,
          status: 'error',
          progress: { ...EMPTY_UPLOAD_PROGRESS, failedFiles: payload.scanErrors.length, percent: 100 },
          summary: failedSummary,
          showFailures: true,
        });
        onNotify(false, `扫描失败，${payload.scanErrors.length} 项无法读取：${payload.scanErrors[0].error}`);
        return;
      }
      setTransfer(null);
      onNotify(false, '未检测到可上传的文件或文件夹');
      return;
    }

    const ctrl = new AbortController();
    uploadBatchCtrlRef.current = ctrl;

    const initialProgress: UploadBatchProgress = {
      ...EMPTY_UPLOAD_PROGRESS,
      totalFiles: payload.files.length,
      totalDirs: payload.emptyDirs.length,
      failedFiles: payload.scanErrors.length,
      totalBytes: payload.files.reduce((sum, item) => sum + Math.max(0, item.file.size), 0),
      currentPath: payload.files[0]?.relPath ?? (payload.emptyDirs[0] ? `${payload.emptyDirs[0]}/` : ''),
    };
    pendingProgressRef.current = initialProgress;
    setTransfer({
      id: batchId,
      label: payload.label,
      targetDir: dir,
      status: 'running',
      progress: initialProgress,
    });

    const flushProgress = (next: UploadBatchProgress) => {
      pendingProgressRef.current = next;
      if (uploadRafRef.current) return;
      uploadRafRef.current = requestAnimationFrame(() => {
        uploadRafRef.current = 0;
        const latest = pendingProgressRef.current;
        if (!latest || batchId !== uploadBatchIdRef.current || srvId !== activeServerRef.current) return;
        setTransfer((prev) => (prev && prev.id === batchId ? { ...prev, progress: latest } : prev));
      });
    };

    const summary = await runUploadBatch({
      files: payload.files,
      emptyDirs: payload.emptyDirs,
      initialFailures: payload.scanErrors,
      concurrency: 4,
      signal: ctrl.signal,
      ensureDir: async (relDir, batchSignal) => {
        await api.makeUploadDir(srvId, dir, relDir, batchSignal);
      },
      uploadOne: async (item, overwrite, onFileProgress, batchSignal) => {
        await api.uploadFile(
          srvId,
          dir,
          item.file,
          overwrite,
          (_pct, loaded, total) => onFileProgress(loaded, total),
          batchSignal,
          item.relPath,
        );
      },
      resolveConflict: (info) =>
        new Promise<ConflictAction>((resolve) => {
          if (ctrl.signal.aborted || batchId !== uploadBatchIdRef.current || srvId !== activeServerRef.current) {
            resolve('cancel');
            return;
          }
          conflictResolveRef.current = resolve;
          setConflictDialog({
            relPath: info.relPath,
            remainingCount: info.remainingCount,
            targetDir: dir,
          });
        }),
      onProgress: flushProgress,
    });

    if (uploadRafRef.current) {
      cancelAnimationFrame(uploadRafRef.current);
      uploadRafRef.current = 0;
    }
    if (uploadBatchCtrlRef.current === ctrl) {
      uploadBatchCtrlRef.current = null;
    }
    if (batchId !== uploadBatchIdRef.current || srvId !== activeServerRef.current) return;

    const finalProgress = pendingProgressRef.current ?? initialProgress;
    const finalStatus: TransferState['status'] = summary.cancelled
      ? 'cancelled'
      : summary.failed.length > 0 && summary.uploaded === 0 && summary.emptyDirsCreated === 0
        ? 'error'
        : 'done';

    setTransfer({
      id: batchId,
      label: payload.label,
      targetDir: dir,
      status: finalStatus,
      progress: finalProgress,
      summary,
      showFailures: false,
    });

    const totalDone = summary.uploaded + summary.emptyDirsCreated;
    if (totalDone > 0 && currentPathRef.current === dir) {
      void loadDir(srvId, dir);
    }

    if (summary.cancelled) {
      const doneParts: string[] = [];
      if (summary.uploaded > 0) doneParts.push(`${summary.uploaded} 个文件`);
      if (summary.emptyDirsCreated > 0) doneParts.push(`${summary.emptyDirsCreated} 个空目录`);
      onNotify(
        false,
        doneParts.length > 0 ? `已取消上传（已完成 ${doneParts.join('、')}）` : '已取消上传',
      );
    } else if (summary.failed.length > 0) {
      const okParts: string[] = [];
      if (summary.uploaded > 0) okParts.push(`成功 ${summary.uploaded} 个文件`);
      if (summary.emptyDirsCreated > 0) okParts.push(`创建 ${summary.emptyDirsCreated} 个空目录`);
      const prefix = okParts.length > 0 ? `${okParts.join('，')}，` : '';
      onNotify(
        false,
        `上传完成：${prefix}失败 ${summary.failed.length}${
          summary.skipped > 0 ? `，跳过 ${summary.skipped}` : ''
        }`,
      );
    } else if (summary.uploaded === 0 && summary.emptyDirsCreated === 0 && summary.skipped > 0) {
      onNotify(true, `已跳过 ${summary.skipped} 个已存在文件`);
    } else if (payload.files.length <= 1 && payload.emptyDirs.length === 0 && summary.uploaded === 1) {
      onNotify(true, `已上传 ${payload.files[0].relPath}`);
    } else {
      const parts: string[] = [];
      if (summary.uploaded > 0) parts.push(`成功 ${summary.uploaded} 个文件`);
      if (summary.emptyDirsCreated > 0) parts.push(`${summary.emptyDirsCreated} 个空目录`);
      if (summary.skipped > 0) parts.push(`跳过 ${summary.skipped} 个`);
      onNotify(true, `已完成上传 ${payload.label}（${parts.join('，')}）`);
    }
  };

  const handleUploadFiles = async (fileList: FileList | File[], fromFolderPicker = false) => {
    if (!currentPath || isUploading) {
      if (isUploading) onNotify(false, '当前已有上传任务正在进行，请等待完成或先取消');
      return;
    }
    const payload = collectInputFiles(fileList);
    if (payload.files.length === 0 && payload.scanErrors.length === 0) {
      if (fromFolderPicker) {
        onNotify(false, '所选文件夹为空（浏览器文件夹选择器仅枚举文件，如需上传空文件夹请直接拖入列表）');
      }
      return;
    }
    const batchId = ++uploadBatchIdRef.current;
    await startUploadPayload(payload, serverId, currentPath, batchId);
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    setUploadMenuOpen(false);
    if (!connected || isLocal || !currentPath) return;
    if (isUploading) {
      onNotify(false, '当前已有上传任务正在进行，请等待完成或先取消');
      return;
    }
    // 必须在首个 await 之前同步提取 DataTransferItem 列表，避免 Chromium 清空句柄。
    const { entries: droppedEntries, fallbackFiles } = captureDroppedEntries(e.dataTransfer);
    if (droppedEntries.length === 0 && fallbackFiles.length === 0) return;

    const srvId = serverId;
    const dir = currentPath;
    const batchId = ++uploadBatchIdRef.current;

    if (droppedEntries.length > 0) {
      const scanCtrl = new AbortController();
      uploadBatchCtrlRef.current = scanCtrl;
      setTransfer({
        id: batchId,
        label: '正在扫描文件夹…',
        targetDir: dir,
        status: 'scanning',
        progress: EMPTY_UPLOAD_PROGRESS,
      });
      const payload = await collectFromEntries(droppedEntries, scanCtrl.signal);
      if (uploadBatchCtrlRef.current === scanCtrl) {
        uploadBatchCtrlRef.current = null;
      }
      if (scanCtrl.signal.aborted || batchId !== uploadBatchIdRef.current || srvId !== activeServerRef.current) {
        return;
      }
      // 已由 webkitGetAsEntry 接管拖拽项时绝不回退到 dataTransfer.files，避免 Windows Chromium 把目录当作 0B 文件上传。
      await startUploadPayload(payload, srvId, dir, batchId);
      return;
    }

    await startUploadPayload(collectInputFiles(fallbackFiles), srvId, dir, batchId);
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
    setMkdirBusy(true);
    try {
      const target = joinPosix(dir, name);
      await api.makeDir(srvId, target);
      if (srvId !== activeServerRef.current) return;
      onNotify(true, `已创建文件夹 ${name}`);
      setMkdirOpen(false);
      setMkdirName('');
      if (currentPathRef.current === dir) void loadDir(srvId, dir);
    } catch (err) {
      if (srvId === activeServerRef.current) onNotify(false, errorMessage(err, '创建文件夹失败'));
    } finally {
      if (srvId === activeServerRef.current) setMkdirBusy(false);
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
    setRenameBusy(true);
    try {
      const to = joinPosix(dir, name);
      await api.renameFile(srvId, renameTarget.path, to);
      if (srvId !== activeServerRef.current) return;
      onNotify(true, `已重命名为 ${name}`);
      setRenameTarget(null);
      if (currentPathRef.current === dir) void loadDir(srvId, dir);
    } catch (err) {
      if (srvId === activeServerRef.current) onNotify(false, errorMessage(err, '重命名失败'));
    } finally {
      if (srvId === activeServerRef.current) setRenameBusy(false);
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

  const selectedBreakdown = useMemo(() => {
    let dirs = 0;
    let files = 0;
    for (const item of entries) {
      if (!selectedPaths.has(item.path)) continue;
      if (item.isDir) dirs++;
      else files++;
    }
    const parts: string[] = [];
    if (dirs > 0) parts.push(`${dirs} 个文件夹`);
    if (files > 0) parts.push(`${files} 个文件`);
    return parts.join(' · ');
  }, [entries, selectedPaths]);

  const allVisibleSelected = visibleEntries.length > 0 && visibleSelectedCount === visibleEntries.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = visibleSelectedCount > 0 && !allVisibleSelected;
    }
  }, [visibleSelectedCount, allVisibleSelected]);

  const toggleSelectRow = (entry: FileEntry, idx: number, shiftKey: boolean) => {
    if (batchDeleting || deletingPaths.has(entry.path)) return;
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
    if (batchDeleting || selectedPaths.size === 0) return;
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

    setBatchDeleting(true);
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
      if (totalDeleted.length > 0) {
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
        setBatchDeleting(false);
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
        setBatchDeleting(true);
        markDeleting(nonEmptyPaths, true);
        try {
          const res2 = await api.deleteFiles(srvId, nonEmptyPaths, true);
          if (srvId !== activeServerRef.current) return;
          const deleted2 = Array.isArray(res2.deleted) ? res2.deleted : [];
          const failed2 = Array.isArray(res2.failed) ? res2.failed : [];
          totalDeleted = [...totalDeleted, ...deleted2];
          finalFailed = [...finalFailed, ...failed2];
          if (deleted2.length > 0) {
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
            setBatchDeleting(false);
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

  const hasOpenFileModal =
    editorPath !== null ||
    mkdirOpen ||
    renameTarget !== null ||
    chmodTarget !== null ||
    conflictDialog !== null;
  const canAcceptDrop = Boolean(currentPath) && !isUploading && !hasOpenFileModal;

  return (
    <div
      className="relative flex h-full min-h-0 flex-col bg-[#F4F8FF]"
      onDragEnter={(e) => {
        if (!canAcceptDrop || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setUploadMenuOpen(false);
        dragDepthRef.current++;
        setDragOver(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = canAcceptDrop ? 'copy' : 'none';
      }}
      onDragLeave={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOver(false);
      }}
      onDrop={(e) => {
        if (!canAcceptDrop) {
          e.preventDefault();
          dragDepthRef.current = 0;
          setDragOver(false);
          return;
        }
        void handleDrop(e);
      }}
    >
      {/* 顶部控制区：行 1 专职路径导航与核心动作，行 2 放书签与过滤，统一 32px 控件高度与 12px 字号 */}
      <div className="space-y-2 border-b border-[#D4E2F4] bg-white px-5 py-2.5">
        {/* 行 1：导航按钮 + 全宽面包屑路径条 + 核心操作按钮 */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={!parentPath || loading}
              onClick={() => parentPath && navigateTo(parentPath)}
              title="返回上级目录"
              aria-label="返回上级目录"
              className="dv-btn-secondary w-8 px-0 text-slate-600"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => navigateTo(homePath || '~')}
              title={`回到用户主目录 (${homePath || '~'})`}
              aria-label="回到用户主目录"
              className="dv-btn-secondary w-8 px-0 text-slate-600"
            >
              <Home className="h-3.5 w-3.5" />
            </button>
          </div>

          {editingPath ? (
            <form onSubmit={handlePathSubmit} className="flex min-w-[220px] flex-1 items-center gap-1.5">
              <input
                type="text"
                autoFocus
                value={pathDraft}
                onChange={(e) => setPathDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setPathDraft(currentPath);
                    setEditingPath(false);
                  }
                }}
                placeholder="/app"
                className="font-mono-code h-8 flex-1 rounded-[6px] border border-[#2563EB] bg-white px-2.5 text-xs text-slate-900 outline-none ring-2 ring-[#2563EB]/20"
              />
              <button type="submit" className="dv-btn-primary">
                <Check className="h-3.5 w-3.5" />
                跳转
              </button>
              <button
                type="button"
                onClick={() => {
                  setPathDraft(currentPath);
                  setEditingPath(false);
                }}
                className="dv-btn-secondary"
              >
                取消
              </button>
            </form>
          ) : (
            <div className="flex h-8 min-w-[240px] flex-1 items-center gap-1 rounded-[6px] border border-[#DCE5F2] bg-[#F7FAFE] px-2">
              <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => navigateTo('/')}
                  title="跳转到根目录 (/)"
                  className="font-mono-code shrink-0 rounded-[4px] px-1.5 py-0.5 text-xs font-semibold text-slate-600 hover:bg-blue-50 hover:text-[#2563EB]"
                >
                  /
                </button>
                {breadcrumbs.map((seg, idx) => (
                  <div key={seg.path} className="flex shrink-0 items-center gap-1">
                    {idx > 0 && <span className="text-slate-300">/</span>}
                    <button
                      type="button"
                      onClick={() => navigateTo(seg.path)}
                      className={`font-mono-code rounded-[4px] px-1.5 py-0.5 text-xs transition hover:bg-blue-50 hover:text-[#2563EB] ${
                        idx === breadcrumbs.length - 1 ? 'font-bold text-slate-900' : 'text-slate-600'
                      }`}
                    >
                      {seg.name}
                    </button>
                  </div>
                ))}
              </div>
              <span className="mx-0.5 h-3.5 w-px shrink-0 bg-[#DCE5F2]" aria-hidden="true" />
              <button
                type="button"
                disabled={!currentPath || bookmarkBusy}
                onClick={() => void handleTogglePinCurrent()}
                title={currentBookmark ? '取消置顶当前目录' : '将当前目录置顶到常用书签'}
                aria-label={currentBookmark ? '取消置顶当前目录' : '置顶当前目录'}
                className={`inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] px-1.5 text-xs transition disabled:opacity-40 ${
                  currentBookmark
                    ? 'bg-blue-50 font-semibold text-[#2563EB] hover:bg-blue-100'
                    : 'text-slate-500 hover:bg-white hover:text-[#2563EB]'
                }`}
              >
                {currentBookmark ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                {currentBookmark ? '已置顶' : '置顶'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPathDraft(currentPath);
                  setEditingPath(true);
                }}
                title="手动输入路径"
                aria-label="手动输入路径"
                className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] px-1.5 text-xs text-slate-500 hover:bg-white hover:text-[#2563EB]"
              >
                <Pencil className="h-3 w-3" />
                输入路径
              </button>
            </div>
          )}

          <div className="flex shrink-0 items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  void handleUploadFiles(e.target.files);
                }
                e.target.value = '';
              }}
            />
            <input
              ref={attachFolderInput}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  void handleUploadFiles(e.target.files, true);
                }
                e.target.value = '';
              }}
            />
            {onOpenTerminal && (
              <button
                type="button"
                disabled={!currentPath}
                onClick={() => onOpenTerminal(currentPath)}
                title="在此目录打开宿主机 SSH 终端（Ctrl+`）"
                className="dv-btn-tint"
              >
                <Terminal className="h-3.5 w-3.5" />
                终端
              </button>
            )}
            <button
              type="button"
              disabled={!currentPath || loading}
              onClick={() => {
                setMkdirName('');
                setMkdirOpen(true);
              }}
              className="dv-btn-secondary"
            >
              <FolderPlus className="h-3.5 w-3.5 text-blue-600" />
              新建文件夹
            </button>

            <div
              ref={uploadMenuRef}
              className="relative"
              onBlur={(e) => {
                if (uploadMenuOpen && !uploadMenuRef.current?.contains(e.relatedTarget as Node | null)) {
                  setUploadMenuOpen(false);
                }
              }}
            >
              <button
                ref={uploadTriggerRef}
                type="button"
                disabled={!currentPath || isUploading}
                aria-haspopup="menu"
                aria-expanded={uploadMenuOpen}
                onClick={() => {
                  uploadMenuFocusIdxRef.current = 0;
                  setUploadMenuOpen((v) => !v);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    uploadMenuFocusIdxRef.current = e.key === 'ArrowUp' ? 1 : 0;
                    setUploadMenuOpen(true);
                  }
                }}
                className="dv-btn-primary"
              >
                {isUploading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Upload className="h-3.5 w-3.5" />
                )}
                <span>{isUploading ? '上传中…' : '上传'}</span>
                {!isUploading && <ChevronDown className="h-3.5 w-3.5 opacity-85" />}
              </button>

              {uploadMenuOpen && (
                <div
                  tabIndex={-1}
                  role="menu"
                  aria-label="选择上传方式"
                  onKeyDown={(e) => {
                    const items = uploadItemRefs.current;
                    const cur = items.findIndex((el) => el === document.activeElement);
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      items[(cur + 1) % items.length]?.focus();
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      items[(cur - 1 + items.length) % items.length]?.focus();
                    } else if (e.key === 'Home') {
                      e.preventDefault();
                      items[0]?.focus();
                    } else if (e.key === 'End') {
                      e.preventDefault();
                      items[items.length - 1]?.focus();
                    } else if (e.key === 'Tab') {
                      setUploadMenuOpen(false);
                    }
                  }}
                  className="absolute right-0 top-[calc(100%+6px)] z-30 w-52 rounded-[8px] border border-[#D4E2F4] bg-white p-1 shadow-[0_12px_28px_-12px_rgba(15,23,42,0.22)]"
                >
                  <button
                    ref={(el) => {
                      uploadItemRefs.current[0] = el;
                    }}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setUploadMenuOpen(false);
                      fileInputRef.current?.click();
                    }}
                    className="flex w-full items-start gap-2.5 rounded-[6px] px-2.5 py-2 text-left transition hover:bg-[#F4F8FF] focus-visible:bg-[#F4F8FF] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/30"
                  >
                    <FileUp className="mt-0.5 h-4 w-4 shrink-0 text-[#2563EB]" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-900">上传文件…</div>
                      <div className="text-[11px] text-slate-500">支持同时选择多个文件</div>
                    </div>
                  </button>
                  <button
                    ref={(el) => {
                      uploadItemRefs.current[1] = el;
                    }}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setUploadMenuOpen(false);
                      folderInputRef.current?.click();
                    }}
                    className="flex w-full items-start gap-2.5 rounded-[6px] px-2.5 py-2 text-left transition hover:bg-[#F4F8FF] focus-visible:bg-[#F4F8FF] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/30"
                  >
                    <FolderUp className="mt-0.5 h-4 w-4 shrink-0 text-[#2563EB]" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-900">上传文件夹…</div>
                      <div className="text-[11px] text-slate-500">自动保留嵌套子目录层级</div>
                    </div>
                  </button>
                </div>
              )}
            </div>

            <RefreshIconButton
              loading={loading}
              disabled={loading}
              label="刷新目录"
              onClick={() => void loadDir(serverId, currentPath || '/')}
            />
          </div>
        </div>

        {/* 行 2：快捷书签条 + 目录内过滤与隐藏文件开关（统一 32px 高度与 12px 字号） */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
            <Bookmark className="mr-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
            {BOOKMARKS.map((bm) => {
              const active = currentPath === bm.path;
              return (
                <button
                  key={bm.path}
                  type="button"
                  title={bm.path === '/' ? '根目录 (/)' : bm.path}
                  onClick={() => navigateTo(bm.path)}
                  className={`font-mono-code inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-[6px] border px-2.5 text-xs font-medium transition ${
                    active
                      ? 'border-blue-200 bg-blue-50 text-[#2563EB]'
                      : 'border-[#DCE5F2] bg-white text-slate-600 hover:border-blue-300 hover:text-[#2563EB]'
                  }`}
                >
                  {bm.label}
                </button>
              );
            })}
            {bookmarks.length > 0 && (
              <span className="mx-0.5 h-4 w-px shrink-0 bg-[#DCE5F2]" aria-hidden="true" />
            )}
            {bookmarks.map((bm) => {
              const active = currentPath === bm.path;
              return (
                <div
                  key={bm.id}
                  className={`inline-flex h-8 shrink-0 items-center rounded-[6px] border text-xs font-medium transition ${
                    active
                      ? 'border-blue-300 bg-blue-50 text-[#2563EB]'
                      : 'border-blue-200/80 bg-[#F7FAFE] text-slate-700 hover:border-[#2563EB]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => navigateTo(bm.path)}
                    title={bm.path}
                    className="font-mono-code inline-flex h-full items-center gap-1 pl-2.5 pr-1"
                  >
                    <Pin className="h-3 w-3 shrink-0 text-[#2563EB]" />
                    <span className="max-w-[128px] truncate">{bm.label}</span>
                  </button>
                  <button
                    type="button"
                    disabled={bookmarkBusy}
                    onClick={() => void handleRemoveBookmark(bm)}
                    title={`移除书签 ${bm.path}`}
                    aria-label={`移除书签 ${bm.label}`}
                    className="mr-1 inline-flex h-5 w-5 items-center justify-center rounded text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <SearchInput
              compact
              value={query}
              onChange={setQuery}
              placeholder="过滤当前目录…"
              ariaLabel="过滤当前目录"
              className="w-44 sm:w-52"
            />

            <button
              type="button"
              aria-pressed={showHidden}
              onClick={() => setShowHidden((v) => !v)}
              className={`dv-btn-secondary ${showHidden ? 'border-blue-200 bg-blue-50 text-[#2563EB]' : 'text-slate-600'}`}
            >
              {showHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              隐藏文件
            </button>
          </div>
        </div>
      </div>

      {/* 列表主体 */}
      <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
        <div className="mx-auto max-w-[var(--dv-page-max)] space-y-3">
          {listError && <InlineAlert message={listError} />}

          <div className="dv-card overflow-hidden bg-white">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[800px] table-fixed text-left text-xs">
                {/* 固定 6 列宽度并由外层 overflow-x-auto 承载，保证全断点与 colSpan=5 精确对齐且切换零跳动 */}
                <colgroup>
                  <col className="w-10" />
                  <col />
                  <col className="w-24" />
                  <col className="w-32" />
                  <col className="w-40" />
                  <col className="w-[212px]" />
                </colgroup>
                <thead
                  className={
                    selectedPaths.size > 0
                      ? 'border-b border-[#BFDBFE] bg-[#EFF6FF] text-xs text-slate-800'
                      : 'border-b border-[#DCE5F2] bg-[#F7FAFE] text-xs font-semibold text-slate-500'
                  }
                >
                  {selectedPaths.size > 0 ? (
                    <tr className="h-10 shadow-[inset_3px_0_0_#2563EB]">
                      <th className="px-3 py-1 text-center">
                        <SpringCheck
                          ref={selectAllRef}
                          ariaLabel="全选或取消全选当前列表"
                          checked={allVisibleSelected}
                          indeterminate={visibleSelectedCount > 0 && !allVisibleSelected}
                          disabled={visibleEntries.length === 0 || batchDeleting}
                          onChange={toggleSelectAll}
                        />
                      </th>
                      <th colSpan={5} className="px-2 py-1 pr-4 font-normal">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2" aria-live="polite">
                            <span className="tabular-nums inline-flex h-5 items-center rounded-[4px] bg-[#2563EB]/12 px-2 text-xs font-bold text-[#1D4ED8]">
                              已选 {selectedPaths.size} 项
                            </span>
                            {selectedBreakdown && (
                              <span className="text-xs text-slate-600">{selectedBreakdown}</span>
                            )}
                            {visibleSelectedCount !== selectedPaths.size && (
                              <span className="text-[11px] text-slate-500">
                                （当前筛选显示 {visibleSelectedCount} 项）
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {!allVisibleSelected && visibleEntries.length > 0 && (
                              <button
                                type="button"
                                disabled={batchDeleting}
                                onClick={toggleSelectAll}
                                className="rounded-[5px] px-2 py-1 text-xs font-medium text-[#2563EB] transition hover:bg-blue-100/70 disabled:opacity-40"
                              >
                                全选本页
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={batchDeleting}
                              onClick={() => setSelectedPaths(new Set())}
                              className="dv-btn-secondary h-7 px-2.5"
                            >
                              取消选择
                            </button>
                            <button
                              type="button"
                              disabled={batchDeleting}
                              onClick={() => void handleBatchDelete()}
                              className="dv-btn-danger h-7 px-2.5"
                            >
                              {batchDeleting ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                              {batchDeleting ? '删除中…' : '删除所选'}
                            </button>
                          </div>
                        </div>
                      </th>
                    </tr>
                  ) : (
                    <tr className="h-10">
                      <th className="px-3 py-2 text-center">
                        <SpringCheck
                          ref={selectAllRef}
                          ariaLabel="全选当前列表"
                          checked={allVisibleSelected}
                          indeterminate={visibleSelectedCount > 0 && !allVisibleSelected}
                          disabled={visibleEntries.length === 0 || batchDeleting}
                          onChange={toggleSelectAll}
                        />
                      </th>
                      <th className="px-2 py-2">
                        <button
                          type="button"
                          onClick={() => toggleSort('name')}
                          className="inline-flex items-center gap-1 hover:text-slate-900"
                        >
                          名称 {renderSortIcon('name')}
                        </button>
                      </th>
                      <th className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => toggleSort('size')}
                          className="inline-flex items-center gap-1 hover:text-slate-900"
                        >
                          大小 {renderSortIcon('size')}
                        </button>
                      </th>
                      <th className="px-3 py-2">权限</th>
                      <th className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() => toggleSort('modTime')}
                          className="inline-flex items-center gap-1 hover:text-slate-900"
                        >
                          修改时间 {renderSortIcon('modTime')}
                        </button>
                      </th>
                      <th className="px-4 py-2 text-right">操作</th>
                    </tr>
                  )}
                </thead>
                <tbody className="divide-y divide-[#E7EEF7]">
                  {loading && entries.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-16 text-center text-slate-500">
                        <span className="inline-flex items-center gap-2.5">
                          <LatticeLoader />
                          正在读取远端目录…
                        </span>
                      </td>
                    </tr>
                  ) : visibleEntries.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-14 text-center text-slate-500">
                        {query.trim() ? '当前目录下无匹配项' : '空目录 · 可拖入文件或整个文件夹直接上传'}
                      </td>
                    </tr>
                  ) : (
                    visibleEntries.map((entry, idx) => {
                      const canEnter = entry.isDir || (entry.isSymlink && entry.isLinkDir);
                      const checked = selectedPaths.has(entry.path);
                      const isDeleting = deletingPaths.has(entry.path);
                      return (
                        <tr
                          key={entry.path}
                          className={`group transition ${
                            checked ? 'bg-blue-50/70' : 'hover:bg-blue-50/40'
                          } ${isDeleting ? 'opacity-60' : ''}`}
                        >
                          <td className="px-3 py-2 text-center">
                            <SpringCheck
                              ariaLabel={`选择 ${entry.name}`}
                              checked={checked}
                              disabled={batchDeleting || isDeleting}
                              onClick={(e) => toggleSelectRow(entry, idx, e.shiftKey)}
                            />
                          </td>
                          <td className="px-2 py-2">
                            <button
                              type="button"
                              onClick={() => (canEnter ? navigateTo(entry.path) : setEditorPath(entry.path))}
                              title={entry.name}
                              className="flex w-full min-w-0 items-center gap-2 text-left"
                            >
                              {renderEntryIcon(entry)}
                              <span
                                className={`truncate font-medium ${
                                  canEnter ? 'text-slate-900 group-hover:text-[#2563EB]' : 'text-slate-700 group-hover:text-[#2563EB]'
                                }`}
                              >
                                {entry.name}
                              </span>
                              {entry.isSymlink && entry.linkTarget && (
                                <span className="font-mono-code hidden min-w-0 truncate text-xs text-slate-500 xl:inline">
                                  → {entry.linkTarget}
                                </span>
                              )}
                            </button>
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3 py-2 text-right text-xs text-slate-600">
                            {entry.isDir || entry.isLinkDir ? '—' : formatBytes(entry.size)}
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3 py-2 text-xs text-slate-500">
                            {entry.isSymlink ? (
                              <span title={`符号链接（八进制 ${entry.modeOctal}），不支持直接修改权限`}>
                                {entry.mode}
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => openChmodModal(entry)}
                                title={`点击修改权限（当前八进制 ${entry.modeOctal}）`}
                                className="rounded-[4px] px-1.5 py-0.5 text-slate-600 transition hover:bg-blue-50 hover:text-[#2563EB]"
                              >
                                {entry.mode}
                              </button>
                            )}
                          </td>
                          <td className="tabular-nums whitespace-nowrap px-3 py-2 text-xs text-slate-500">
                            {formatDateTime(entry.modTime)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2 text-right">
                            <div className="inline-flex items-center gap-1">
                              {!canEnter && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => setEditorPath(entry.path)}
                                    title="在线查看或编辑"
                                    className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-transparent px-2 text-xs font-medium text-[#2563EB] hover:border-blue-200 hover:bg-blue-50"
                                  >
                                    查看
                                  </button>
                                  <a
                                    href={api.fileDownloadUrl(serverId, entry.path)}
                                    download={entry.name}
                                    title="流式下载到本地"
                                    aria-label={`下载 ${entry.name}`}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 hover:bg-slate-100 hover:text-[#2563EB]"
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                  </a>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() => void copyWithNotify(entry.path, `已复制路径：${entry.path}`, onNotify)}
                                title="复制完整路径"
                                aria-label={`复制路径 ${entry.name}`}
                                className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={batchDeleting || isDeleting}
                                onClick={() => {
                                  setRenameTarget(entry);
                                  setRenameName(entry.name);
                                }}
                                title="重命名"
                                aria-label={`重命名 ${entry.name}`}
                                className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={batchDeleting || isDeleting}
                                onClick={() => void handleDelete(entry)}
                                title={isDeleting ? '正在删除…' : '删除'}
                                aria-label={`删除 ${entry.name}`}
                                className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-slate-500 hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                {isDeleting ? <Loader2 className="h-3.5 w-3.5 animate-spin text-rose-500" /> : <Trash2 className="h-3.5 w-3.5" />}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      {/* 删除进行中状态条（不阻塞页面浏览，支持大目录长耗时反馈） */}
      {deletingPaths.size > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="border-t border-rose-200 bg-rose-50/90 px-5 py-2 text-xs text-rose-800"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex min-w-0 items-center gap-2 font-medium">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-rose-600" />
              <span className="truncate">正在删除 {deletingLabel}…</span>
            </span>
            <div className="h-1.5 w-28 shrink-0 overflow-hidden rounded-full bg-rose-200/80">
              <div className="dv-indeterminate-bar h-full w-2/5 rounded-full bg-rose-500" />
            </div>
            <span className="tabular-nums shrink-0 text-[11px] text-rose-700">
              {deleteElapsedSec > 0 ? `已耗时 ${deleteElapsedSec}s · ` : ''}
              大目录会在服务端直接递归清理（最长等待 30 分钟）
            </span>
          </div>
        </div>
      )}

      {/* 底部统一上传传输进度条 */}
      {transfer && (
        <div
          role="status"
          aria-live="polite"
          className={`border-t px-5 py-2 text-xs ${
            transfer.status === 'error'
              ? 'border-rose-200 bg-rose-50/90 text-rose-800'
              : transfer.status === 'done' && (transfer.summary?.failed.length ?? 0) === 0
                ? 'border-emerald-200 bg-emerald-50/80 text-emerald-900'
                : 'border-[#BFDBFE] bg-[#F4F8FF] text-slate-800'
          }`}
        >
          <div className="flex flex-wrap items-center gap-3">
            {transfer.status === 'scanning' ? (
              <>
                <span className="inline-flex items-center gap-2 font-medium text-[#1D4ED8]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在扫描拖拽文件夹内容…
                </span>
                <button
                  type="button"
                  onClick={cancelActiveUpload}
                  className="ml-auto shrink-0 rounded-[5px] border border-[#D4E2F4] bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600"
                >
                  取消扫描
                </button>
              </>
            ) : transfer.status === 'running' ? (
              <>
                <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-[#1D4ED8]">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span className="truncate">上传 {transfer.label}</span>
                </span>
                <div className="h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-blue-200/80">
                  <div
                    className="h-full rounded-full bg-[#2563EB] transition-all duration-150"
                    style={{ width: `${Math.max(2, transfer.progress.percent)}%` }}
                  />
                </div>
                <span className="tabular-nums shrink-0 font-mono-code text-[11px] font-semibold text-[#1D4ED8]">
                  {transfer.progress.percent}%
                </span>
                <span className="tabular-nums shrink-0 text-[11px] text-slate-600">
                  {transfer.progress.totalFiles === 0 && transfer.progress.totalDirs > 0
                    ? `${transfer.progress.doneDirs} / ${transfer.progress.totalDirs} 个空目录`
                    : `${transfer.progress.doneFiles} / ${transfer.progress.totalFiles} 项${
                        transfer.progress.totalBytes > 0
                          ? ` · ${formatBytes(transfer.progress.loadedBytes)} / ${formatBytes(transfer.progress.totalBytes)}`
                          : ''
                      }`}
                </span>
                {transfer.progress.currentPath && (
                  <span
                    title={transfer.progress.currentPath}
                    className="font-mono-code hidden min-w-0 flex-1 truncate text-[11px] text-slate-500 md:inline"
                  >
                    {transfer.progress.currentPath}
                  </span>
                )}
                <button
                  type="button"
                  onClick={cancelActiveUpload}
                  className="ml-auto shrink-0 rounded-[5px] border border-[#D4E2F4] bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600"
                >
                  取消上传
                </button>
              </>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5 font-semibold">
                  {transfer.status === 'error' || (transfer.summary?.failed.length ?? 0) > 0 ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-600" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                  )}
                  <span>
                    {transfer.label}
                    {transfer.status === 'cancelled'
                      ? ` · 已取消${
                          (transfer.summary?.uploaded ?? 0) > 0 || (transfer.summary?.emptyDirsCreated ?? 0) > 0
                            ? `（已完成 ${[
                                (transfer.summary?.uploaded ?? 0) > 0 ? `${transfer.summary?.uploaded} 个文件` : '',
                                (transfer.summary?.emptyDirsCreated ?? 0) > 0
                                  ? `${transfer.summary?.emptyDirsCreated} 个空目录`
                                  : '',
                              ]
                                .filter(Boolean)
                                .join('、')}）`
                            : ''
                        }`
                      : ` · 成功 ${transfer.summary?.uploaded ?? 0} 个文件${
                          (transfer.summary?.emptyDirsCreated ?? 0) > 0
                            ? `，${transfer.summary?.emptyDirsCreated} 个空目录`
                            : ''
                        }${
                          (transfer.summary?.skipped ?? 0) > 0
                            ? `，跳过 ${transfer.summary?.skipped}`
                            : ''
                        }${
                          (transfer.summary?.failed.length ?? 0) > 0
                            ? `，失败 ${transfer.summary?.failed.length}`
                            : ''
                        }`}
                  </span>
                </span>
                {(transfer.summary?.failed.length ?? 0) > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setTransfer((prev) =>
                        prev ? { ...prev, showFailures: !prev.showFailures } : prev,
                      )
                    }
                    className="rounded-[4px] border border-rose-200 bg-white px-2 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-50"
                  >
                    {transfer.showFailures ? '收起失败明细' : '查看失败明细'}
                  </button>
                )}
                <button
                  type="button"
                  aria-label="关闭上传结果提示"
                  onClick={() => setTransfer(null)}
                  className="ml-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-500 transition hover:bg-black/5 hover:text-slate-800"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>

          {transfer.showFailures && transfer.summary && transfer.summary.failed.length > 0 && (
            <div className="mt-2 max-h-28 space-y-1 overflow-y-auto rounded-[6px] border border-rose-200 bg-white p-2 text-[11px] text-rose-700">
              {transfer.summary.failed.map((f, idx) => (
                <div key={`${f.relPath}-${idx}`} className="flex items-center justify-between gap-2">
                  <span title={f.relPath} className="font-mono-code min-w-0 flex-1 truncate font-medium">
                    {f.relPath}
                  </span>
                  <span title={f.error} className="min-w-0 max-w-[55%] truncate text-right text-rose-600">
                    {f.error}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <footer className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-[#D4E2F4] bg-[#F7FAFE] px-5 text-xs text-slate-600">
        <span title={currentPath || undefined} className="font-mono-code min-w-0 truncate font-medium text-slate-700">
          {currentPath || '—'}
        </span>
        <span className="tabular-nums shrink-0 whitespace-nowrap text-slate-500">
          共 {visibleEntries.length} / {entries.length} 项 · 支持多选删除与文件/文件夹拖拽上传
        </span>
      </footer>

      {/* 拖拽上传遮罩 */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-blue-600/10 p-8 backdrop-blur-[1px]">
          <div className="rounded-[10px] border-2 border-dashed border-[#2563EB] bg-white/95 px-10 py-8 text-center shadow-lg">
            <FolderUp className="mx-auto h-9 w-9 text-[#2563EB]" />
            <p className="mt-2.5 text-sm font-bold text-slate-900">松开鼠标上传文件或文件夹</p>
            <p className="font-mono-code mt-1 text-xs font-medium text-[#2563EB]">{currentPath}</p>
            <p className="mt-1.5 text-[11px] text-slate-500">
              自动保留嵌套子目录结构，同名冲突可一键全部覆盖或跳过
            </p>
          </div>
        </div>
      )}

      <Modal
        open={conflictDialog !== null}
        title="目标文件已存在"
        subtitle={conflictDialog ? `目标目录：${conflictDialog.targetDir}` : undefined}
        icon={<AlertTriangle className="h-4 w-4" />}
        iconBgClass="bg-amber-500 text-white"
        maxWidthClass="max-w-lg"
        closeLabel="取消剩余上传"
        onClose={() => settleConflict('cancel')}
      >
        <div className="space-y-3 p-5 text-xs text-slate-700">
          <p>远端已存在同名文件，请选择本次处理方式：</p>
          <div className="font-mono-code rounded-[6px] border border-[#DCE5F2] bg-[#F7FAFE] px-3 py-2 text-xs font-semibold text-slate-900 break-all">
            {conflictDialog?.relPath}
          </div>
          {conflictDialog && conflictDialog.remainingCount > 0 && (
            <p className="text-[11px] text-slate-500">
              队列中还有 {conflictDialog.remainingCount} 个待处理文件，选择「全部覆盖」或「全部跳过」后将不再重复询问。
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
          <button
            type="button"
            onClick={() => settleConflict('cancel')}
            className="rounded-[6px] px-2.5 py-1.5 text-xs font-medium text-slate-500 transition hover:bg-slate-200/60 hover:text-slate-800"
          >
            取消剩余上传
          </button>
          <div className="flex flex-wrap items-center gap-1.5">
            {conflictDialog && conflictDialog.remainingCount > 0 && (
              <button
                type="button"
                onClick={() => settleConflict('skip_all')}
                className="dv-btn-secondary"
              >
                全部跳过
              </button>
            )}
            <button
              type="button"
              onClick={() => settleConflict('skip_one')}
              className="dv-btn-secondary"
            >
              {conflictDialog && conflictDialog.remainingCount > 0 ? '跳过此项' : '跳过'}
            </button>
            <button
              type="button"
              onClick={() => settleConflict('overwrite_one')}
              className="dv-btn-tint"
            >
              {conflictDialog && conflictDialog.remainingCount > 0 ? '覆盖此项' : '覆盖上传'}
            </button>
            {conflictDialog && conflictDialog.remainingCount > 0 && (
              <button
                type="button"
                onClick={() => settleConflict('overwrite_all')}
                className="dv-btn-danger"
              >
                全部覆盖
              </button>
            )}
          </div>
        </div>
      </Modal>

      <FileEditorModal
        open={editorPath !== null}
        serverId={serverId}
        filePath={editorPath}
        onClose={() => setEditorPath(null)}
        onSaved={() => void loadDir(serverId, currentPath)}
        onNotify={onNotify}
        onConfirm={onConfirm}
      />

      <Modal
        open={mkdirOpen}
        title="新建文件夹"
        subtitle={`创建位置：${currentPath}`}
        icon={<FolderPlus className="h-4 w-4" />}
        maxWidthClass="max-w-md"
        closeLabel="关闭新建文件夹弹窗"
        closeDisabled={mkdirBusy}
        onClose={() => !mkdirBusy && setMkdirOpen(false)}
      >
        <form onSubmit={(e) => void handleMkdir(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 p-5">
            <label htmlFor="dv-mkdir-input" className="block text-xs font-semibold text-slate-700">
              文件夹名称
            </label>
            <input
              id="dv-mkdir-input"
              type="text"
              autoFocus
              value={mkdirName}
              onChange={(e) => setMkdirName(e.target.value)}
              placeholder="例如：backups"
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
            <button type="button" disabled={mkdirBusy} onClick={() => setMkdirOpen(false)} className="dv-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={!mkdirName.trim() || mkdirBusy} className="dv-btn-primary">
              {mkdirBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              创建
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={renameTarget !== null}
        title="重命名"
        subtitle={renameTarget?.path}
        icon={<Pencil className="h-4 w-4" />}
        maxWidthClass="max-w-md"
        closeLabel="关闭重命名弹窗"
        closeDisabled={renameBusy}
        onClose={() => !renameBusy && setRenameTarget(null)}
      >
        <form onSubmit={(e) => void handleRename(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 p-5">
            <label htmlFor="dv-rename-input" className="block text-xs font-semibold text-slate-700">
              新名称
            </label>
            <input
              id="dv-rename-input"
              type="text"
              autoFocus
              value={renameName}
              onChange={(e) => setRenameName(e.target.value)}
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
            <button type="button" disabled={renameBusy} onClick={() => setRenameTarget(null)} className="dv-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={!renameName.trim() || renameBusy} className="dv-btn-primary">
              {renameBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              保存名称
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={chmodTarget !== null}
        title="修改文件权限 (chmod)"
        subtitle={chmodTarget?.path}
        icon={<Shield className="h-4 w-4" />}
        maxWidthClass="max-w-md"
        closeLabel="关闭修改权限弹窗"
        closeDisabled={chmodBusy}
        onClose={() => !chmodBusy && setChmodTarget(null)}
      >
        <form onSubmit={(e) => void handleChmodSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-4 p-5 text-xs">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <label htmlFor="dv-chmod-octal" className="font-semibold text-slate-700">
                  八进制权限
                </label>
                <input
                  id="dv-chmod-octal"
                  type="text"
                  maxLength={4}
                  autoFocus
                  value={chmodOctal}
                  onChange={(e) => setChmodOctal(e.target.value.replace(/[^0-7]/g, '').slice(0, 4))}
                  className="dv-input font-mono-code h-8 w-20 text-center text-sm font-bold tracking-wider"
                />
              </div>
              <span
                className={`font-mono-code rounded-[5px] border px-2.5 py-1 text-xs font-semibold ${
                  chmodBits
                    ? 'border-blue-200 bg-blue-50 text-[#2563EB]'
                    : 'border-rose-200 bg-rose-50 text-rose-600'
                }`}
              >
                {chmodBits ? formatPermBits(chmodBits).rwx : '无效权限'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-slate-500">常用预设：</span>
              {[
                { mode: '644', desc: '普通文件' },
                { mode: '755', desc: '脚本 / 目录' },
                { mode: '600', desc: '私有密钥' },
                { mode: '700', desc: '私有目录' },
              ].map((p) => (
                <button
                  key={p.mode}
                  type="button"
                  onClick={() => setChmodOctal(p.mode)}
                  className={`font-mono-code h-6 rounded-[4px] border px-2 text-[11px] transition ${
                    chmodBits && formatPermBits(chmodBits).octal === p.mode
                      ? 'border-[#2563EB] bg-blue-50 font-semibold text-[#2563EB]'
                      : 'border-[#DCE5F2] bg-white text-slate-600 hover:border-blue-300'
                  }`}
                >
                  {p.mode} · {p.desc}
                </button>
              ))}
            </div>

            <div className="overflow-hidden rounded-[8px] border border-[#DCE5F2]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#DCE5F2] bg-[#F7FAFE] text-[11px] text-slate-500">
                  <tr>
                    <th className="px-3 py-2 font-semibold">角色</th>
                    <th className="px-3 py-2 text-center font-semibold">读取 (r · 4)</th>
                    <th className="px-3 py-2 text-center font-semibold">写入 (w · 2)</th>
                    <th className="px-3 py-2 text-center font-semibold">执行 (x · 1)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E7EEF7] bg-white">
                  {([
                    ['owner', '属主 (Owner)'],
                    ['group', '用户组 (Group)'],
                    ['other', '其他 (Other)'],
                  ] as const).map(([role, label]) => (
                    <tr key={role}>
                      <td className="px-3 py-2 font-medium text-slate-700">{label}</td>
                      {(['r', 'w', 'x'] as const).map((bit) => (
                        <td key={bit} className="px-3 py-2 text-center">
                          <input
                            type="checkbox"
                            aria-label={`${label} ${bit}`}
                            checked={chmodBits ? chmodBits[role][bit] : false}
                            onChange={() => toggleChmodBit(role, bit)}
                            className="h-3.5 w-3.5 cursor-pointer accent-[#2563EB]"
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
            <button type="button" disabled={chmodBusy} onClick={() => setChmodTarget(null)} className="dv-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={!chmodBits || chmodBusy} className="dv-btn-primary">
              {chmodBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              应用权限
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
