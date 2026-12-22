import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Home,
  Link2,
  Loader2,
  Pencil,
  Plus,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import { ApiError, api } from '../api';
import type { ConfirmFn, FileEntry, NotifyFn } from '../types';
import { copyWithNotify, errorMessage, formatBytes, formatDateTime } from '../utils';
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
  connected: boolean;
  connError: string;
  refreshTick: number;
  initialPath?: string;
  intentTick?: number;
  onAddServer: () => void;
  onRetry: () => void;
  onOpenTerminal?: (cwd: string) => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

type SortKey = 'name' | 'size' | 'modTime';

interface UploadTask {
  id: string;
  name: string;
  percent: number;
  status: 'uploading' | 'done' | 'error';
  error?: string;
}

const BOOKMARKS = [
  { label: '家目录', path: '~' },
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
  connected,
  connError,
  refreshTick,
  initialPath,
  intentTick,
  onAddServer,
  onRetry,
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

  const [uploads, setUploads] = useState<UploadTask[]>([]);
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
  const uploadCtrlsRef = useRef<Set<AbortController>>(new Set());
  const reqIdRef = useRef(0);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadSeqRef = useRef(0);
  const consumedIntentRef = useRef<number>(0);

  useEffect(() => {
    activeServerRef.current = serverId;
  }, [serverId]);

  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

  const abortActiveUploads = useCallback(() => {
    for (const ctrl of uploadCtrlsRef.current) {
      ctrl.abort();
    }
    uploadCtrlsRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      abortActiveUploads();
    };
  }, [abortActiveUploads]);

  const loadDir = useCallback(async (srvId: string, targetPath: string) => {
    if (!srvId || srvId === 'local') return;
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
      abortActiveUploads();
      lastServerRef.current = serverId;
      setEntries([]);
      setListError('');
      setEditorPath(null);
      setUploads([]);
      setMkdirOpen(false);
      setRenameTarget(null);
      setEditingPath(false);
      setSelectedPaths(new Set());
      setDeletingPaths(new Set());
      setBatchDeleting(false);
      lastClickedIdxRef.current = null;
      setCurrentPath('');
      currentPathRef.current = '';
      lastTargetRef.current = '';
    }
    if (isLocal || !connected) return;
    let desired = serverChanged ? '~' : currentPathRef.current || '~';
    if (initialPath && intentTick && intentTick !== consumedIntentRef.current) {
      consumedIntentRef.current = intentTick;
      desired = initialPath;
    }
    const key = `${serverId}:${desired}:${refreshTick}`;
    if (key === lastTargetRef.current) return;
    lastTargetRef.current = key;
    void loadDir(serverId, desired);
  }, [serverId, isLocal, connected, initialPath, intentTick, refreshTick, loadDir, abortActiveUploads]);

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

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0 || !currentPath) return;
    const srvId = serverId;
    const dir = currentPath;
    let uploadedCount = 0;

    for (const file of files) {
      if (srvId !== activeServerRef.current) break;
      const taskId = `up-${++uploadSeqRef.current}`;
      setUploads((prev) => [{ id: taskId, name: file.name, percent: 0, status: 'uploading' }, ...prev.slice(0, 7)]);

      const send = async (overwrite: boolean): Promise<boolean> => {
        const ctrl = new AbortController();
        uploadCtrlsRef.current.add(ctrl);
        try {
          await api.uploadFile(
            srvId,
            dir,
            file,
            overwrite,
            (pct) => {
              if (srvId !== activeServerRef.current) return;
              setUploads((prev) => prev.map((t) => (t.id === taskId ? { ...t, percent: pct } : t)));
            },
            ctrl.signal,
          );
          if (srvId !== activeServerRef.current) return false;
          setUploads((prev) => prev.map((t) => (t.id === taskId ? { ...t, percent: 100, status: 'done' } : t)));
          return true;
        } catch (err) {
          if (srvId !== activeServerRef.current || (err instanceof ApiError && err.code === 'aborted')) {
            return false;
          }
          if (err instanceof ApiError && err.status === 409 && !overwrite) {
            const ok = await onConfirm(
              '目标文件已存在',
              `远端目录 ${dir} 下已存在「${file.name}」，是否覆盖上传？`,
              { confirmLabel: '覆盖上传', danger: true },
            );
            if (srvId !== activeServerRef.current) return false;
            if (!ok) {
              setUploads((prev) => prev.filter((t) => t.id !== taskId));
              return false;
            }
            setUploads((prev) => prev.map((t) => (t.id === taskId ? { ...t, percent: 0 } : t)));
            return send(true);
          }
          const msg = errorMessage(err, '上传失败');
          setUploads((prev) => prev.map((t) => (t.id === taskId ? { ...t, status: 'error', error: msg } : t)));
          onNotify(false, `${file.name} 上传失败：${msg}`);
          return false;
        } finally {
          uploadCtrlsRef.current.delete(ctrl);
        }
      };

      const ok = await send(false);
      if (ok) uploadedCount++;
    }

    if (uploadedCount > 0 && srvId === activeServerRef.current) {
      onNotify(
        true,
        files.length > 1
          ? `已完成上传（成功 ${uploadedCount} / ${files.length} 个文件）`
          : `已上传 ${files[0].name}`,
      );
      if (currentPathRef.current === dir) {
        void loadDir(srvId, dir);
      }
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    if (!connected || isLocal || !currentPath) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleUploadFiles(e.dataTransfer.files);
    }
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
      <div className="dv-grid-bg flex h-full items-center justify-center p-6">
        <div className="dv-card max-w-md px-7 py-7 text-center">
          <span className="font-mono-code inline-flex h-5 items-center rounded-[4px] border border-blue-200 bg-blue-50 px-2 text-[11px] font-bold text-[#2563EB]">
            仅限远程 SSH
          </span>
          <p className="mt-3 text-[14px] font-bold text-slate-900">
            文件管理仅支持远程 SSH 主机
          </p>
          <p className="mt-1.5 text-xs leading-5 text-slate-500">
            为避免通过本地 HTTP 接口暴露本机磁盘，SFTP 文件浏览、上传下载与在线编辑仅对已连接的远程 Linux SSH 主机开放。
          </p>
          <button type="button" onClick={onAddServer} className="dv-btn-primary mt-5">
            <Plus className="h-3.5 w-3.5" />
            添加远程 SSH 主机
          </button>
        </div>
      </div>
    );
  }

  if (!connected) {
    return (
      <DisconnectedState
        isLocal={false}
        connError={connError}
        onAddServer={onAddServer}
        onRetry={onRetry}
      />
    );
  }

  return (
    <div
      className="relative flex h-full min-h-0 flex-col bg-[#F4F8FF]"
      onDragEnter={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current++;
        setDragOver(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOver(false);
      }}
      onDrop={handleDrop}
    >
      {/* 路径导航与快捷书签栏 */}
      <div className="space-y-2 border-b border-[#DCE5F2] bg-white px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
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
            title="回到用户家目录"
            aria-label="回到用户家目录"
            className="dv-btn-secondary w-8 px-0 text-slate-600"
          >
            <Home className="h-3.5 w-3.5" />
          </button>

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
            <div className="flex min-h-8 min-w-[220px] flex-1 items-center gap-1 rounded-[6px] border border-[#DCE5F2] bg-[#F7FAFE] px-2">
              <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => navigateTo('/')}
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
              <button
                type="button"
                onClick={() => {
                  setPathDraft(currentPath);
                  setEditingPath(true);
                }}
                title="手动输入路径"
                aria-label="手动输入路径"
                className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] px-1.5 text-[11px] text-slate-500 hover:bg-white hover:text-[#2563EB]"
              >
                <Pencil className="h-3 w-3" />
                输入路径
              </button>
            </div>
          )}

          <div className="hidden shrink-0 items-center gap-1 lg:flex">
            {BOOKMARKS.map((bm) => {
              const target = bm.path === '~' ? homePath || '~' : bm.path;
              const active = currentPath === target;
              return (
                <button
                  key={bm.path}
                  type="button"
                  onClick={() => navigateTo(target)}
                  className={`font-mono-code h-7 whitespace-nowrap rounded-[6px] border px-2 text-[11px] font-medium transition ${
                    active
                      ? 'border-blue-200 bg-blue-50 text-[#2563EB]'
                      : 'border-[#DCE5F2] bg-white text-slate-600 hover:border-blue-300 hover:text-[#2563EB]'
                  }`}
                >
                  {bm.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 工具栏 */}
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            compact
            value={query}
            onChange={setQuery}
            placeholder="过滤当前目录…"
            ariaLabel="过滤当前目录"
            className="min-w-[160px] max-w-xs flex-1"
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

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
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
            <button
              type="button"
              disabled={!currentPath}
              onClick={() => fileInputRef.current?.click()}
              className="dv-btn-primary"
            >
              <Upload className="h-3.5 w-3.5" />
              上传文件
            </button>
            <RefreshIconButton
              loading={loading}
              disabled={loading}
              label="刷新目录"
              onClick={() => void loadDir(serverId, currentPath || '~')}
            />
          </div>
        </div>
      </div>

      {/* 列表主体 */}
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div className="mx-auto max-w-[var(--dv-page-max)] space-y-3">
          {listError && <InlineAlert message={listError} />}

          <div className="dv-card overflow-hidden bg-white">
            {selectedPaths.size > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-200 bg-[#2563EB] px-4 py-2 text-xs text-white">
                <span className="tabular-nums font-semibold">
                  已选 {selectedPaths.size} 项
                  {visibleEntries.length > 0 && visibleSelectedCount !== selectedPaths.size
                    ? `（当前筛选显示 ${visibleSelectedCount} 项）`
                    : ''}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={batchDeleting}
                    onClick={() => setSelectedPaths(new Set())}
                    className="whitespace-nowrap rounded-[4px] bg-white/15 px-2.5 py-1 font-medium transition hover:bg-white/25 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
                  >
                    取消选择
                  </button>
                  <button
                    type="button"
                    disabled={batchDeleting}
                    onClick={() => void handleBatchDelete()}
                    className="inline-flex items-center gap-1 whitespace-nowrap rounded-[4px] bg-rose-500/95 px-2.5 py-1 font-medium transition hover:bg-rose-600 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
                  >
                    {batchDeleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                    {batchDeleting ? '删除中…' : '批量删除'}
                  </button>
                </div>
              </div>
            )}
            <div className="overflow-x-auto">
              <table className="w-full min-w-[740px] table-fixed text-left text-xs">
                <thead className="border-b border-[#DCE5F2] bg-[#F7FAFE] text-xs font-semibold text-slate-500">
                  <tr>
                    <th className="w-10 px-3 py-2.5 text-center">
                      <SpringCheck
                        ref={selectAllRef}
                        ariaLabel="全选当前列表"
                        checked={allVisibleSelected}
                        indeterminate={visibleSelectedCount > 0 && !allVisibleSelected}
                        disabled={visibleEntries.length === 0 || batchDeleting}
                        onChange={toggleSelectAll}
                      />
                    </th>
                    <th className="min-w-[220px] px-2 py-2.5">
                      <button
                        type="button"
                        onClick={() => toggleSort('name')}
                        className="inline-flex items-center gap-1 hover:text-slate-900"
                      >
                        名称 {renderSortIcon('name')}
                      </button>
                    </th>
                    <th className="w-24 px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort('size')}
                        className="inline-flex items-center gap-1 hover:text-slate-900"
                      >
                        大小 {renderSortIcon('size')}
                      </button>
                    </th>
                    <th className="hidden w-28 px-3 py-2.5 md:table-cell">权限</th>
                    <th className="hidden w-36 px-3 py-2.5 sm:table-cell">
                      <button
                        type="button"
                        onClick={() => toggleSort('modTime')}
                        className="inline-flex items-center gap-1 hover:text-slate-900"
                      >
                        修改时间 {renderSortIcon('modTime')}
                      </button>
                    </th>
                    <th className="w-[208px] px-4 py-2.5 text-right">操作</th>
                  </tr>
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
                        {query.trim() ? '当前目录下无匹配项' : '空目录 · 可拖入文件直接上传'}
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
                                <span className="font-mono-code hidden min-w-0 truncate text-[11px] text-slate-500 xl:inline">
                                  → {entry.linkTarget}
                                </span>
                              )}
                            </button>
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3 py-2 text-right text-[11px] text-slate-500">
                            {entry.isDir || entry.isLinkDir ? '—' : formatBytes(entry.size)}
                          </td>
                          <td
                            title={`八进制权限 ${entry.modeOctal}`}
                            className="font-mono-code hidden whitespace-nowrap px-3 py-2 text-[11px] text-slate-500 md:table-cell"
                          >
                            {entry.mode}
                          </td>
                          <td className="tabular-nums hidden whitespace-nowrap px-3 py-2 text-[11px] text-slate-500 sm:table-cell">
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
                                    className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-transparent px-2 text-[11px] font-medium text-[#2563EB] hover:border-blue-200 hover:bg-blue-50"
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

      {/* 底部状态条 + 上传进度 */}
      {uploads.length > 0 && (
        <div className="border-t border-[#DCE5F2] bg-white px-5 py-2">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            {uploads.map((u) => (
              <div
                key={u.id}
                className={`flex min-w-[200px] max-w-xs items-center gap-2 rounded-[6px] border px-2.5 py-1 ${
                  u.status === 'error'
                    ? 'border-rose-200 bg-rose-50 text-rose-700'
                    : u.status === 'done'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                      : 'border-blue-200 bg-blue-50 text-[#2563EB]'
                }`}
              >
                <span className="truncate font-medium">{u.name}</span>
                {u.status === 'uploading' && (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <div className="h-1.5 w-14 overflow-hidden rounded-full bg-blue-200">
                      <div className="h-full bg-[#2563EB] transition-all" style={{ width: `${u.percent}%` }} />
                    </div>
                    <span className="tabular-nums text-[11px]">{u.percent}%</span>
                  </div>
                )}
                {u.status === 'done' && <span className="shrink-0 text-[11px] font-semibold">已完成</span>}
                {u.status === 'error' && (
                  <span title={u.error} className="shrink-0 text-[11px] font-semibold">
                    失败
                  </span>
                )}
              </div>
            ))}
            <button
              type="button"
              onClick={() => setUploads((prev) => prev.filter((u) => u.status === 'uploading'))}
              className="ml-auto shrink-0 rounded-[4px] px-2 py-1 text-[11px] text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
            >
              清空记录
            </button>
          </div>
        </div>
      )}

      <footer className="flex h-7 shrink-0 items-center justify-between gap-3 border-t border-[#DCE5F2] bg-[#EFF5FC] px-4 text-[11px] text-slate-600">
        <span title={currentPath || undefined} className="font-mono-code min-w-0 truncate">
          {currentPath || '—'}
        </span>
        <span className="tabular-nums shrink-0 whitespace-nowrap">
          共 {visibleEntries.length} / {entries.length} 项 · 支持多选删除与拖拽上传
        </span>
      </footer>

      {/* 拖拽上传遮罩 */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-blue-600/10 p-8 backdrop-blur-[1px]">
          <div className="rounded-[8px] border-2 border-dashed border-[#2563EB] bg-white/95 px-10 py-8 text-center shadow-lg">
            <Upload className="mx-auto h-8 w-8 text-[#2563EB]" />
            <p className="mt-2 text-sm font-bold text-slate-900">松开鼠标上传至宿主机</p>
            <p className="font-mono-code mt-1 text-xs text-[#2563EB]">{currentPath}</p>
          </div>
        </div>
      )}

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
    </div>
  );
}
