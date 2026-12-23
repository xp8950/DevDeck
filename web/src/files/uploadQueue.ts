export interface UploadFileItem {
  relPath: string;
  file: File;
}

export interface UploadFailure {
  relPath: string;
  error: string;
}

export interface UploadPayload {
  files: UploadFileItem[];
  emptyDirs: string[];
  scanErrors: UploadFailure[];
  label: string;
}

export interface EntryReaderLike {
  readEntries: (
    success: (entries: EntryLike[]) => void,
    error?: (err: unknown) => void,
  ) => void;
}

export interface EntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => EntryReaderLike;
}

export type ConflictAction =
  | 'overwrite_one'
  | 'skip_one'
  | 'overwrite_all'
  | 'skip_all'
  | 'cancel';

export interface UploadConflictInfo {
  relPath: string;
  remainingCount: number;
}

export interface UploadBatchProgress {
  totalFiles: number;
  doneFiles: number;
  totalDirs: number;
  doneDirs: number;
  uploadedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  totalBytes: number;
  loadedBytes: number;
  percent: number;
  currentPath: string;
}

export interface UploadBatchSummary {
  uploaded: number;
  skipped: number;
  emptyDirsCreated: number;
  failed: UploadFailure[];
  cancelled: boolean;
}

const MAX_TRAVERSAL_DEPTH = 32;

/** 归一化上传相对路径为干净的 POSIX 格式，保留文件名合法空格，拒绝控制字符与 .. 越界。 */
export function normalizeUploadRelPath(raw: string): string | null {
  if (!raw || /[\x00\r\n]/.test(raw)) return null;
  let cleaned = raw.replace(/\\/g, '/');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  cleaned = cleaned.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned) return null;
  const parts = cleaned.split('/');
  if (parts.length > MAX_TRAVERSAL_DEPTH) return null;
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return null;
  }
  return parts.join('/');
}

function deriveBatchLabel(files: UploadFileItem[], emptyDirs: string[]): string {
  const allPaths = [...files.map((f) => f.relPath), ...emptyDirs];
  if (allPaths.length === 0) return '上传任务';
  if (files.length === 1 && emptyDirs.length === 0 && !files[0].relPath.includes('/')) {
    return files[0].relPath;
  }
  const topRoots = new Set<string>();
  let hasNested = false;
  for (const p of allPaths) {
    const slash = p.indexOf('/');
    if (slash > 0) {
      hasNested = true;
      topRoots.add(p.slice(0, slash));
    } else {
      topRoots.add(p);
    }
  }
  if (topRoots.size === 1) {
    const only = Array.from(topRoots)[0];
    return hasNested || emptyDirs.includes(only) ? `${only}/` : only;
  }
  if (files.length === 0) {
    return `${emptyDirs.length} 个空文件夹`;
  }
  if (emptyDirs.length > 0) {
    return `${files.length} 个文件 · ${emptyDirs.length} 个空目录`;
  }
  return `${files.length} 个文件`;
}

/** 从 <input type="file"> 或 <input webkitdirectory> 的 FileList 构建去重后的上传载荷。 */
export function collectInputFiles(fileList: FileList | File[]): UploadPayload {
  const files: UploadFileItem[] = [];
  const seen = new Set<string>();
  const scanErrors: UploadFailure[] = [];
  for (const file of Array.from(fileList)) {
    const rawRel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const relPath = normalizeUploadRelPath(rawRel);
    if (!relPath) {
      scanErrors.push({ relPath: rawRel || '(未知文件)', error: '路径格式不合法或层级过深，已跳过' });
      continue;
    }
    if (seen.has(relPath)) continue;
    seen.add(relPath);
    files.push({ relPath, file });
  }
  return {
    files,
    emptyDirs: [],
    scanErrors,
    label: deriveBatchLabel(files, []),
  };
}

/**
 * 必须在 drop 事件同步阶段调用：Chromium 在事件回调让出微任务后会立即清空 dataTransfer.items。
 */
