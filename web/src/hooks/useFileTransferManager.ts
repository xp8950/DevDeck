import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { LocalUploadStartPayload } from '../components/LocalUploadModal';
import {
  EMPTY_UPLOAD_PROGRESS,
  finalizeTransferBatch,
  isTransferActive,
  type GlobalTransferState,
  type GlobalUploadConflictState,
  type TransferCompletedSignal,
} from '../files/transferState';
import {
  collectFromEntries,
  collectInputFiles,
  runUploadBatch,
  type ConflictAction,
  type EntryLike,
  type UploadBatchProgress,
  type UploadBatchSummary,
  type UploadPayload,
} from '../files/uploadQueue';
import type { NotifyFn } from '../types';
import { errorMessage } from '../utils';

export interface StartDropUploadInput {
  serverId: string;
  serverName: string;
  remoteDir: string;
  entries: EntryLike[];
  fallbackFiles: File[];
}

/**
 * 顶层全局后台文件传输控制器，确保切换主视图或切换主机时传输不断流。
 */
export function useFileTransferManager(onNotify: NotifyFn) {
  const [transfer, setTransfer] = useState<GlobalTransferState | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [conflictDialog, setConflictDialog] = useState<GlobalUploadConflictState | null>(null);
  const [completedSignal, setCompletedSignal] = useState<TransferCompletedSignal | null>(null);

  const batchIdRef = useRef(0);
  const batchCtrlRef = useRef<AbortController | null>(null);
  const rafRef = useRef(0);
  const pendingProgressRef = useRef<UploadBatchProgress | null>(null);
  const conflictResolveRef = useRef<((action: ConflictAction) => void) | null>(null);
  const completedTickRef = useRef(0);
  const transferRef = useRef<GlobalTransferState | null>(null);
  const commitTransfer = useCallback(
    (
      next:
        | GlobalTransferState
        | null
        | ((prev: GlobalTransferState | null) => GlobalTransferState | null),
    ) => {
      const resolved = typeof next === 'function' ? next(transferRef.current) : next;
      transferRef.current = resolved;
      setTransfer(resolved);
    },
    [],
  );

  const isUploading = isTransferActive(transfer);

  const settleConflict = useCallback((action: ConflictAction) => {
    const resolver = conflictResolveRef.current;
    conflictResolveRef.current = null;
    setConflictDialog(null);
    if (action === 'cancel') {
      batchCtrlRef.current?.abort();
    }
    resolver?.(action);
  }, []);

  const disposeAll = useCallback(() => {
    batchIdRef.current++;
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    pendingProgressRef.current = null;
    if (batchCtrlRef.current) {
      batchCtrlRef.current.abort();
      batchCtrlRef.current = null;
    }
    const resolver = conflictResolveRef.current;
    conflictResolveRef.current = null;
    setConflictDialog(null);
    resolver?.('cancel');
  }, []);

  useEffect(() => disposeAll, [disposeAll]);

  const cancelTransfer = useCallback(() => {
    const cur = transferRef.current;
    if (!cur || !isTransferActive(cur)) return;
    if (cur.status === 'scanning') {
      disposeAll();
      commitTransfer(null);
      setPopoverOpen(false);
      onNotify(false, '已取消文件夹扫描');
      return;
    }
    batchCtrlRef.current?.abort();
    settleConflict('cancel');
  }, [disposeAll, commitTransfer, settleConflict, onNotify]);

  const dismissTransfer = useCallback(() => {
    if (isTransferActive(transferRef.current)) return;
    commitTransfer(null);
    setPopoverOpen(false);
  }, [commitTransfer]);

  const cancelForMissingServers = useCallback(
    (aliveIds: ReadonlySet<string>) => {
      const cur = transferRef.current;
      if (!cur || aliveIds.has(cur.serverId)) return;
      disposeAll();
      commitTransfer(null);
      setPopoverOpen(false);
    },
    [disposeAll, commitTransfer],
  );

  const emitCompletion = useCallback(
    (args: {
      batchId: number;
      serverId: string;
      serverName: string;
      label: string;
      targetDir: string;
      finalProgress: UploadBatchProgress;
      summary: UploadBatchSummary;
      singleFileRelPath?: string;
    }) => {
      const out = finalizeTransferBatch({
        id: args.batchId,
        serverId: args.serverId,
        serverName: args.serverName,
        label: args.label,
        targetDir: args.targetDir,
        finalProgress: args.finalProgress,
        summary: args.summary,
        singleFileRelPath: args.singleFileRelPath,
      });
      commitTransfer(out.nextTransfer);
      if (!out.nextTransfer) {
        setPopoverOpen(false);
      }
      if (out.shouldRefreshDir) {
        setCompletedSignal({
          tick: ++completedTickRef.current,
          serverId: args.serverId,
          targetDir: args.targetDir,
        });
      }
      onNotify(out.toast.ok, out.toast.text);
    },
    [commitTransfer, onNotify],
  );

  const runBrowserPayload = useCallback(
    async (
      payload: UploadPayload,
      serverId: string,
      serverName: string,
      targetDir: string,
      batchId: number,
    ) => {
      if (batchId !== batchIdRef.current) return;
      if (payload.files.length === 0 && payload.emptyDirs.length === 0) {
        if (payload.scanErrors.length > 0) {
          commitTransfer({
            id: batchId,
            serverId,
            serverName,
            label: payload.label,
            targetDir,
            status: 'error',
            progress: {
              ...EMPTY_UPLOAD_PROGRESS,
              failedFiles: payload.scanErrors.length,
              percent: 100,
            },
            summary: {
              uploaded: 0,
              skipped: 0,
              emptyDirsCreated: 0,
              failed: payload.scanErrors,
              cancelled: false,
            },
          });
          setPopoverOpen(true);
          onNotify(
            false,
            `扫描失败，${payload.scanErrors.length} 项无法读取：${payload.scanErrors[0].error}`,
          );
          return;
        }
        commitTransfer(null);
        setPopoverOpen(false);
        onNotify(false, '未检测到可上传的文件或文件夹');
        return;
      }

      const ctrl = new AbortController();
      batchCtrlRef.current = ctrl;

      const initialProgress: UploadBatchProgress = {
        ...EMPTY_UPLOAD_PROGRESS,
        totalFiles: payload.files.length,
        totalDirs: payload.emptyDirs.length,
        failedFiles: payload.scanErrors.length,
        totalBytes: payload.files.reduce((sum, item) => sum + Math.max(0, item.file.size), 0),
        currentPath:
          payload.files[0]?.relPath ?? (payload.emptyDirs[0] ? `${payload.emptyDirs[0]}/` : ''),
      };
      pendingProgressRef.current = initialProgress;
      commitTransfer({
        id: batchId,
        serverId,
        serverName,
        label: payload.label,
        targetDir,
        status: 'running',
        progress: initialProgress,
      });

      const flushProgress = (next: UploadBatchProgress) => {
        pendingProgressRef.current = next;
        if (rafRef.current) return;
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = 0;
          const latest = pendingProgressRef.current;
          if (!latest || batchId !== batchIdRef.current) return;
          commitTransfer((prev) => (prev && prev.id === batchId ? { ...prev, progress: latest } : prev));
        });
      };

      const summary = await runUploadBatch({
        files: payload.files,
        emptyDirs: payload.emptyDirs,
        initialFailures: payload.scanErrors,
        concurrency: 3,
        signal: ctrl.signal,
        ensureDir: async (relDir, batchSignal) => {
          await api.makeUploadDir(serverId, targetDir, relDir, batchSignal);
        },
        uploadOne: async (item, overwrite, onFileProgress, batchSignal) => {
          await api.uploadFile(
            serverId,
            targetDir,
            item.file,
            overwrite,
            (_pct, loaded, total) => onFileProgress(loaded, total),
            batchSignal,
            item.relPath,
          );
        },
        resolveConflict: (info) =>
          new Promise<ConflictAction>((resolve) => {
            if (ctrl.signal.aborted || batchId !== batchIdRef.current) {
              resolve('cancel');
              return;
            }
            conflictResolveRef.current = resolve;
            setConflictDialog({
              serverName,
              targetDir,
              relPath: info.relPath,
              remainingCount: info.remainingCount,
            });
          }),
        onProgress: flushProgress,
      });

      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      if (batchCtrlRef.current === ctrl) {
        batchCtrlRef.current = null;
      }
      if (batchId !== batchIdRef.current) return;

      emitCompletion({
        batchId,
        serverId,
        serverName,
        label: payload.label,
        targetDir,
        finalProgress: pendingProgressRef.current ?? initialProgress,
        summary,
        singleFileRelPath:
          payload.files.length === 1 && payload.emptyDirs.length === 0
            ? payload.files[0].relPath
            : undefined,
      });
    },
    [commitTransfer, emitCompletion, onNotify],
  );

  const startDropUpload = useCallback(
    async ({ serverId, serverName, remoteDir, entries, fallbackFiles }: StartDropUploadInput) => {
      if (isTransferActive(transferRef.current)) {
        onNotify(false, '当前已有上传任务正在进行，请等待完成或先取消');
        return;
      }
      if (entries.length === 0 && fallbackFiles.length === 0) return;

      const batchId = ++batchIdRef.current;
      setPopoverOpen(false);
      pendingProgressRef.current = null;
      if (entries.length > 0) {
        const scanCtrl = new AbortController();
        batchCtrlRef.current = scanCtrl;
        commitTransfer({
          id: batchId,
          serverId,
          serverName,
          label: '正在扫描文件夹…',
          targetDir: remoteDir,
          status: 'scanning',
          progress: EMPTY_UPLOAD_PROGRESS,
        });
        const payload = await collectFromEntries(entries, scanCtrl.signal);
        if (batchCtrlRef.current === scanCtrl) {
          batchCtrlRef.current = null;
        }
        if (scanCtrl.signal.aborted || batchId !== batchIdRef.current) return;
        await runBrowserPayload(payload, serverId, serverName, remoteDir, batchId);
        return;
      }

      await runBrowserPayload(
        collectInputFiles(fallbackFiles),
        serverId,
        serverName,
        remoteDir,
        batchId,
      );
    },
    [commitTransfer, onNotify, runBrowserPayload],
  );

  const startLocalUpload = useCallback(
    async (serverName: string, payload: LocalUploadStartPayload) => {
      if (isTransferActive(transferRef.current)) {
        onNotify(false, '当前已有上传任务正在进行，请等待完成或先取消');
        return;
      }
      const { serverId, remoteDir } = payload;
      const batchId = ++batchIdRef.current;
      setPopoverOpen(false);
      pendingProgressRef.current = null;
      const ctrl = new AbortController();
      batchCtrlRef.current = ctrl;

      const initialProgress: UploadBatchProgress = {
        ...EMPTY_UPLOAD_PROGRESS,
        totalFiles: payload.check.totalFiles,
        totalDirs: payload.check.totalDirs,
        totalBytes: payload.check.totalBytes,
      };
      pendingProgressRef.current = initialProgress;
      commitTransfer({
        id: batchId,
        serverId,
        serverName,
        label: payload.label,
        targetDir: remoteDir,
        status: 'running',
        progress: initialProgress,
      });

      const flushProgress = (next: UploadBatchProgress) => {
        pendingProgressRef.current = next;
        if (rafRef.current) return;
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = 0;
          const latest = pendingProgressRef.current;
          if (!latest || batchId !== batchIdRef.current) return;
          commitTransfer((prev) => (prev && prev.id === batchId ? { ...prev, progress: latest } : prev));
        });
      };

      let summary: UploadBatchSummary;
      try {
        const done = await api.uploadLocalPathsStream(
          serverId,
          {
            remoteDir,
            localPaths: payload.localPaths,
            conflictPolicy: payload.conflictPolicy,
          },
          {
            signal: ctrl.signal,
            onProgress: (p) => flushProgress({ ...p, failedFiles: 0 }),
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
        if (rafRef.current) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = 0;
        }
        if (batchCtrlRef.current === ctrl) {
          batchCtrlRef.current = null;
        }
      }

      if (batchId !== batchIdRef.current) return;

      emitCompletion({
        batchId,
        serverId,
        serverName,
        label: payload.label,
        targetDir: remoteDir,
        finalProgress: pendingProgressRef.current ?? initialProgress,
        summary,
      });
    },
    [commitTransfer, emitCompletion, onNotify],
  );

  return {
    transfer,
    isUploading,
    popoverOpen,
    setPopoverOpen,
    conflictDialog,
    completedSignal,
    startDropUpload,
    startLocalUpload,
    cancelTransfer,
    dismissTransfer,
    settleConflict,
    cancelForMissingServers,
  };
}
