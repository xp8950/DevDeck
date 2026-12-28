import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Code2,
  ExternalLink,
  GitBranch,
  Loader2,
  Maximize2,
  RefreshCw,
} from 'lucide-react';
import { api } from '../api';
import type { GitSourceExcerpt, NotifyFn, ReleaseSnapshot } from '../types';
import { errorMessage } from '../utils';
import { describeSnapshotAlignment } from '../workflowDef';
import Badge from './Badge';
import CopyIconButton from './CopyIconButton';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import Select from './Select';
import LatticeLoader from './fx/LatticeLoader';

export interface SourcePreviewTarget {
  workflowId: string;
  runId?: string;
  hint: string;
  line?: number;
  title?: string;
}

interface Props {
  target: SourcePreviewTarget | null;
  snapshot?: ReleaseSnapshot | null;
  onClose: () => void;
  onNotify: NotifyFn;
}

/** 精确锁定快照 Git Commit 的只读源代码预览弹窗，支持切换候选文件与一键定位至本地 IntelliJ IDEA / VS Code。 */
export default function SourcePreviewModal({ target, snapshot, onClose, onNotify }: Props) {
  const [excerpt, setExcerpt] = useState<GitSourceExcerpt | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedPath, setSelectedPath] = useState('');
  const [contextLines, setContextLines] = useState(28);
  const [selectedLine, setSelectedLine] = useState<number | undefined>(undefined);
  const [openingIDE, setOpeningIDE] = useState(false);
  const focusRowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setExcerpt(null);
    setError('');
    setSelectedPath('');
    setContextLines(28);
    setSelectedLine(target?.line);
  }, [target?.workflowId, target?.runId, target?.hint, target?.line]);

  useEffect(() => {
    if (!target) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError('');
    const queryHint = selectedPath || target.hint;
    api
      .getGitSource(
        {
          workflowId: target.workflowId,
          runId: target.runId,
          hint: queryHint,
          line: target.line,
          context: contextLines,
        },
        ctrl.signal,
      )
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setExcerpt((prev) => ({
          ...res,
          candidates: res.candidates ?? prev?.candidates,
        }));
        if (res.focusLine) {
          setSelectedLine(res.focusLine);
        } else if (!selectedLine && res.startLine > 0) {
          setSelectedLine(res.startLine);
        }
      })
      .catch((e) => {
        if (ctrl.signal.aborted) return;
        setError(errorMessage(e, '读取快照源码失败'));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [target, selectedPath, contextLines]);

  useEffect(() => {
    if (!loading && focusRowRef.current) {
      focusRowRef.current.scrollIntoView({ block: 'center' });
    }
  }, [loading, excerpt?.path, excerpt?.startLine, excerpt?.focusLine]);

  const copyContent = useMemo(() => {
    if (!excerpt || excerpt.lines.length === 0) return '';
    const head = `// ${excerpt.path} @ ${excerpt.shortRef} (lines ${excerpt.startLine}-${excerpt.endLine})`;
    const body = excerpt.lines.map((l) => `${String(l.number).padStart(4, ' ')} | ${l.text}`).join('\n');
    return `${head}\n${body}`;
  }, [excerpt]);

  const effectiveSnap = useMemo(() => {
    if (snapshot) return snapshot;
    if (!excerpt?.meta) return null;
    return {
      id: '',
      workflowId: target?.workflowId ?? '',
      runId: target?.runId ?? '',
      repoPath: '',
      branch: excerpt.branch ?? '',
      headSha: excerpt.ref,
      prevSha: '',
      dirtyCount: 0,
      diffStat: '',
      commits: [],
      meta: excerpt.meta,
      createdAt: '',
    } satisfies ReleaseSnapshot;
  }, [snapshot, excerpt, target]);

  const align = describeSnapshotAlignment(effectiveSnap);
  const activeJumpLine = selectedLine || excerpt?.focusLine || excerpt?.startLine || 1;

  const handleOpenIDE = async () => {
    if (!target || !excerpt || openingIDE) return;
    setOpeningIDE(true);
    try {
      const res = await api.openGitSourceInIDE({
        workflowId: target.workflowId,
        path: excerpt.path,
        line: activeJumpLine,
      });
      const base = res.path.split('/').pop() || res.path;
      onNotify(true, `已在 ${res.editor} 中打开 ${base}:${res.line}`);
    } catch (e) {
      onNotify(false, errorMessage(e, '打开本地编辑器失败'));
    } finally {
      setOpeningIDE(false);
    }
  };

  return (
    <Modal
      open={Boolean(target)}
      title={
        excerpt
          ? `快照源码 · ${excerpt.path.split('/').pop() || excerpt.path}`
          : `快照源码定位 · ${target?.title || target?.hint || ''}`
      }
      subtitle="直接从 Git 对象库只读提取快照锚定 Commit 源码，不切换本地分支、不受未提交脏文件干扰"
      icon={<Code2 className="h-4 w-4" />}
      maxWidthClass="max-w-4xl"
      closeLabel="关闭源码预览"
      onClose={onClose}
    >
      <div className="flex min-h-0 flex-1 flex-col text-xs">
        {/* 顶部版本对齐与操作栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2 px-4 py-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {excerpt && (
              <span className="font-mono-code inline-flex items-center gap-1 rounded-sm border border-line bg-surface px-2 py-0.5 text-xs font-semibold text-fg">
                <GitBranch className="h-3 w-3 text-accent-fg" />
                <span>
                  {excerpt.branch ? `${excerpt.branch} @ ` : '@'}
                  {excerpt.shortRef}
                </span>
              </span>
            )}
            {effectiveSnap && <Badge tone={align.tone}>{align.label}</Badge>}
            {excerpt && (
              excerpt.localMatchesRef ? (
                <Badge tone="success">与本地磁盘一致</Badge>
              ) : excerpt.localExists ? (
                <Badge tone="warning">本地文件有修改 · 当前展示快照只读版</Badge>
              ) : (
                <Badge tone="neutral">本地当前分支无此文件</Badge>
              )
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {excerpt && contextLines < 75 && excerpt.totalLines > excerpt.lines.length && (
              <button
                type="button"
                disabled={loading}
                onClick={() => setContextLines(75)}
                className="dv-btn-secondary h-7 px-2.5 text-xs"
                title="加载更大范围的上下文代码行"
              >
                <Maximize2 className="h-3 w-3" />
                <span>扩大上下文</span>
              </button>
            )}
            {excerpt && copyContent && (
              <CopyIconButton
                value={copyContent}
                label="复制代码片段"
                toastText="已复制带行号的快照源码片段"
                onNotify={onNotify}
              />
            )}
            {excerpt && (
              <button
                type="button"
                disabled={!excerpt.localExists || openingIDE}
                title={
                  !excerpt.localExists
                    ? '本地当前检出分支不存在该文件，无法直接从磁盘打开'
                    : !excerpt.localMatchesRef
                      ? `本地磁盘文件与快照存在差异，将在本地编辑器打开第 ${activeJumpLine} 行（行号可能略有偏移）`
                      : `在 IntelliJ IDEA / VS Code 中打开第 ${activeJumpLine} 行`
                }
                onClick={() => void handleOpenIDE()}
                className="dv-btn-primary h-7 px-2.5 text-xs"
              >
                {openingIDE ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ExternalLink className="h-3.5 w-3.5" />
                )}
                <span>打开 IDE (:{activeJumpLine})</span>
              </button>
            )}
          </div>
        </div>

        {/* 文件路径与多候选切换条 */}
        {excerpt && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface px-4 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="font-mono-code truncate text-xs text-fg-2" title={excerpt.path}>
                {excerpt.path}
              </span>
              <CopyIconButton
                value={excerpt.path}
                label="复制相对路径"
                toastText={`已复制路径：${excerpt.path}`}
                onNotify={onNotify}
                size="xs"
              />
              <span className="font-mono-code shrink-0 text-caption text-fg-3">
                （第 {excerpt.startLine}–{excerpt.endLine} / 共 {excerpt.totalLines} 行 · 点击任意行可切换 IDE 跳转行号）
              </span>
            </div>
            {excerpt.candidates && excerpt.candidates.length > 1 && (
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="text-caption text-fg-3">同名候选：</span>
                <Select
                  size="xs"
                  ariaLabel="切换匹配源码文件"
                  value={excerpt.path}
                  onChange={(p) => setSelectedPath(p)}
                  options={excerpt.candidates.map((p) => ({
                    value: p,
                    label: p.length > 52 ? `…${p.slice(-50)}` : p,
                  }))}
                />
              </div>
            )}
          </div>
        )}

        {effectiveSnap?.meta?.mismatch && effectiveSnap.meta.warnings?.[0] && (
          <div className="flex items-start gap-2 border-b border-warning-border bg-warning-soft/70 px-4 py-2 text-xs leading-5 text-warning-fg">
            <AlertTriangle className="mt-1 h-3.5 w-3.5 shrink-0" />
            <span>{effectiveSnap.meta.warnings[0]}</span>
          </div>
        )}

        {/* 源码主体 */}
        <div className="min-h-[280px] flex-1 overflow-auto bg-bg">
          {loading && !excerpt ? (
            <div className="flex h-64 items-center justify-center">
              <LatticeLoader showTimer label="正在从 Git 对象库读取快照源码…" />
            </div>
          ) : error ? (
            <div className="space-y-3 p-6">
              <InlineAlert message={error} />
              {target && (
                <button
                  type="button"
                  onClick={() => setContextLines((c) => (c === 28 ? 29 : 28))}
                  className="dv-btn-secondary"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>重试读取</span>
                </button>
              )}
            </div>
          ) : !excerpt || excerpt.lines.length === 0 ? (
            <div className="flex h-56 items-center justify-center text-xs text-fg-3">
              该文件为空或无可显示内容
            </div>
          ) : (
            <div className="font-mono-code py-2 text-xs leading-relaxed">
              {excerpt.lines.map((ln) => {
                const isFocus = excerpt.focusLine === ln.number;
                const isPicked = activeJumpLine === ln.number;
                return (
                  <div
                    key={ln.number}
                    ref={isFocus ? focusRowRef : undefined}
                    onClick={() => setSelectedLine(ln.number)}
                    className={`group relative flex cursor-pointer items-baseline px-3 py-0.5 transition-colors ${
                      isFocus
                        ? 'bg-accent-soft/80 text-fg'
                        : isPicked
                          ? 'bg-surface-2 text-fg'
                          : 'text-fg-2 hover:bg-surface/70'
                    }`}
                  >
                    {isFocus && (
                      <span
                        aria-hidden="true"
                        className="absolute bottom-0 left-0 top-0 w-[3px] bg-accent"
                      />
                    )}
                    <span
                      className={`w-12 shrink-0 select-none pr-3 text-right tabular-nums ${
                        isFocus
                          ? 'font-semibold text-accent-fg'
                          : isPicked
                            ? 'font-medium text-fg'
                            : 'text-fg-3 group-hover:text-fg-2'
                      }`}
                    >
                      {ln.number}
                    </span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                      {ln.text || ' '}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