export function captureDroppedEntries(dataTransfer: DataTransfer): {
  entries: EntryLike[];
  fallbackFiles: File[];
} {
  const entries: EntryLike[] = [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== 'file') continue;
      const getter = (
        item as DataTransferItem & { webkitGetAsEntry?: () => EntryLike | null }
      ).webkitGetAsEntry;
      if (typeof getter === 'function') {
        const entry = getter.call(item);
        if (entry) entries.push(entry);
      }
    }
  }
  const fallbackFiles = dataTransfer.files ? Array.from(dataTransfer.files) : [];
  return { entries, fallbackFiles };
}

async function readAllDirectoryEntries(
  reader: EntryReaderLike,
  signal?: AbortSignal,
): Promise<EntryLike[]> {
  const all: EntryLike[] = [];
  // Chromium 单次 readEntries 最多返回 100 条，必须循环读取直至返回空数组。
  while (true) {
    if (signal?.aborted) break;
    const batch = await new Promise<EntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

function readFileEntry(entry: EntryLike): Promise<File> {
  return new Promise<File>((resolve, reject) => {
    if (!entry.file) {
      reject(new Error(`无法读取文件 ${entry.name}`));
      return;
    }
    entry.file(resolve, reject);
  });
}

/** 递归展开拖拽传入的 FileSystemEntry 列表，支持中止信号并收集扫描异常。 */
export async function collectFromEntries(
  entries: EntryLike[],
  signal?: AbortSignal,
): Promise<UploadPayload> {
  const files: UploadFileItem[] = [];
  const emptyDirs: string[] = [];
  const scanErrors: UploadFailure[] = [];
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();

  const walk = async (entry: EntryLike, prefix: string, depth: number): Promise<void> => {
    if (signal?.aborted) return;
    const rawRel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (depth >= MAX_TRAVERSAL_DEPTH) {
      scanErrors.push({ relPath: rawRel, error: `目录层级超过 ${MAX_TRAVERSAL_DEPTH} 层限制，已跳过` });
      return;
    }
    const rel = normalizeUploadRelPath(rawRel);
    if (!rel) {
      scanErrors.push({ relPath: rawRel, error: '文件名或路径格式不合法，已跳过' });
      return;
    }

    if (entry.isFile) {
      if (seenFiles.has(rel)) return;
      try {
        const f = await readFileEntry(entry);
        if (signal?.aborted) return;
        seenFiles.add(rel);
        files.push({ relPath: rel, file: f });
      } catch (err) {
        scanErrors.push({ relPath: rel, error: errorMessage(err, '本地文件读取失败') });
      }
      return;
    }
    if (entry.isDirectory && entry.createReader) {
      const reader = entry.createReader();
      let children: EntryLike[] = [];
      try {
        children = await readAllDirectoryEntries(reader, signal);
      } catch (err) {
        scanErrors.push({ relPath: `${rel}/`, error: errorMessage(err, '读取本地目录失败') });
        return;
      }
      if (signal?.aborted) return;
      if (children.length === 0) {
        if (!seenDirs.has(rel)) {
          seenDirs.add(rel);
          emptyDirs.push(rel);
        }
        return;
      }
      for (const child of children) {
        if (signal?.aborted) return;
        await walk(child, rel, depth + 1);
      }
    }
  };

  for (const entry of entries) {
    if (signal?.aborted) break;
    await walk(entry, '', 0);
  }

  return {
    files,
    emptyDirs,
    scanErrors,
    label: deriveBatchLabel(files, emptyDirs),
  };
}

function isConflictError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 409;
}

function isAbortError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; name?: unknown };
  return e.code === 'aborted' || e.name === 'AbortError';
}

