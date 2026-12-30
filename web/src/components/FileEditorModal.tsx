import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, FileCode2, FileWarning, Loader2, Save, ShieldCheck } from 'lucide-react';
import { isAbortError } from '../aiStream';
import { api } from '../api';
import type { ConfirmFn, FileReadResult, NotifyFn } from '../types';
import { errorMessage, formatBytes, formatDateTime } from '../utils';
import Badge from './Badge';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import SpringCheck from './fx/SpringCheck';

const MAX_EDIT_BYTES = 2 * 1024 * 1024;
const utf8Encoder = new TextEncoder();

interface Props {
  open: boolean;
  serverId: string;
  filePath: string | null;
  onClose: () => void;
  onSaved: () => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

export default function FileEditorModal({
  open,
  serverId,
  filePath,
  onClose,
  onSaved,
  onNotify,
  onConfirm,
}: Props) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [meta, setMeta] = useState<FileReadResult | null>(null);
  const [draft, setDraft] = useState('');
  const [backup, setBackup] = useState(true);

  const confirmingRef = useRef(false);
  const activeKeyRef = useRef('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeKeyRef.current = open && filePath ? `${serverId}:${filePath}` : '';
    if (!open || !filePath) {
      setLoading(false);
      setMeta(null);
      setDraft('');
      setLoadError('');
      setSaveError('');
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setLoadError('');
    setSaveError('');
    setMeta(null);
    setDraft('');
    setBackup(true);
    api
      .readFile(serverId, filePath, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setMeta(res);
        setDraft(res.content);
      })
      .catch((e) => {
        if (ctrl.signal.aborted || isAbortError(e)) return;
        setLoadError(errorMessage(e, '读取远端文件失败'));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => {
      ctrl.abort();
      setLoading(false);
    };
  }, [open, serverId, filePath]);

  const dirty = useMemo(() => {
    if (!meta || !meta.writable) return false;
    return draft !== meta.content;
  }, [meta, draft]);

  const lineCount = useMemo(() => {
    if (!draft) return 0;
    return draft.split('\n').length;
  }, [draft]);

  const fileName = useMemo(() => {
    if (!filePath) return '';
    const idx = filePath.lastIndexOf('/');
    return idx >= 0 ? filePath.slice(idx + 1) : filePath;
  }, [filePath]);

  const handleRequestClose = useCallback(async () => {
    if (saving || confirmingRef.current) return;
    if (dirty) {
      confirmingRef.current = true;
      let ok = false;
      try {
        ok = await onConfirm('放弃未保存修改', `文件「${fileName}」存在未保存的改动，确定关闭并放弃吗？`, {
          confirmLabel: '放弃并关闭',
          danger: true,
        });
      } finally {
        confirmingRef.current = false;
      }
      if (!ok) return;
    }
    onClose();
  }, [saving, dirty, fileName, onConfirm, onClose]);

  const handleSave = useCallback(async () => {
    if (!meta || !meta.writable || !filePath || !dirty || saving || confirmingRef.current) return;
    const byteLen = utf8Encoder.encode(draft).length;
    if (byteLen > MAX_EDIT_BYTES) {
      setSaveError(`保存内容已达 ${formatBytes(byteLen)}，超过在线保存 2 MiB 上限，请精简后重试或改用本地编辑上传。`);
      return;
    }
    const targetKey = `${serverId}:${filePath}`;
    confirmingRef.current = true;
    let ok = false;
    try {
      ok = await onConfirm(
        '保存远端文件',
        backup
          ? `确定覆盖保存「${filePath}」吗？保存前将自动生成 ${fileName}.bak 备份。`
          : `确定直接覆盖保存「${filePath}」吗？（未勾选 .bak 备份）`,
        { confirmLabel: '确认保存' },
      );
    } finally {
      confirmingRef.current = false;
    }
    if (!ok || !mountedRef.current || activeKeyRef.current !== targetKey) return;
    setSaving(true);
    setSaveError('');
    try {
      const res = await api.writeFile(serverId, { path: filePath, content: draft, backup });
      if (!mountedRef.current || activeKeyRef.current !== targetKey) return;
      setMeta((cur) => (cur ? { ...cur, content: draft, size: res.size, modTime: res.modTime } : cur));
      onNotify(true, res.backupPath ? `已保存并备份至 ${res.backupPath}` : `已保存 ${fileName}`);
      onSaved();
    } catch (e) {
      if (!mountedRef.current || activeKeyRef.current !== targetKey) return;
      setSaveError(errorMessage(e, '保存文件失败'));
    } finally {
      if (mountedRef.current && activeKeyRef.current === targetKey) setSaving(false);
    }
  }, [meta, filePath, dirty, saving, backup, fileName, serverId, draft, onConfirm, onNotify, onSaved]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (confirmingRef.current || document.querySelector('[role="alertdialog"]')) return;
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, handleSave]);

