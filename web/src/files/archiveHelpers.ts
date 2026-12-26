const EXTRACTABLE_ARCHIVE_RE = /^.+\.(tar\.gz|tgz|tar|zip)$/i;

/**
 * 判断远端文件名是否为后端 ExtractRemoteArchive 支持直接安全解压的归档包（.zip / .tar.gz / .tgz / .tar）。
 */
export function isExtractableArchiveName(name: string): boolean {
  const trimmed = (name ?? '').trim();
  if (!trimmed || trimmed.startsWith('.')) {
    // 排除纯后缀空主干名（如 ".zip" / ".tar.gz"），允许如 ".hidden.tar.gz"
    const withoutLeadingDot = trimmed.slice(1);
    if (!withoutLeadingDot || /^(tar\.gz|tgz|tar|zip)$/i.test(withoutLeadingDot)) {
      return false;
    }
  }
  return EXTRACTABLE_ARCHIVE_RE.test(trimmed);
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function sanitizeArchiveStem(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/\.(tar\.gz|tgz|tar|zip)$/i, '')
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return stripped || 'backup';
}

/**
 * 根据当前目录与选中项名称生成推荐的备份归档文件名（默认 .tar.gz）。
 */
export function suggestBackupArchiveName(
  dirPath: string,
  selectedNames: readonly string[],
  now = new Date(),
): string {
  const ts = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  if (selectedNames.length === 1) {
    return `${sanitizeArchiveStem(selectedNames[0])}-backup-${ts}.tar.gz`;
  }
  const cleanDir = (dirPath ?? '').replace(/\/+$/, '');
  const dirBase = cleanDir ? cleanDir.slice(cleanDir.lastIndexOf('/') + 1) : 'root';
  return `${sanitizeArchiveStem(dirBase || 'root')}-backup-${ts}.tar.gz`;
}

/**
 * 校验并规范化用户输入的归档包文件名：拒绝路径穿越与斜杠，自动补齐 .tar.gz 后缀。
 */
export function normalizeBackupArchiveName(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return '';
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return '';
  if (/\.(tar\.gz|tgz)$/i.test(trimmed)) return trimmed;
  return `${trimmed}.tar.gz`;
}

export interface LocalSelectionSummary {
  count: number;
  fileCount: number;
  dirCount: number;
  fileBytes: number;
  label: string;
}

/**
 * 汇总本地多选列表中的文件与文件夹数量、顶层文件字节数与精简传输标题。
 */
export function summarizeLocalSelection(
  entries: readonly { path: string; name: string; size: number; isDir: boolean }[],
  selectedPaths: ReadonlySet<string>,
): LocalSelectionSummary {
  let count = 0;
  let fileCount = 0;
  let dirCount = 0;
  let fileBytes = 0;
  let firstName = '';
  let firstIsDir = false;

  for (const entry of entries) {
    if (!selectedPaths.has(entry.path)) continue;
    if (count === 0) {
      firstName = entry.name;
      firstIsDir = entry.isDir;
    }
    count++;
    if (entry.isDir) {
      dirCount++;
    } else {
      fileCount++;
      fileBytes += Math.max(0, entry.size);
    }
  }

  let label = '';
  if (count === 1) {
    label = firstIsDir ? `${firstName}/` : firstName;
  } else if (count > 1) {
    label = `${firstName} 等 ${count} 项`;
  }

  return { count, fileCount, dirCount, fileBytes, label };
}
