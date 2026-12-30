import { useEffect, useRef } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Download,
  File,
  FileArchive,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Link2,
  Loader2,
  Pencil,
  Trash2,
} from 'lucide-react';
import { api } from '../../api';
import { isExtractableArchiveName } from '../../files/archiveHelpers';
import { useVirtualRows } from '../../hooks/useVirtualRows';
import type { FileEntry, NotifyFn } from '../../types';
import { formatBytes, formatDateTime } from '../../utils';
import Badge from '../Badge';
import CopyIconButton from '../CopyIconButton';
import FolderIcon from '../fx/FolderIcon';
import LatticeLoader from '../fx/LatticeLoader';
import SpringCheck from '../fx/SpringCheck';
import TopProgressBar from '../fx/TopProgressBar';

export type SortKey = 'name' | 'size' | 'modTime';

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

interface FilesTableProps {
  serverId: string;
  currentPath: string;
  entriesCount: number;
  visibleEntries: FileEntry[];
  loading: boolean;
  query: string;
  showHidden: boolean;
  sortKey: SortKey;
  sortAsc: boolean;
  selectedPaths: Set<string>;
  selectedNames: string[];
  selectedBreakdown: string;
  visibleSelectedCount: number;
  allVisibleSelected: boolean;
  deletingPaths: Set<string>;
  batchDeleting: boolean;
  extractingPath: string | null;
  onToggleSort: (key: SortKey) => void;
  onToggleSelectAll: () => void;
  onToggleSelectRow: (entry: FileEntry, idx: number, shiftKey: boolean) => void;
  onClearSelection: () => void;
  onOpenCompress: () => void;
  onBatchDelete: () => void;
  onNavigate: (target: string) => void;
  onOpenEditor: (path: string) => void;
  onExtractArchive: (entry: FileEntry) => void;
  onOpenChmod: (entry: FileEntry) => void;
  onOpenRename: (entry: FileEntry) => void;
  onDelete: (entry: FileEntry) => void;
  onNotify: NotifyFn;
}

