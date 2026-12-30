import { useMemo, type FormEvent } from 'react';
import {
  ArrowUp,
  Bookmark,
  Check,
  Eye,
  EyeOff,
  FolderPlus,
  Home,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Upload,
  X,
} from 'lucide-react';
import type { FileBookmark } from '../../types';
import RefreshIconButton from '../RefreshIconButton';
import SearchInput from '../SearchInput';

const BOOKMARKS = [
  { label: '根目录', path: '/' },
  { label: '/app', path: '/app' },
  { label: '/opt', path: '/opt' },
  { label: '/var/log', path: '/var/log' },
  { label: '/etc', path: '/etc' },
];

interface FilesToolbarProps {
  currentPath: string;
  parentPath: string;
  homePath: string;
  loading: boolean;
  isUploading: boolean;
  editingPath: boolean;
  pathDraft: string;
  bookmarks: FileBookmark[];
  currentBookmark: FileBookmark | null;
  bookmarkBusy: boolean;
  query: string;
  showHidden: boolean;
  onNavigate: (target: string) => void;
  onPathDraftChange: (value: string) => void;
  onStartEditPath: () => void;
  onCancelEditPath: () => void;
  onPathSubmit: (e: FormEvent) => void;
  onTogglePinCurrent: () => void;
  onRemoveBookmark: (bm: FileBookmark) => void;
  onOpenMkdir: () => void;
  onOpenUpload: () => void;
  onRefresh: () => void;
  onQueryChange: (value: string) => void;
  onToggleShowHidden: () => void;
}

export default function FilesToolbar({
  currentPath,
  parentPath,
  homePath,
  loading,
  isUploading,
  editingPath,
  pathDraft,
  bookmarks,
  currentBookmark,
  bookmarkBusy,
  query,
  showHidden,
  onNavigate,
  onPathDraftChange,
  onStartEditPath,
  onCancelEditPath,
  onPathSubmit,
  onTogglePinCurrent,
  onRemoveBookmark,
  onOpenMkdir,
  onOpenUpload,
  onRefresh,
  onQueryChange,
  onToggleShowHidden,
}: FilesToolbarProps) {
  const breadcrumbs = useMemo(() => {
    if (!currentPath || currentPath === '/') return [];
    const parts = currentPath.split('/').filter(Boolean);
    return parts.map((name, idx) => ({
      name,
      path: '/' + parts.slice(0, idx + 1).join('/'),
    }));
  }, [currentPath]);

  return (
    /* 顶部控制区：行 1 专职路径导航与核心动作，行 2 放书签与过滤，统一 32px 控件高度与 12px 字号 */
    <div className="space-y-2 border-b border-line bg-surface px-5 py-2.5">
      {/* 行 1：导航按钮 + 全宽面包屑路径条 + 核心操作按钮 */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={!parentPath || loading}
            onClick={() => parentPath && onNavigate(parentPath)}
            title="返回上级目录"
            aria-label="返回上级目录"
            className="dv-btn-secondary h-8 w-8 px-0 text-fg-2"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => onNavigate(homePath || '~')}
            title={`回到用户主目录 (${homePath || '~'})`}
            aria-label="回到用户主目录"
            className="dv-btn-secondary h-8 w-8 px-0 text-fg-2"
          >
            <Home className="h-3.5 w-3.5" />
          </button>
        </div>

        {editingPath ? (
          <form onSubmit={onPathSubmit} className="flex min-w-[220px] flex-1 items-center gap-1.5">
            <input
              type="text"
              autoFocus
              value={pathDraft}
              onChange={(e) => onPathDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  onCancelEditPath();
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
              onClick={onCancelEditPath}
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
                onClick={() => onNavigate('/')}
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
                    onClick={() => onNavigate(seg.path)}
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
              onClick={onTogglePinCurrent}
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
              onClick={onStartEditPath}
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
            onClick={onOpenMkdir}
            className="dv-btn-secondary h-8 px-3"
          >
            <FolderPlus className="h-3.5 w-3.5 text-accent-fg" />
            新建文件夹
          </button>

          <button
            type="button"
            disabled={!currentPath || isUploading}
            onClick={onOpenUpload}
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
            onClick={onRefresh}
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
                onClick={() => onNavigate(bm.path)}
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
                  onClick={() => onNavigate(bm.path)}
                  title={bm.path}
                  className="font-mono-code inline-flex h-full items-center gap-1 pl-2.5 pr-1"
                >
                  <Pin className="h-3 w-3 shrink-0 text-accent-fg" />
                  <span className="max-w-[128px] truncate">{bm.label}</span>
                </button>
                <button
                  type="button"
                  disabled={bookmarkBusy}
                  onClick={() => onRemoveBookmark(bm)}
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
            onChange={onQueryChange}
            placeholder="过滤当前目录…"
            ariaLabel="过滤当前目录"
            className="w-36 sm:w-44"
          />

          <button
            type="button"
            aria-pressed={showHidden}
            onClick={onToggleShowHidden}
            title={showHidden ? '当前已显示以 . 开头的隐藏文件，点击隐藏' : '点击显示以 . 开头的隐藏文件'}
            className={`dv-btn-secondary h-7 px-2.5 text-xs ${showHidden ? 'dv-soft-accent-hover border-accent-border bg-accent-soft text-accent-fg' : 'text-fg-2'}`}
          >
            {showHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            <span>显示隐藏</span>
          </button>
        </div>
      </div>
    </div>
  );
}