  const downloadHref = filePath ? api.fileDownloadUrl(serverId, filePath) : '#';

  return (
    <Modal
      open={open}
      title={fileName || '查看文件'}
      subtitle={filePath ?? undefined}
      icon={<FileCode2 className="h-4 w-4" />}
      maxWidthClass="max-w-5xl"
      closeLabel="关闭文件编辑器"
      closeDisabled={saving}
      onClose={() => void handleRequestClose()}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-fg-3">
            <Loader2 className="h-4 w-4 animate-spin text-accent-fg" />
            <span>正在从宿主机读取文件…</span>
          </div>
        ) : loadError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
            <div className="w-full max-w-lg">
              <InlineAlert message={loadError} />
            </div>
          </div>
        ) : meta?.isBinary ? (
          <div className="dv-grid-bg font-ui-sans flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="dv-card w-full max-w-md px-7 py-7">
              <div className="mx-auto mb-3.5 flex h-11 w-11 items-center justify-center rounded-lg border border-warning-border bg-warning-soft text-warning-fg">
                <FileWarning className="h-5 w-5" />
              </div>
              <p className="text-base font-semibold tracking-tight text-fg">检测到二进制文件</p>
              <p className="mt-1.5 text-xs leading-relaxed text-fg-3">
                文件大小 {formatBytes(meta.size)}，包含非文本字节，暂不支持在线编辑。请直接下载到本地查看。
              </p>
              <a href={downloadHref} download={fileName} className="dv-btn-primary mt-5">
                <Download className="h-3.5 w-3.5" />
                下载完整文件
              </a>
            </div>
          </div>
        ) : meta ? (
          <>
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface-2 px-5 py-2 text-xs text-fg-2">
              <span className="font-mono-code rounded-sm border border-line bg-surface px-1.5 py-0.5 font-semibold text-fg-2">
                {meta.mode} ({meta.modeOctal})
              </span>
              <span className="tabular-nums">{formatBytes(meta.size)}</span>
              <span className="text-fg-3">·</span>
              <span className="tabular-nums">{lineCount} 行</span>
              <span className="text-fg-3">·</span>
              <span>更新于 {formatDateTime(meta.modTime)}</span>
              {dirty && (
                <Badge tone="warning" className="ml-1">
                  未保存
                </Badge>
              )}
              {meta.truncated && (
                <Badge tone="warning" className="ml-auto">
                  超过 2 MiB，仅只读展示前 2 MiB 内容（已禁存防截断）
                </Badge>
              )}
            </div>

            {saveError && (
              <div className="shrink-0 border-b border-danger-border bg-surface px-5 py-2.5">
                <InlineAlert message={saveError} mono={false} />
              </div>
            )}

            <textarea
              aria-label="文件内容编辑器"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (saveError) setSaveError('');
              }}
              readOnly={!meta.writable}
              spellCheck={false}
              className="dv-term-panel font-mono-code min-h-[180px] w-full flex-1 resize-none border-0 px-5 py-3.5 text-xs leading-[1.6] caret-accent placeholder:text-term-muted outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/35"
            />
          </>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line bg-surface-2 px-5 py-3">
        <div className="flex items-center gap-3">
          {meta?.writable && (
            <div className="inline-flex items-center gap-1.5 text-xs text-fg-2 select-none">
              <SpringCheck
                ariaLabel="保存前生成 .bak 备份"
                checked={backup}
                disabled={saving}
                onChange={() => setBackup((v) => !v)}
              />
              <span
                onClick={() => {
                  if (!saving) setBackup((v) => !v);
                }}
                className={`inline-flex items-center gap-1.5 ${saving ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:text-fg'}`}
              >
                <ShieldCheck className="h-3.5 w-3.5 text-accent-fg" />
                <span>保存前生成 .bak 备份</span>
              </span>
            </div>
          )}
          {meta && !meta.isBinary && filePath && !loadError && (
            <a href={downloadHref} download={fileName} className="dv-btn-secondary">
              <Download className="h-3.5 w-3.5" />
              下载
            </a>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button type="button" disabled={saving} onClick={() => void handleRequestClose()} className="dv-btn-secondary">
            关闭
          </button>
          {meta?.writable && (
            <button
              type="button"
              disabled={!dirty || saving}
              onClick={() => void handleSave()}
              className="dv-btn-primary"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              保存修改 (Ctrl+S)
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