export default function FilesTable({
  serverId,
  currentPath,
  entriesCount,
  visibleEntries,
  loading,
  query,
  showHidden,
  sortKey,
  sortAsc,
  selectedPaths,
  selectedNames,
  selectedBreakdown,
  visibleSelectedCount,
  allVisibleSelected,
  deletingPaths,
  batchDeleting,
  extractingPath,
  onToggleSort,
  onToggleSelectAll,
  onToggleSelectRow,
  onClearSelection,
  onOpenCompress,
  onBatchDelete,
  onNavigate,
  onOpenEditor,
  onExtractArchive,
  onOpenChmod,
  onOpenRename,
  onDelete,
  onNotify,
}: FilesTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);

  const { startIndex, endIndex, topPad, bottomPad } = useVirtualRows(scrollRef, {
    count: visibleEntries.length,
    rowHeight: 45,
    overscan: 12,
    threshold: 80,
    resetKey: `${serverId}\0${currentPath}\0${query}\0${showHidden}`,
  });

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = visibleSelectedCount > 0 && !allVisibleSelected;
    }
  }, [visibleSelectedCount, allVisibleSelected]);

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) return <ArrowUpDown className="h-3 w-3 opacity-40" />;
    return sortAsc ? <ArrowUp className="h-3 w-3 text-accent-fg" /> : <ArrowDown className="h-3 w-3 text-accent-fg" />;
  };

  return (
    <div className="dv-card flex min-h-0 flex-col overflow-hidden bg-surface">
      {/* 批量勾选操作条置于表格上方，始终保留下方列排序表头 */}
      {selectedPaths.size > 0 && (
        <div className="dv-row-selected flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-accent-border px-3.5 py-2 text-xs text-fg">
          <div className="flex flex-wrap items-center gap-2" aria-live="polite">
            <Badge tone="accent" size="xs" mono>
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
                onClick={onToggleSelectAll}
                className="rounded-sm px-2 py-1 text-xs font-medium text-accent-fg transition hover:bg-accent-soft disabled:opacity-40"
              >
                全选当前列表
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
                  onClick={onOpenCompress}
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
              onClick={onClearSelection}
              className="dv-btn-secondary h-7 px-2.5 text-xs"
            >
              取消选择
            </button>
            <button
              type="button"
              disabled={batchDeleting}
              onClick={onBatchDelete}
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
        <TopProgressBar visible={loading && entriesCount > 0} ariaLabel="正在刷新目录" />
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
          <table className={`w-full min-w-[820px] table-fixed text-left text-xs transition-opacity duration-150 ${loading && entriesCount > 0 ? 'opacity-70' : ''}`}>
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
                    onChange={onToggleSelectAll}
                  />
                </th>
                <th className="px-2 py-2">
                  <button
                    type="button"
                    onClick={() => onToggleSort('name')}
                    className="inline-flex items-center gap-1 hover:text-fg"
                  >
                    名称 {renderSortIcon('name')}
                  </button>
                </th>
                <th className="px-3 py-2 text-right">
                  <button
                    type="button"
                    onClick={() => onToggleSort('size')}
                    className="inline-flex items-center gap-1 hover:text-fg"
                  >
                    大小 {renderSortIcon('size')}
                  </button>
                </th>
                <th className="px-3 py-2">权限</th>
                <th className="px-3 py-2">
                  <button
                    type="button"
                    onClick={() => onToggleSort('modTime')}
                    className="inline-flex items-center gap-1 hover:text-fg"
                  >
                    修改时间 {renderSortIcon('modTime')}
                  </button>
                </th>
                <th className="px-4 py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {loading && entriesCount === 0 ? (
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
                <>
                  {topPad > 0 && (
                    <tr aria-hidden="true" className="border-0" style={{ border: 0 }}>
                      <td colSpan={6} style={{ height: `${topPad}px`, padding: 0, border: 0 }} />
                    </tr>
                  )}
                  {visibleEntries.slice(startIndex, endIndex).map((entry, offset) => {
                    const idx = startIndex + offset;
                    const canEnter = entry.isDir || (entry.isSymlink && entry.isLinkDir);
                    const extractable = !canEnter && !entry.isSymlink && isExtractableArchiveName(entry.name);
                    const isExtracting = extractingPath === entry.path;
                    const checked = selectedPaths.has(entry.path);
                    const isDeleting = deletingPaths.has(entry.path);
                    return (
                      <tr
                        key={entry.path}
                        className={`group h-[45px] transition ${
                          checked ? 'dv-row-selected' : 'hover:bg-surface-2'
                        } ${isDeleting ? 'opacity-60' : ''}`}
                      >
                        <td
                          className="px-3 py-2 text-center select-none"
                          onMouseDown={(e) => {
                            if (e.shiftKey) e.preventDefault();
                          }}
                        >
                          <SpringCheck
                            ariaLabel={`选择 ${entry.name}`}
                            checked={checked}
                            disabled={batchDeleting || isDeleting}
                            onClick={(e) => onToggleSelectRow(entry, idx, e.shiftKey)}
                          />
                        </td>
                        <td className="px-2 py-2">
                          <button
                            type="button"
                            onClick={() => {
                              if (canEnter) {
                                onNavigate(entry.path);
                              } else if (extractable) {
                                onExtractArchive(entry);
                              } else {
                                onOpenEditor(entry.path);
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
                              <span className="font-mono-code hidden max-w-[50%] truncate text-xs text-fg-3 xl:inline">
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
                              onClick={() => onOpenChmod(entry)}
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
                        <td className="whitespace-nowrap px-4 py-1.5 text-right">
                          <div className="flex items-center justify-end gap-1">
                            {/* 槽位 1：主动作（查看 / 解压 / 占位），保证所有行右侧图标纵列对齐 */}
                            {!canEnter ? (
                              extractable ? (
                                <button
                                  type="button"
                                  disabled={extractingPath !== null || batchDeleting || isDeleting}
                                  onClick={() => onExtractArchive(entry)}
                                  title={`安全解压 ${entry.name} 到当前目录`}
                                  className="inline-flex h-7 min-w-[52px] items-center justify-center gap-1 rounded-sm border border-transparent px-2 text-xs font-medium text-warning-fg hover:border-warning-border hover:bg-warning-soft disabled:opacity-50"
                                >
                                  {isExtracting && <Loader2 className="h-3 w-3 animate-spin" />}
                                  {isExtracting ? '解压中' : '解压'}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => onOpenEditor(entry.path)}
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
                              onClick={() => onOpenRename(entry)}
                              title="重命名"
                              aria-label={`重命名 ${entry.name}`}
                              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-fg-3 hover:bg-sunken hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={batchDeleting || isDeleting}
                              onClick={() => onDelete(entry)}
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
                  })}
                  {bottomPad > 0 && (
                    <tr aria-hidden="true" className="border-0" style={{ border: 0 }}>
                      <td colSpan={6} style={{ height: `${bottomPad}px`, padding: 0, border: 0 }} />
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
