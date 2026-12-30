import { useRef } from 'react';
import { AlertTriangle, FolderOpen, Loader2, Upload, X } from 'lucide-react';
import {
  shouldShowTransferCapsule,
  type GlobalTransferState,
} from '../files/transferState';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { formatBytes } from '../utils';

interface Props {
  transfer: GlobalTransferState | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCancel: () => void;
  onDismiss: () => void;
  onJumpToTarget: (serverId: string, targetDir: string) => void;
}

/**
 * 顶栏后台文件传输极简胶囊：空闲时完全不渲染，仅在传输进行中或存在未读失败时按需浮现。
 */
export default function HeaderTransferPopover({
  transfer,
  open,
  onOpenChange,
  onCancel,
  onDismiss,
  onJumpToTarget,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);

  useClickOutside(wrapRef, open, () => onOpenChange(false));
  useEscapeKey(open, () => onOpenChange(false));

  if (!shouldShowTransferCapsule(transfer) || !transfer) {
    return null;
  }

  const isError = transfer.status === 'error';
  const isScanning = transfer.status === 'scanning';
  const failedList = transfer.summary?.failed ?? [];
  const pct = Math.max(0, Math.min(100, transfer.progress.percent));

  return (
    <div ref={wrapRef} data-no-drag className="relative shrink-0">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => onOpenChange(!open)}
        title={
          isError
            ? `上传存在 ${failedList.length} 项失败，点击查看`
            : `后台上传中：${transfer.label} → ${transfer.targetDir}`
        }
        className={`relative inline-flex h-8 items-center gap-1.5 overflow-hidden rounded-md border px-2.5 text-xs font-medium transition ${
          isError
            ? 'border-danger-border bg-danger-soft text-danger-fg'
            : 'border-accent-border bg-accent-soft text-accent-fg'
        }`}
      >
        {isError ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        )}
        <span className="font-mono-code tabular-nums leading-none">
          {isError
            ? `失败 ${failedList.length}`
            : isScanning
              ? '扫描中'
              : `↑ ${pct}%`}
        </span>
        {!isError && !isScanning && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-accent/20"
          >
            <span
              className="block h-full bg-accent transition-[width] duration-150"
              style={{ width: `${Math.max(4, pct)}%` }}
            />
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="后台文件传输状态"
          className="dv-rise-in absolute right-0 top-full z-40 mt-1.5 w-80 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
        >
          <div className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 px-3 py-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-semibold text-fg">
              <Upload className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
              <span className="truncate">{transfer.label}</span>
            </span>
            {isError ? (
              <button
                type="button"
                aria-label="关闭失败记录"
                onClick={onDismiss}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-fg-3 hover:bg-surface hover:text-fg"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onCancel}
                className="shrink-0 rounded-sm px-2 py-0.5 text-xs font-medium text-danger-fg transition hover:bg-danger-soft"
              >
                取消
              </button>
            )}
          </div>

          <div className="space-y-2 p-3 text-xs">
            <button
              type="button"
              onClick={() => onJumpToTarget(transfer.serverId, transfer.targetDir)}
              title="跳转到目标远端目录"
              className="flex w-full items-center gap-1.5 rounded-sm bg-surface-2 px-2 py-1 text-left text-fg-2 transition hover:text-accent-fg"
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
              <span className="font-mono-code min-w-0 flex-1 truncate">
                {transfer.serverName}:{transfer.targetDir}
              </span>
            </button>

            {isError ? (
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-danger-border bg-danger-soft/40 p-2 text-danger-fg">
                {failedList.map((f, idx) => (
                  <div key={`${f.relPath}-${idx}`} className="space-y-0.5">
                    <div className="font-mono-code truncate font-medium" title={f.relPath}>
                      {f.relPath}
                    </div>
                    <div className="truncate text-caption opacity-90" title={f.error}>
                      {f.error}
                    </div>
                  </div>
                ))}
              </div>
            ) : isScanning ? (
              <div className="text-fg-3">正在扫描文件夹目录结构…</div>
            ) : (
              <>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-sunken">
                  <div
                    className="h-full rounded-full bg-accent transition-[width] duration-150"
                    style={{ width: `${Math.max(3, pct)}%` }}
                  />
                </div>
                <div className="font-mono-code tabular-nums flex items-center justify-between gap-2 text-fg-2">
                  <span>
                    {transfer.progress.totalFiles === 0 && transfer.progress.totalDirs > 0
                      ? `${transfer.progress.doneDirs}/${transfer.progress.totalDirs} 目录`
                      : `${transfer.progress.doneFiles}/${transfer.progress.totalFiles} 项`}
                  </span>
                  {transfer.progress.totalBytes > 0 && (
                    <span className="text-fg-3">
                      {formatBytes(transfer.progress.loadedBytes)} /{' '}
                      {formatBytes(transfer.progress.totalBytes)}
                    </span>
                  )}
                </div>
                {transfer.progress.currentPath && (
                  <div
                    title={transfer.progress.currentPath}
                    className="font-mono-code truncate text-caption text-fg-3"
                  >
                    {transfer.progress.currentPath}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
