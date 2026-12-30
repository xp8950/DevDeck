import type { UploadBatchProgress, UploadBatchSummary } from './uploadQueue.ts';

/** 全局后台文件传输状态；无任务或正常无错完成时置为 null，确保顶栏零常驻冗余。 */
export interface GlobalTransferState {
  id: number;
  serverId: string;
  serverName: string;
  label: string;
  targetDir: string;
  status: 'scanning' | 'running' | 'error';
  progress: UploadBatchProgress;
  summary?: UploadBatchSummary;
}

/** 远端同名文件冲突全局弹窗上下文。 */
export interface GlobalUploadConflictState {
  serverName: string;
  targetDir: string;
  relPath: string;
  remainingCount: number;
}

/** 传输落盘完成信号，用于触发当前正打开该目录的文件页自动刷新。 */
export interface TransferCompletedSignal {
  tick: number;
  serverId: string;
  targetDir: string;
}

export const EMPTY_UPLOAD_PROGRESS: UploadBatchProgress = {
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

/** 判断当前是否有正在执行或扫描中的传输任务。 */
export function isTransferActive(transfer: GlobalTransferState | null): boolean {
  return transfer !== null && (transfer.status === 'scanning' || transfer.status === 'running');
}

/** 判断顶栏是否需要渲染传输胶囊（仅进行中或存在未读失败明细时显示）。 */
export function shouldShowTransferCapsule(transfer: GlobalTransferState | null): boolean {
  return transfer !== null;
}

interface DragLeaveOverlayInput {
  dragDepth: number;
  dragOver: boolean;
  hasRelatedTarget: boolean;
  containsRelated: boolean;
  clientX: number;
  clientY: number;
  rect: { left: number; top: number; right: number; bottom: number };
}

/**
 * 计算文件页外部拖拽离开事件后的遮罩深度与可见态：
 * 兼顾 OLE 拖出窗口/Esc 取消（types 被清空、坐标归零或越界）与 Chromium 容器内跨子元素（relatedTarget 为 null 但坐标仍在容器内）。
 */
export function resolveDragLeaveOverlayState({
  dragDepth,
  dragOver,
  hasRelatedTarget,
  containsRelated,
  clientX,
  clientY,
  rect,
}: DragLeaveOverlayInput): { nextDepth: number; nextDragOver: boolean } {
  if (!dragOver && dragDepth <= 0) {
    return { nextDepth: 0, nextDragOver: false };
  }
  if (hasRelatedTarget) {
    if (!containsRelated) {
      return { nextDepth: 0, nextDragOver: false };
    }
    const nextDepth = Math.max(0, dragDepth - 1);
    return { nextDepth, nextDragOver: nextDepth > 0 };
  }
  const exitedBounds =
    (clientX <= 0 && clientY <= 0) ||
    clientX <= rect.left ||
    clientX >= rect.right ||
    clientY <= rect.top ||
    clientY >= rect.bottom;
  if (exitedBounds) {
    return { nextDepth: 0, nextDragOver: false };
  }
  const nextDepth = Math.max(0, dragDepth - 1);
  return { nextDepth, nextDragOver: nextDepth > 0 };
}

interface FinalizeTransferParams {
  id: number;
  serverId: string;
  serverName: string;
  label: string;
  targetDir: string;
  finalProgress: UploadBatchProgress;
  summary: UploadBatchSummary;
  singleFileRelPath?: string;
}

interface FinalizeTransferResult {
  nextTransfer: GlobalTransferState | null;
  toast: { ok: boolean; text: string };
  shouldRefreshDir: boolean;
}

/** 收敛一批上传结果：成功或取消均自动收起胶囊仅弹一次提示，存在失败项时保留供核查明细。 */
export function finalizeTransferBatch(params: FinalizeTransferParams): FinalizeTransferResult {
  const {
    id,
    serverId,
    serverName,
    label,
    targetDir,
    finalProgress,
    summary,
    singleFileRelPath,
  } = params;

  const totalWritten = summary.uploaded + summary.emptyDirsCreated;
  const shouldRefreshDir = totalWritten > 0;

  if (summary.cancelled) {
    const doneParts: string[] = [];
    if (summary.uploaded > 0) doneParts.push(`${summary.uploaded} 个文件`);
    if (summary.emptyDirsCreated > 0) doneParts.push(`${summary.emptyDirsCreated} 个空目录`);
    return {
      nextTransfer: null,
      shouldRefreshDir,
      toast: {
        ok: false,
        text:
          doneParts.length > 0
            ? `已取消上传（已完成 ${doneParts.join('、')}）`
            : '已取消上传',
      },
    };
  }

  if (summary.failed.length > 0) {
    const okParts: string[] = [];
    if (summary.uploaded > 0) okParts.push(`成功 ${summary.uploaded} 个文件`);
    if (summary.emptyDirsCreated > 0) okParts.push(`创建 ${summary.emptyDirsCreated} 个空目录`);
    const prefix = okParts.length > 0 ? `${okParts.join('，')}，` : '';
    return {
      nextTransfer: {
        id,
        serverId,
        serverName,
        label,
        targetDir,
        status: 'error',
        progress: {
          ...finalProgress,
          failedFiles: summary.failed.length,
          percent: 100,
        },
        summary,
      },
      shouldRefreshDir,
      toast: {
        ok: false,
        text: `上传完成：${prefix}失败 ${summary.failed.length}${
          summary.skipped > 0 ? `，跳过 ${summary.skipped}` : ''
        }`,
      },
    };
  }

  if (summary.uploaded === 0 && summary.emptyDirsCreated === 0 && summary.skipped > 0) {
    return {
      nextTransfer: null,
      shouldRefreshDir: false,
      toast: { ok: true, text: `已跳过 ${summary.skipped} 个已存在文件` },
    };
  }

  if (singleFileRelPath && summary.uploaded === 1 && summary.emptyDirsCreated === 0) {
    return {
      nextTransfer: null,
      shouldRefreshDir: true,
      toast: { ok: true, text: `已上传 ${singleFileRelPath}` },
    };
  }

  const parts: string[] = [];
  if (summary.uploaded > 0) parts.push(`成功 ${summary.uploaded} 个文件`);
  if (summary.emptyDirsCreated > 0) parts.push(`${summary.emptyDirsCreated} 个空目录`);
  if (summary.skipped > 0) parts.push(`跳过 ${summary.skipped} 个`);
  return {
    nextTransfer: null,
    shouldRefreshDir,
    toast: {
      ok: true,
      text: parts.length > 0 ? `已完成上传 ${label}（${parts.join('，')}）` : `已完成上传 ${label}`,
    },
  };
}
