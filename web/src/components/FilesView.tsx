import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Bookmark,
  Check,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode2,
  FileText,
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
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { isAbortError } from '../aiStream';
import { ApiError, api } from '../api';
import {
  isExtractableArchiveName,
  normalizeBackupArchiveName,
  suggestBackupArchiveName,
} from '../files/archiveHelpers';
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
import { LOCAL_SERVER_ID, type ConfirmFn, type FileBookmark, type FileEntry, type NotifyFn } from '../types';
import {
  errorMessage,
  formatBytes,
  formatDateTime,
  formatPermBits,
  isEditableTarget,
  parseOctalPermBits,
  type PermBits,
} from '../utils';
import Badge from './Badge';
import CopyIconButton from './CopyIconButton';
import DisconnectedState from './DisconnectedState';
import FileEditorModal from './FileEditorModal';
import InlineAlert from './InlineAlert';
import LocalUploadModal, { type LocalUploadStartPayload } from './LocalUploadModal';
import Modal from './Modal';
import RefreshIconButton from './RefreshIconButton';
import SearchInput from './SearchInput';
import FolderIcon from './fx/FolderIcon';
import LatticeLoader from './fx/LatticeLoader';
import SpringCheck from './fx/SpringCheck';
import TopProgressBar from './fx/TopProgressBar';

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
  onCurrentPathChange?: (cwd: string) => void;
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
  if (entry.isDir) return <Folder className="h-4 w-4 shrink-0 text-accent-fg" />;
  if (entry.isSymlink && entry.isLinkDir) return <FolderOpen className="h-4 w-4 shrink-0 text-info-fg" />;
  if (entry.isSymlink) return <Link2 className="h-4 w-4 shrink-0 text-fg-3" />;
  if (ARCHIVE_EXT_RE.test(entry.name)) return <FileArchive className="h-4 w-4 shrink-0 text-warning-fg" />;
  if (TEXT_EXT_RE.test(entry.name)) return <FileCode2 className="h-4 w-4 shrink-0 text-fg-2" />;
  if (entry.name.startsWith('.')) return <FileText className="h-4 w-4 shrink-0 text-fg-3" />;
  return <File className="h-4 w-4 shrink-0 text-fg-3" />;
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
  onCurrentPathChange,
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
  const [localUploadOpen, setLocalUploadOpen] = useState(false);
  const [conflictDialog, setConflictDialog] = useState<UploadConflictDialogState | null>(null);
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
  const selectAllRef = useRef<HTMLInputElement>(null);
  const uploadBatchCtrlRef = useRef<AbortController | null>(null);
  const uploadBatchIdRef = useRef(0);
  const uploadRafRef = useRef(0);
  const pendingProgressRef = useRef<UploadBatchProgress | null>(null);
  const conflictResolveRef = useRef<((action: ConflictAction) => void) | null>(null);
  const reqIdRef = useRef(0);
  const listDirCtrlRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const consumedIntentRef = useRef<number>(0);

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
      listDirCtrlRef.current?.abort();
      listDirCtrlRef.current = null;
      disposeActiveUploads();
    };
  }, [disposeActiveUploads]);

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

  // 切换主机或接收到挂载卷跳转参数时重置并拉取目标目录（避免同批次读取旧主机的 currentPath）。
  const lastTargetRef = useRef<string>('');
  useEffect(() => {
    const serverChanged = lastServerRef.current !== serverId;
    if (serverChanged) {
      listDirCtrlRef.current?.abort();
      listDirCtrlRef.current = null;
      disposeActiveUploads();
      lastServerRef.current = serverId;
      setEntries([]);
      setListError('');
      setEditorPath(null);
      setTransfer(null);
      setLocalUploadOpen(false);
      setMkdirOpen(false);
      setCompressOpen(false);
      setCompressBusy(false);
      setExtractingByDir({});
      setRenameTarget(null);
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
      lastTargetRef.current = '';
    }
    if (isLocal || !connected) {
      listDirCtrlRef.current?.abort();
      listDirCtrlRef.current = null;
      disposeActiveUploads();
      setLoading(false);
      setTransfer(null);
      setLocalUploadOpen(false);
      setCompressOpen(false);
      setExtractingByDir({});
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
    return sortAsc ? <ArrowUp className="h-3 w-3 text-accent-fg" /> : <ArrowDown className="h-3 w-3 text-accent-fg" />;
  };

  const handlePathSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = pathDraft.trim();
    if (!trimmed) return;
    navigateTo(trimmed);
  };

  const isUploading = transfer?.status === 'scanning' || transfer?.status === 'running';

  useEffect(() => {
    if (isUploading) setLocalUploadOpen(false);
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
      concurrency: 3,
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
    if ((summary.cancelled || totalDone > 0) && currentPathRef.current === dir) {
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

  const startLocalUpload = async (payload: LocalUploadStartPayload) => {
    if (
      payload.serverId !== activeServerRef.current ||
      payload.remoteDir !== currentPathRef.current
    ) {
      return;
    }
    if (!currentPath || isUploading) {
      if (isUploading) onNotify(false, '当前已有上传任务正在进行，请等待完成或先取消');
      return;
    }
    const srvId = payload.serverId;
    const dir = payload.remoteDir;
    const batchId = ++uploadBatchIdRef.current;
    const ctrl = new AbortController();
    uploadBatchCtrlRef.current = ctrl;

    const initialProgress: UploadBatchProgress = {
      ...EMPTY_UPLOAD_PROGRESS,
      totalFiles: payload.check.totalFiles,
      totalDirs: payload.check.totalDirs,
      totalBytes: payload.check.totalBytes,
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

    let summary: UploadBatchSummary;
    try {
      const done = await api.uploadLocalPathsStream(
        srvId,
        {
          remoteDir: dir,
          localPaths: payload.localPaths,
          conflictPolicy: payload.conflictPolicy,
        },
        {
          signal: ctrl.signal,
          onProgress: (p) => {
            flushProgress({
              ...p,
              failedFiles: 0,
            });
          },
        },
      );
      summary = {
        uploaded: done.uploaded,
        skipped: done.skipped,
        emptyDirsCreated: done.emptyDirsCreated,
        failed: done.failed,
        cancelled: false,
      };
    } catch (err) {
      const latest = pendingProgressRef.current ?? initialProgress;
      if (ctrl.signal.aborted) {
        summary = {
          uploaded: latest.uploadedFiles,
          skipped: latest.skippedFiles,
          emptyDirsCreated: latest.doneDirs,
          failed: [],
          cancelled: true,
        };
      } else {
        summary = {
          uploaded: latest.uploadedFiles,
          skipped: latest.skippedFiles,
          emptyDirsCreated: latest.doneDirs,
          failed: [{ relPath: payload.label, error: errorMessage(err, '上传中断') }],
          cancelled: false,
        };
      }
    } finally {
      if (uploadRafRef.current) {
        cancelAnimationFrame(uploadRafRef.current);
        uploadRafRef.current = 0;
      }
      if (uploadBatchCtrlRef.current === ctrl) {
        uploadBatchCtrlRef.current = null;
      }
    }

    if (batchId !== uploadBatchIdRef.current || srvId !== activeServerRef.current) return;

    const finalProgress = {
      ...(pendingProgressRef.current ?? initialProgress),
      failedFiles: summary.failed.length,
    };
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

    if ((summary.cancelled || summary.uploaded + summary.emptyDirsCreated > 0) && currentPathRef.current === dir) {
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
    } else {
      const parts: string[] = [];
      if (summary.uploaded > 0) parts.push(`成功 ${summary.uploaded} 个文件`);
      if (summary.emptyDirsCreated > 0) parts.push(`${summary.emptyDirsCreated} 个空目录`);
      if (summary.skipped > 0) parts.push(`跳过 ${summary.skipped} 个`);
      onNotify(true, `已完成上传 ${payload.label}（${parts.join('，')}）`);
    }
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    setLocalUploadOpen(false);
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

    const runCompress = async (overwrite: boolean): Promise<'done' | 'conflict'> => {
      setCompressBusy(true);
      try {
        const created = await api.compressRemoteFiles(srvId, {
          dir,
          names,
          archiveName: normalized,
          overwrite,
        });
        if (srvId !== activeServerRef.current) return 'done';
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
        if (srvId !== activeServerRef.current) return 'done';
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
        if (srvId === activeServerRef.current) {
          setCompressBusy(false);
        }
      }
    };

    const status = await runCompress(false);
    if (status !== 'conflict' || srvId !== activeServerRef.current) return;

    const confirmOverwrite = await onConfirm(
      '覆盖同名归档包',
      `当前目录已存在「${normalized}」，确定覆盖该备份文件吗？`,
      { confirmLabel: '覆盖备份', danger: true },
    );
    if (!confirmOverwrite || srvId !== activeServerRef.current) return;
    await runCompress(true);
  };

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
    chmodTarget !== null ||
    conflictDialog !== null;
  const canAcceptDrop = Boolean(currentPath) && !isUploading && !hasOpenFileModal;

  const kbStateRef = useRef({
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
      if (st.isLocal || !st.connected || st.editingPath || st.hasOpenFileModal) return;
      if (isEditableTarget(e.target)) return;
      if (
        document.querySelector(
          '[role="dialog"][aria-modal="true"], [role="alertdialog"], [role="listbox"], [role="menu"]',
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
      <div className="space-y-2 border-b border-line bg-surface px-5 py-2.5">
        {/* 行 1：导航按钮 + 全宽面包屑路径条 + 核心操作按钮 */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={!parentPath || loading}
              onClick={() => parentPath && navigateTo(parentPath)}
              title="返回上级目录"
              aria-label="返回上级目录"
              className="dv-btn-secondary h-8 w-8 px-0 text-fg-2"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => navigateTo(homePath || '~')}
              title={`回到用户主目录 (${homePath || '~'})`}
              aria-label="回到用户主目录"
              className="dv-btn-secondary h-8 w-8 px-0 text-fg-2"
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
                className="font-mono-code h-8 flex-1 rounded-md border border-accent bg-surface px-2.5 text-xs text-fg outline-none ring-2 ring-accent/20"
              />
              <button type="submit" className="dv-btn-primary h-8 px-3">
                <Check className="h-3.5 w-3.5" />
                跳转
              </button>
              <button
                type="button"
                onClick={() => {
                  setPathDraft(currentPath);
                  setEditingPath(false);
                }}
                className="dv-btn-secondary h-8 px-3"
              >
                取消
              </button>
            </form>
          ) : (
            <div className="flex h-8 min-w-[240px] flex-1 items-center gap-1 rounded-md border border-line bg-surface-2 px-2">
              <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => navigateTo('/')}
                  title="跳转到根目录 (/)"
                  className="font-mono-code shrink-0 rounded-sm px-1.5 py-0.5 text-xs font-semibold text-fg-2 hover:bg-accent-soft hover:text-accent-fg"
                >
                  /
                </button>
                {breadcrumbs.map((seg, idx) => (
                  <div key={seg.path} className="flex shrink-0 items-center gap-1">
                    {idx > 0 && <span className="text-fg-3">/</span>}
                    <button
                      type="button"
                      onClick={() => navigateTo(seg.path)}
                      className={`font-mono-code rounded-sm px-1.5 py-0.5 text-xs transition hover:bg-accent-soft hover:text-accent-fg ${
                        idx === breadcrumbs.length - 1 ? 'font-semibold text-fg' : 'text-fg-2'
                      }`}
                    >
                      {seg.name}
                    </button>
                  </div>
                ))}
              </div>
              <span className="mx-0.5 h-3.5 w-px shrink-0 bg-line" aria-hidden="true" />
              <button
                type="button"
                disabled={!currentPath || bookmarkBusy}
                onClick={() => void handleTogglePinCurrent()}
                title={currentBookmark ? '取消置顶当前目录' : '将当前目录置顶到常用书签'}
                aria-label={currentBookmark ? '取消置顶当前目录' : '置顶当前目录'}
                className={`inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-xs transition disabled:opacity-40 ${
                  currentBookmark
                    ? 'dv-soft-accent-hover bg-accent-soft font-semibold text-accent-fg'
                    : 'text-fg-3 hover:bg-surface hover:text-accent-fg'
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
                className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-xs text-fg-3 hover:bg-surface hover:text-accent-fg"
              >
                <Pencil className="h-3 w-3" />
                输入路径
              </button>
            </div>
          )}

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={!currentPath || loading}
              onClick={() => {
                setMkdirName('');
                setMkdirOpen(true);
              }}
              className="dv-btn-secondary h-8 px-3"
            >
              <FolderPlus className="h-3.5 w-3.5 text-accent-fg" />
              新建文件夹
            </button>

            <button
              type="button"
              disabled={!currentPath || isUploading}
              onClick={() => setLocalUploadOpen(true)}
              title="同时勾选多个本机文件与文件夹上传到当前目录（也支持直接拖拽上传）"
              className="dv-btn-primary h-8 px-3"
            >
              {isUploading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              <span>{isUploading ? '上传中…' : '上传'}</span>
            </button>

            <RefreshIconButton
              loading={loading}
              disabled={loading}
              label="刷新目录"
              onClick={() => void loadDir(serverId, currentPath || '/')}
            />
          </div>
        </div>

        {/* 行 2：快捷书签条 + 目录内过滤与隐藏文件开关（全行统一 28px h-7 高度与 rounded-sm） */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
            <Bookmark className="mr-0.5 h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
            {BOOKMARKS.map((bm) => {
              const active = currentPath === bm.path;
              const isPathLabel = bm.label.startsWith('/');
              return (
                <button
                  key={bm.path}
                  type="button"
                  title={bm.path === '/' ? '根目录 (/)' : bm.path}
                  onClick={() => navigateTo(bm.path)}
                  className={`${isPathLabel ? 'font-mono-code' : ''} inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-sm border px-2.5 text-xs font-medium transition ${
                    active
                      ? 'dv-soft-accent-hover border-accent-border bg-accent-soft text-accent-fg'
                      : 'border-line bg-surface text-fg-2 hover:border-line-strong hover:text-fg'
                  }`}
                >
                  {bm.label}
                </button>
              );
            })}
            {bookmarks.length > 0 && (
              <span className="mx-0.5 h-4 w-px shrink-0 bg-line" aria-hidden="true" />
            )}
            {bookmarks.map((bm) => {
              const active = currentPath === bm.path;
              return (
                <div
                  key={bm.id}
                  className={`inline-flex h-7 shrink-0 items-center rounded-sm border text-xs font-medium transition ${
                    active
                      ? 'dv-soft-accent-hover border-accent-border bg-accent-soft text-accent-fg'
                      : 'border-line bg-surface-2 text-fg-2 hover:border-line-strong hover:text-fg'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => navigateTo(bm.path)}
                    title={bm.path}
                    className="font-mono-code inline-flex h-full items-center gap-1 pl-2.5 pr-1"
                  >
                    <Pin className="h-3 w-3 shrink-0 text-accent-fg" />
                    <span className="max-w-[128px] truncate">{bm.label}</span>
                  </button>
                  <button
                    type="button"
                    disabled={bookmarkBusy}
                    onClick={() => void handleRemoveBookmark(bm)}
                    title={`移除书签 ${bm.path}`}
                    aria-label={`移除书签 ${bm.label}`}
                    className="mr-1 inline-flex h-5 w-5 items-center justify-center rounded-sm text-fg-3 hover:bg-danger-soft hover:text-danger-fg"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>

          <div className="flex shrink-0 items-center gap-2 pl-2">
            <SearchInput
              compact
              value={query}
              onChange={setQuery}
              placeholder="过滤当前目录…"
              ariaLabel="过滤当前目录"
              className="w-36 sm:w-44"
            />

            <button
              type="button"
              aria-pressed={showHidden}
              onClick={() => setShowHidden((v) => !v)}
              title={showHidden ? '当前已显示以 . 开头的隐藏文件，点击隐藏' : '点击显示以 . 开头的隐藏文件'}
              className={`dv-btn-secondary h-7 px-2.5 text-xs ${showHidden ? 'dv-soft-accent-hover border-accent-border bg-accent-soft text-accent-fg' : 'text-fg-2'}`}
            >
              {showHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              <span>显示隐藏</span>
            </button>
          </div>
        </div>
      </div>

      {/* 列表主体（单层直连滚动容器确保粘性表头在长目录滚动时常驻吸顶） */}
      <main aria-label="远端文件列表" className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 py-4">
        <div className="mx-auto flex min-h-0 w-full max-w-[var(--dv-page-max)] flex-1 flex-col gap-3">
          {listError && (
            <div className="shrink-0">
              <InlineAlert message={listError} />
            </div>
          )}

          <div className="dv-card flex min-h-0 flex-col overflow-hidden bg-surface">
            {/* 批量勾选操作条置于表格上方，始终保留下方列排序表头 */}
            {selectedPaths.size > 0 && (
              <div className="dv-row-selected flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-accent-border px-3.5 py-2 text-xs text-fg">
                <div className="flex flex-wrap items-center gap-2" aria-live="polite">
                  <Badge tone="accent" mono>
                    已选 {selectedPaths.size} 项
                  </Badge>
                  {selectedBreakdown && (
                    <span className="text-xs text-fg-2">{selectedBreakdown}</span>
                  )}
                  {visibleSelectedCount !== selectedPaths.size && (
                    <span className="text-xs text-fg-3">
                      （当前筛选显示 {visibleSelectedCount} 项）
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {!allVisibleSelected && visibleEntries.length > 0 && (
                    <button
                      type="button"
                      disabled={batchDeleting}
                      onClick={toggleSelectAll}
                      className="rounded-sm px-2 py-1 text-xs font-medium text-accent-fg transition hover:bg-accent-soft disabled:opacity-40"
                    >
                      全选本页
                    </button>
                  )}
                  {selectedNames.length > 0 && !batchDeleting && currentPath && (
                    <>
                      <a
                        href={api.fileArchiveDownloadUrl(serverId, currentPath, selectedNames)}
                        download
                        onClick={(e) => {
                          if (selectedNames.length > 500) {
                            e.preventDefault();
                            onNotify(false, '单次打包最多支持选择 500 项，请分批操作');
                          }
                        }}
                        title="将所选文件与文件夹流式打包为 .tar.gz 下载到本机（远端零残留）"
                        className="dv-btn-secondary h-7 px-2.5 text-xs"
                      >
                        <Download className="h-3.5 w-3.5 text-accent-fg" />
                        打包下载
                      </a>
                      <button
                        type="button"
                        onClick={openCompressModal}
                        title="将所选文件与文件夹在当前目录原地打包为 .tar.gz 备份"
                        className="dv-btn-secondary h-7 px-2.5 text-xs"
                      >
                        <FileArchive className="h-3.5 w-3.5 text-warning-fg" />
                        打包备份
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={batchDeleting}
                    onClick={() => setSelectedPaths(new Set())}
                    className="dv-btn-secondary h-7 px-2.5 text-xs"
                  >
                    取消选择
                  </button>
                  <button
                    type="button"
                    disabled={batchDeleting}
                    onClick={() => void handleBatchDelete()}
                    className="dv-btn-danger h-7 px-2.5 text-xs"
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
            )}

            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              <TopProgressBar visible={loading && entries.length > 0} ariaLabel="正在刷新目录" />
              <div className="min-h-0 flex-1 overflow-auto">
                <table className={`w-full min-w-[820px] table-fixed text-left text-xs transition-opacity duration-150 ${loading && entries.length > 0 ? 'opacity-70' : ''}`}>
                  {/* 固定 6 列宽度并由外层滚动容器承载，保证全断点对齐且切换零跳动 */}
                  <colgroup>
                    <col className="w-10" />
                    <col />
                    <col className="w-24" />
                    <col className="w-32" />
                    <col className="w-40" />
                    <col className="w-[236px]" />
                  </colgroup>
                  <thead className="dv-thead-sticky sticky top-0 z-10 bg-surface-2 text-xs font-semibold text-fg-3">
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
                        className="inline-flex items-center gap-1 hover:text-fg"
                      >
                        名称 {renderSortIcon('name')}
                      </button>
                    </th>
                    <th className="px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort('size')}
                        className="inline-flex items-center gap-1 hover:text-fg"
                      >
                        大小 {renderSortIcon('size')}
                      </button>
                    </th>
                    <th className="px-3 py-2">权限</th>
                    <th className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => toggleSort('modTime')}
                        className="inline-flex items-center gap-1 hover:text-fg"
                      >
                        修改时间 {renderSortIcon('modTime')}
                      </button>
                    </th>
                    <th className="px-4 py-2 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {loading && entries.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-16 text-center text-fg-3">
                        <span className="inline-flex items-center gap-2.5">
                          <LatticeLoader />
                          正在读取远端目录…
                        </span>
                      </td>
                    </tr>
                  ) : visibleEntries.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 text-center text-fg-3">
                        <div className="flex flex-col items-center justify-center gap-2.5">
                          <FolderIcon />
                          <span className="text-xs">
                            {query.trim()
                              ? '当前目录下无匹配项'
                              : '空目录 · 可拖入文件或整个文件夹直接上传'}
                          </span>
                        </div>
                      </td>
                    </tr>
                  ) : (
                    visibleEntries.map((entry, idx) => {
                      const canEnter = entry.isDir || (entry.isSymlink && entry.isLinkDir);
                      const extractable = !canEnter && !entry.isSymlink && isExtractableArchiveName(entry.name);
                      const isExtracting = extractingPath === entry.path;
                      const checked = selectedPaths.has(entry.path);
                      const isDeleting = deletingPaths.has(entry.path);
                      return (
                        <tr
                          key={entry.path}
                          className={`group transition ${
                            checked ? 'dv-row-selected' : 'hover:bg-surface-2'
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
                              onClick={() => {
                                if (canEnter) {
                                  navigateTo(entry.path);
                                } else if (extractable) {
                                  void handleExtractArchive(entry, true);
                                } else {
                                  setEditorPath(entry.path);
                                }
                              }}
                              title={entry.name}
                              className="flex w-full min-w-0 items-center gap-2 text-left"
                            >
                              {renderEntryIcon(entry)}
                              <span
                                className={`truncate font-medium ${
                                  canEnter ? 'text-fg group-hover:text-accent-fg' : 'text-fg-2 group-hover:text-accent-fg'
                                }`}
                              >
                                {entry.name}
                              </span>
                              {entry.isSymlink && entry.linkTarget && (
                                <span className="font-mono-code hidden min-w-0 truncate text-xs text-fg-3 xl:inline">
                                  → {entry.linkTarget}
                                </span>
                              )}
                            </button>
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3 py-2 text-right text-xs text-fg-2">
                            {entry.isDir || entry.isLinkDir ? '—' : formatBytes(entry.size)}
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3 py-2 text-xs text-fg-3">
                            {entry.isSymlink ? (
                              <span
                                title={`符号链接（八进制 ${entry.modeOctal}），不支持直接修改权限`}
                                className="inline-block px-1.5 py-0.5"
                              >
                                {entry.mode}
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => openChmodModal(entry)}
                                title={`点击修改权限（当前八进制 ${entry.modeOctal}）`}
                                className="rounded-sm px-1.5 py-0.5 text-fg-2 transition hover:bg-accent-soft hover:text-accent-fg"
                              >
                                {entry.mode}
                              </button>
                            )}
                          </td>
                          <td className="tabular-nums whitespace-nowrap px-3 py-2 text-xs text-fg-3">
                            {formatDateTime(entry.modTime)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2 text-right">
                            <div className="inline-flex items-center justify-end gap-1">
                              {/* 槽位 1：主动作（查看 / 解压 / 占位），保证所有行右侧图标纵列对齐 */}
                              {!canEnter ? (
                                extractable ? (
                                  <button
                                    type="button"
                                    disabled={extractingPath !== null || batchDeleting || isDeleting}
                                    onClick={() => void handleExtractArchive(entry, true)}
                                    title={`安全解压 ${entry.name} 到当前目录`}
                                    className="inline-flex h-7 min-w-[52px] items-center justify-center gap-1 rounded-sm border border-transparent px-2 text-xs font-medium text-warning-fg hover:border-warning-border hover:bg-warning-soft disabled:opacity-50"
                                  >
                                    {isExtracting && <Loader2 className="h-3 w-3 animate-spin" />}
                                    {isExtracting ? '解压中' : '解压'}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => setEditorPath(entry.path)}
                                    title="在线查看或编辑"
                                    className="inline-flex h-7 min-w-[52px] items-center justify-center gap-1 rounded-sm border border-transparent px-2 text-xs font-medium text-accent-fg hover:border-accent-border hover:bg-accent-soft"
                                  >
                                    查看
                                  </button>
                                )
                              ) : (
                                <span aria-hidden="true" className="inline-block h-7 w-[52px] shrink-0" />
                              )}

                              {/* 槽位 2：下载（常规文件或目录打包下载；目录软链保留占位） */}
                              {entry.isDir && currentPath ? (
                                <a
                                  href={api.fileArchiveDownloadUrl(serverId, currentPath, [entry.name])}
                                  download
                                  title={`将文件夹 ${entry.name} 流式打包为 .tar.gz 下载`}
                                  aria-label={`打包下载 ${entry.name}`}
                                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-fg-3 hover:bg-sunken hover:text-accent-fg"
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </a>
                              ) : !canEnter ? (
                                <a
                                  href={api.fileDownloadUrl(serverId, entry.path)}
                                  download={entry.name}
                                  title="流式下载到本地"
                                  aria-label={`下载 ${entry.name}`}
                                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-fg-3 hover:bg-sunken hover:text-accent-fg"
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </a>
                              ) : (
                                <span aria-hidden="true" className="inline-block h-7 w-7 shrink-0" />
                              )}

                              {/* 槽位 3–5：复制路径 / 重命名 / 删除 */}
                              <CopyIconButton
                                value={entry.path}
                                label={`路径 ${entry.name}`}
                                toastText={`已复制路径：${entry.path}`}
                                onNotify={onNotify}
                                size="sm"
                                className="hover:bg-sunken"
                              />
                              <button
                                type="button"
                                disabled={batchDeleting || isDeleting}
                                onClick={() => {
                                  setRenameTarget(entry);
                                  setRenameName(entry.name);
                                }}
                                title="重命名"
                                aria-label={`重命名 ${entry.name}`}
                                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-fg-3 hover:bg-sunken hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={batchDeleting || isDeleting}
                                onClick={() => void handleDelete(entry)}
                                title={isDeleting ? '正在删除…' : '删除'}
                                aria-label={`删除 ${entry.name}`}
                                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-fg-3 hover:bg-danger-soft hover:text-danger-fg disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                {isDeleting ? <Loader2 className="h-3.5 w-3.5 animate-spin text-danger-fg" /> : <Trash2 className="h-3.5 w-3.5" />}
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

      {/* 底部统一上传传输进度条 */}
      {transfer && (
        <div
          role="status"
          aria-live="polite"
          className={`border-t px-5 py-2 text-xs ${
            transfer.status === 'error'
              ? 'border-danger-border bg-danger-soft text-danger-fg'
              : transfer.status === 'done' && (transfer.summary?.failed.length ?? 0) === 0
                ? 'border-success-border bg-success-soft text-success-fg'
                : 'border-accent-border bg-bg text-fg'
          }`}
        >
          <div className="flex flex-wrap items-center gap-3">
            {transfer.status === 'scanning' ? (
              <>
                <span className="inline-flex items-center gap-2 font-medium text-accent-fg">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在扫描拖拽文件夹内容…
                </span>
                <button
                  type="button"
                  onClick={cancelActiveUpload}
                  className="ml-auto shrink-0 rounded-sm border border-line bg-surface px-2.5 py-1 text-xs font-medium text-fg-2 transition hover:border-danger-border hover:bg-danger-soft hover:text-danger-fg"
                >
                  取消扫描
                </button>
              </>
            ) : transfer.status === 'running' ? (
              <>
                <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-accent-fg">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span className="truncate">上传 {transfer.label}</span>
                </span>
                <div className="relative h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-sunken">
                  <div
                    className="relative h-full rounded-full bg-accent transition-all duration-150"
                    style={{ width: `${Math.max(2, transfer.progress.percent)}%` }}
                  >
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute right-0 top-1/2 h-2.5 w-2.5 -translate-y-1/2 rounded-full bg-info/80 blur-[2px]"
                    />
                  </div>
                </div>
                <span className="tabular-nums shrink-0 font-mono-code text-xs font-semibold text-accent-fg">
                  {transfer.progress.percent}%
                </span>
                <span className="tabular-nums shrink-0 text-xs text-fg-2">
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
                    className="font-mono-code hidden min-w-0 flex-1 truncate text-xs text-fg-3 md:inline"
                  >
                    {transfer.progress.currentPath}
                  </span>
                )}
                <button
                  type="button"
                  onClick={cancelActiveUpload}
                  className="ml-auto shrink-0 rounded-sm border border-line bg-surface px-2.5 py-1 text-xs font-medium text-fg-2 transition hover:border-danger-border hover:bg-danger-soft hover:text-danger-fg"
                >
                  取消上传
                </button>
              </>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5 font-semibold">
                  {transfer.status === 'error' || (transfer.summary?.failed.length ?? 0) > 0 ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-danger-fg" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success-fg" />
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
                    className="rounded-sm border border-danger-border bg-surface px-2 py-0.5 text-xs font-medium text-danger-fg hover:bg-danger-soft"
                  >
                    {transfer.showFailures ? '收起失败明细' : '查看失败明细'}
                  </button>
                )}
                <button
                  type="button"
                  aria-label="关闭上传结果提示"
                  onClick={() => setTransfer(null)}
                  className="ml-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-fg-3 transition hover:bg-surface-2 hover:text-fg"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>

          {transfer.showFailures && transfer.summary && transfer.summary.failed.length > 0 && (
            <div className="mt-2 max-h-28 space-y-1 overflow-y-auto rounded-md border border-danger-border bg-surface p-2 text-xs text-danger-fg">
              {transfer.summary.failed.map((f, idx) => (
                <div key={`${f.relPath}-${idx}`} className="flex items-center justify-between gap-2">
                  <span title={f.relPath} className="font-mono-code min-w-0 flex-1 truncate font-medium">
                    {f.relPath}
                  </span>
                  <span title={f.error} className="min-w-0 max-w-[55%] truncate text-right text-danger-fg">
                    {f.error}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <footer className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-5 text-xs text-fg-2">
        <span title={currentPath || undefined} className="font-mono-code min-w-0 truncate font-medium text-fg-2">
          {currentPath || '—'}
        </span>
        <span className="tabular-nums shrink-0 whitespace-nowrap text-fg-3">
          共 {visibleEntries.length} / {entries.length} 项 · 支持文件/文件夹混合上传、打包下载与在线解压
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
        iconBgClass="bg-warning-soft text-warning-fg border border-warning-border"
        maxWidthClass="max-w-lg"
        closeLabel="取消剩余上传"
        onClose={() => settleConflict('cancel')}
      >
        <div className="space-y-3 p-5 text-xs text-fg-2">
          <p>远端已存在同名文件，请选择本次处理方式：</p>
          <div className="font-mono-code rounded-md border border-line bg-surface-2 px-3 py-2 text-xs font-semibold text-fg break-all">
            {conflictDialog?.relPath}
          </div>
          {conflictDialog && conflictDialog.remainingCount > 0 && (
            <p className="text-xs text-fg-3">
              队列中还有 {conflictDialog.remainingCount} 个待处理文件，选择「全部覆盖」或「全部跳过」后将不再重复询问。
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface-2 px-5 py-3">
          <button
            type="button"
            onClick={() => settleConflict('cancel')}
            className="rounded-md px-2.5 py-1.5 text-xs font-medium text-fg-3 transition hover:bg-line/60 hover:text-fg"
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

      <LocalUploadModal
        open={localUploadOpen}
        serverId={serverId}
        remoteDir={currentPath || '/'}
        onClose={() => setLocalUploadOpen(false)}
        onStartUpload={(payload) => void startLocalUpload(payload)}
        onNotify={onNotify}
      />

      <Modal
        open={compressOpen}
        title="打包备份到当前目录"
        subtitle={`将所选 ${selectedNames.length} 项打包保存在 ${currentPath}`}
        icon={<FileArchive className="h-4 w-4" />}
        iconBgClass="bg-warning-soft text-warning-fg border border-warning-border"
        maxWidthClass="max-w-md"
        closeLabel="关闭打包备份弹窗"
        closeDisabled={compressBusy}
        onClose={() => !compressBusy && setCompressOpen(false)}
      >
        <form onSubmit={(e) => void handleCompressSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 p-5">
            <label htmlFor="dv-compress-input" className="block text-xs font-semibold text-fg-2">
              备份包文件名 (.tar.gz)
            </label>
            <input
              id="dv-compress-input"
              type="text"
              autoFocus
              value={compressName}
              onChange={(e) => setCompressName(e.target.value)}
              placeholder="例如：dist-backup.tar.gz"
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
            <button
              type="button"
              disabled={compressBusy}
              onClick={() => setCompressOpen(false)}
              className="dv-btn-secondary"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!compressName.trim() || compressBusy}
              className="dv-btn-primary"
            >
              {compressBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              开始打包
            </button>
          </div>
        </form>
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
            <label htmlFor="dv-mkdir-input" className="block text-xs font-semibold text-fg-2">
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
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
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
            <label htmlFor="dv-rename-input" className="block text-xs font-semibold text-fg-2">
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
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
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
                <label htmlFor="dv-chmod-octal" className="font-semibold text-fg-2">
                  八进制权限
                </label>
                <input
                  id="dv-chmod-octal"
                  type="text"
                  maxLength={4}
                  autoFocus
                  value={chmodOctal}
                  onChange={(e) => setChmodOctal(e.target.value.replace(/[^0-7]/g, '').slice(0, 4))}
                  className="dv-input font-mono-code h-8 w-20 text-center text-sm font-semibold tracking-wider"
                />
              </div>
              <span
                className={`font-mono-code rounded-sm border px-2.5 py-1 text-xs font-semibold ${
                  chmodBits
                    ? 'border-accent-border bg-accent-soft text-accent-fg'
                    : 'border-danger-border bg-danger-soft text-danger-fg'
                }`}
              >
                {chmodBits ? formatPermBits(chmodBits).rwx : '无效权限'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-fg-3">常用预设：</span>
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
                  className={`font-mono-code h-6 rounded-sm border px-2 text-xs transition ${
                    chmodBits && formatPermBits(chmodBits).octal === p.mode
                      ? 'border-accent bg-accent-soft font-semibold text-accent-fg'
                      : 'border-line bg-surface text-fg-2 hover:border-accent-border'
                  }`}
                >
                  {p.mode} · {p.desc}
                </button>
              ))}
            </div>

            <div className="overflow-hidden rounded-md border border-line">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-line bg-surface-2 text-xs text-fg-3">
                  <tr>
                    <th className="px-3 py-2 font-semibold">角色</th>
                    <th className="px-3 py-2 text-center font-semibold">读取 (r · 4)</th>
                    <th className="px-3 py-2 text-center font-semibold">写入 (w · 2)</th>
                    <th className="px-3 py-2 text-center font-semibold">执行 (x · 1)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line bg-surface">
                  {([
                    ['owner', '属主 (Owner)'],
                    ['group', '用户组 (Group)'],
                    ['other', '其他 (Other)'],
                  ] as const).map(([role, label]) => (
                    <tr key={role}>
                      <td className="px-3 py-2 font-medium text-fg-2">{label}</td>
                      {(['r', 'w', 'x'] as const).map((bit) => (
                        <td key={bit} className="px-3 py-2 text-center">
                          <SpringCheck
                            ariaLabel={`${label} ${bit}`}
                            checked={chmodBits ? chmodBits[role][bit] : false}
                            disabled={chmodBusy}
                            onChange={() => toggleChmodBit(role, bit)}
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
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