function errorMessage(err: unknown, fallback = '上传失败'): string {
  if (err instanceof Error && err.message) {
    if (err.message === 'Failed to fetch') {
      return '无法连接到本地服务，请确认 DevDeck 后台仍在运行';
    }
    return err.message;
  }
  if (typeof err === 'string' && err) return err;
  return fallback;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, onAbortValue: T): Promise<T> {
  if (signal.aborted) return Promise.resolve(onAbortValue);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => resolve(onAbortValue);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export interface RunUploadBatchOptions {
  files: UploadFileItem[];
  emptyDirs: string[];
  initialFailures?: UploadFailure[];
  concurrency?: number;
  signal?: AbortSignal;
  ensureDir?: (relDir: string, signal: AbortSignal) => Promise<void>;
  uploadOne: (
    item: UploadFileItem,
    overwrite: boolean,
    onFileProgress: (loaded: number, total: number) => void,
    signal: AbortSignal,
  ) => Promise<void>;
  resolveConflict: (info: UploadConflictInfo) => Promise<ConflictAction>;
  onProgress?: (progress: UploadBatchProgress) => void;
}

/**
 * 以有界并发执行批量文件与文件夹上传：
 * - 内部维护统一 batchCtrl，冲突选择 cancel 或外部 signal 中止时立即中断所有在途 Worker
 * - 并发 409 通过冲突互斥锁串行排队，支持全部覆盖 / 全部跳过 / 单项处理
 * - 分别统计文件失败数与目录失败数，保证进度与剩余件数准确
 */
export async function runUploadBatch(opts: RunUploadBatchOptions): Promise<UploadBatchSummary> {
  const {
    files,
    emptyDirs,
    initialFailures = [],
    concurrency = 4,
    signal: externalSignal,
    ensureDir,
    uploadOne,
    resolveConflict,
    onProgress,
  } = opts;

  const batchCtrl = new AbortController();
  const onExternalAbort = () => batchCtrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      batchCtrl.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const totalFiles = files.length;
  const totalDirs = emptyDirs.length;
  const totalBytes = files.reduce((sum, item) => sum + Math.max(0, item.file.size), 0);
  const loadedByIndex = new Float64Array(totalFiles);

  let uploaded = 0;
  let skipped = 0;
  let fileFailedCount = 0;
  let approvedOverwritesInFlight = 0;
  let emptyDirsCreated = 0;
  let dirFailedCount = 0;
  let cancelled = batchCtrl.signal.aborted;
  const failed: UploadFailure[] = [...initialFailures];
  let currentPath = files[0]?.relPath ?? (emptyDirs[0] ? `${emptyDirs[0]}/` : '');

  type BatchPolicy = 'ask' | 'overwrite_all' | 'skip_all' | 'cancel';
  let policy: BatchPolicy = cancelled ? 'cancel' : 'ask';
  let conflictGate: Promise<void> = Promise.resolve();

  const emitProgress = () => {
    if (!onProgress) return;
    const doneFiles = uploaded + skipped + fileFailedCount;
    const doneDirs = emptyDirsCreated + dirFailedCount;
    let loadedBytes = 0;
    for (let i = 0; i < loadedByIndex.length; i++) {
      loadedBytes += loadedByIndex[i];
    }
    let percent = 0;
    if (totalBytes > 0) {
      percent = Math.min(100, Math.round((loadedBytes / totalBytes) * 100));
    } else if (totalFiles > 0) {
      percent = Math.min(100, Math.round((doneFiles / totalFiles) * 100));
    } else if (totalDirs > 0) {
      percent = Math.min(100, Math.round((doneDirs / totalDirs) * 100));
    } else {
      percent = 100;
    }
    onProgress({
      totalFiles,
      doneFiles,
      totalDirs,
      doneDirs,
      uploadedFiles: uploaded,
      skippedFiles: skipped,
      failedFiles: fileFailedCount + dirFailedCount + initialFailures.length,
      totalBytes,
      loadedBytes: Math.min(totalBytes, Math.round(loadedBytes)),
      percent,
      currentPath,
    });
  };

  try {
    emitProgress();

    // 1. 优先创建拖拽产生的空文件夹（调用后端安全 MakeUploadDir，不盲吞 409）。
    if (ensureDir && emptyDirs.length > 0 && !cancelled) {
      for (const relDir of emptyDirs) {
        if (batchCtrl.signal.aborted || cancelled) {
          cancelled = true;
          break;
        }
        currentPath = `${relDir}/`;
        emitProgress();
        try {
          await ensureDir(relDir, batchCtrl.signal);
          emptyDirsCreated++;
          emitProgress();
        } catch (err) {
          if (isAbortError(err) || batchCtrl.signal.aborted) {
            cancelled = true;
            break;
          }
          dirFailedCount++;
          failed.push({ relPath: `${relDir}/`, error: errorMessage(err, '创建目录失败') });
          emitProgress();
        }
      }
    }

    // 2. 并发池上传所有文件，冲突弹窗串行排队；选择取消时立即 abort 所有在途 Worker。
    const askConflictSerialized = async (relPath: string): Promise<'overwrite' | 'skip' | 'cancel'> => {
      let release!: () => void;
      const prev = conflictGate;
      conflictGate = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        if (batchCtrl.signal.aborted || cancelled || policy === 'cancel') return 'cancel';
        if (policy === 'overwrite_all') return 'overwrite';
        if (policy === 'skip_all') return 'skip';

        const remainingCount = Math.max(
          0,
          totalFiles - (uploaded + skipped + fileFailedCount + approvedOverwritesInFlight) - 1,
        );
        const choice = await raceWithAbort(
          resolveConflict({ relPath, remainingCount }),
          batchCtrl.signal,
          'cancel' as ConflictAction,
        );
        if (batchCtrl.signal.aborted) {
          cancelled = true;
          policy = 'cancel';
          return 'cancel';
        }
        switch (choice) {
          case 'overwrite_all':
            policy = 'overwrite_all';
            approvedOverwritesInFlight++;
            return 'overwrite';
          case 'skip_all':
            policy = 'skip_all';
            return 'skip';
          case 'overwrite_one':
            approvedOverwritesInFlight++;
            return 'overwrite';
          case 'skip_one':
            return 'skip';
          case 'cancel':
          default:
            cancelled = true;
            policy = 'cancel';
            batchCtrl.abort();
            return 'cancel';
        }
      } finally {
        release();
      }
    };

    let cursor = 0;
    const workerCount = Math.max(1, Math.min(concurrency, totalFiles));

    const runWorker = async () => {
      while (true) {
        if (batchCtrl.signal.aborted || cancelled || policy === 'cancel') {
          cancelled = true;
          return;
        }
        const idx = cursor++;
        if (idx >= totalFiles) return;
        const item = files[idx];
        currentPath = item.relPath;
        emitProgress();

        const attemptUpload = async (overwrite: boolean, countedApproved = false): Promise<void> => {
          loadedByIndex[idx] = 0;
          try {
            await uploadOne(
              item,
              overwrite,
              (loaded, total) => {
                const cap = total > 0 ? total : item.file.size;
                loadedByIndex[idx] = Math.min(item.file.size, Math.max(0, Math.min(loaded, cap)));
                currentPath = item.relPath;
                emitProgress();
              },
              batchCtrl.signal,
            );
            if (countedApproved) approvedOverwritesInFlight = Math.max(0, approvedOverwritesInFlight - 1);
            loadedByIndex[idx] = item.file.size;
            uploaded++;
            emitProgress();
          } catch (err) {
            if (countedApproved) approvedOverwritesInFlight = Math.max(0, approvedOverwritesInFlight - 1);
            if (batchCtrl.signal.aborted || isAbortError(err)) {
              cancelled = true;
              policy = 'cancel';
              return;
            }
            if (isConflictError(err) && !overwrite) {
              const decision = await askConflictSerialized(item.relPath);
              if (decision === 'overwrite') {
                await attemptUpload(true, true);
                return;
              }
              if (decision === 'skip') {
                loadedByIndex[idx] = item.file.size;
                skipped++;
                emitProgress();
                return;
              }
              cancelled = true;
              return;
            }
            loadedByIndex[idx] = item.file.size;
            fileFailedCount++;
            failed.push({ relPath: item.relPath, error: errorMessage(err, '上传失败') });
            emitProgress();
          }
        };

        await attemptUpload(policy === 'overwrite_all');
      }
    };

    if (totalFiles > 0 && !cancelled) {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    }

    return {
      uploaded,
      skipped,
      emptyDirsCreated,
      failed,
      cancelled,
    };
  } finally {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
