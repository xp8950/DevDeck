import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { GitWorktree, NotifyFn, ReleaseSnapshot } from '../../types';
import { formatDateTime } from '../../utils';
import { describeSnapshotAlignment } from '../../workflowDef';
import Badge from '../Badge';
import CopyIconButton from '../CopyIconButton';
import InlineAlert from '../InlineAlert';
import LatticeLoader from '../fx/LatticeLoader';
import { normalizeWinPath } from './workflowViewHelpers';

interface Props {
  repoPath: string;
  snapshots: ReleaseSnapshot[];
  worktreesOpen: boolean;
  worktrees: GitWorktree[];
  wtBranch: string;
  wtLoading: boolean;
  wtMutating: boolean;
  wtError: string;
  onNotify: NotifyFn;
  onToggleWorktreesOpen: () => void;
  onWtBranchChange: (branch: string) => void;
  onAddWorktree: () => void;
  onRefreshWorktrees: () => void;
  onRemoveWorktree: (wt: GitWorktree) => void;
}

export default function WorkflowSnapshotsTab({
  repoPath,
  snapshots,
  worktreesOpen,
  worktrees,
  wtBranch,
  wtLoading,
  wtMutating,
  wtError,
  onNotify,
  onToggleWorktreesOpen,
  onWtBranchChange,
  onAddWorktree,
  onRefreshWorktrees,
  onRemoveWorktree,
}: Props) {
  return (
    <div className="space-y-3">
      {repoPath && (
        <div className="dv-card overflow-hidden">
          <button
            type="button"
            aria-expanded={worktreesOpen}
            onClick={onToggleWorktreesOpen}
            className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-semibold text-fg-2 transition hover:bg-surface-2"
          >
            <span className="inline-flex items-center gap-2">
              <FolderGit2 className="h-3.5 w-3.5 text-accent-fg" />
              <span>Worktree 隔离管理（按需展开）</span>
              {worktrees.length > 0 && (
                <Badge tone="neutral" mono>
                  {worktrees.length}
                </Badge>
              )}
            </span>
            {worktreesOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-fg-3" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-fg-3" />
            )}
          </button>

          {worktreesOpen && (
            <div className="space-y-3 border-t border-line bg-surface-2 p-4">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!wtMutating) onAddWorktree();
                }}
                className="flex flex-wrap items-center gap-2"
              >
                <input
                  type="text"
                  aria-label="新分支名称"
                  placeholder="新分支名，如 fix/pay-timeout（留空自动生成 wt/月日-序号）"
                  value={wtBranch}
                  onChange={(e) => onWtBranchChange(e.target.value)}
                  className="dv-input font-mono-code min-w-[220px] flex-1 px-3"
                />
                <button type="submit" disabled={wtMutating} className="dv-btn-primary h-8 shrink-0">
                  {wtMutating ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  <span>创建 Worktree</span>
                </button>
                <button
                  type="button"
                  disabled={wtLoading}
                  onClick={onRefreshWorktrees}
                  className="dv-btn-secondary h-8 shrink-0"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${wtLoading ? 'animate-spin' : ''}`} />
                  <span>刷新</span>
                </button>
              </form>
              {wtError && <InlineAlert message={wtError} />}
              {wtLoading && worktrees.length === 0 ? (
                <div className="flex h-20 items-center justify-center gap-2 text-xs text-fg-3">
                  <LatticeLoader />
                  <span>正在读取 Git Worktree…</span>
                </div>
              ) : worktrees.length === 0 ? (
                <div className="py-4 text-center text-xs text-fg-3">未检测到关联的 Git Worktree</div>
              ) : (
                <div className="divide-y divide-line rounded-md border border-line bg-surface">
                  {worktrees.map((wt, idx) => {
                    const isPrimary =
                      idx === 0 || normalizeWinPath(wt.path) === normalizeWinPath(repoPath);
                    const disableRemove = wtMutating || wt.dirty || isPrimary;
                    const removeTitle = isPrimary
                      ? '主仓库工作目录禁止移除'
                      : wt.dirty
                        ? '存在未提交改动，已禁止移除'
                        : '移除此 Worktree';
                    return (
                      <div
                        key={wt.path}
                        className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              title={wt.branch || '游离 HEAD'}
                              className="font-mono-code max-w-[280px] truncate font-semibold text-fg"
                            >
                              {wt.branch || '游离 HEAD'}
                            </span>
                            <span className="font-mono-code shrink-0 text-xs text-fg-3">
                              {wt.headSha.slice(0, 7)}
                            </span>
                            {isPrimary && <Badge tone="accent">主仓库</Badge>}
                            <Badge tone={wt.dirty ? 'warning' : 'success'}>
                              {wt.dirty ? '有未提交改动' : '干净'}
                            </Badge>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5">
                            <span className="font-mono-code truncate text-xs text-fg-3">
                              {wt.path}
                            </span>
                            <CopyIconButton
                              value={wt.path}
                              label="Worktree 路径"
                              toastText="已复制 Worktree 路径"
                              onNotify={onNotify}
                              size="xs"
                            />
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={disableRemove}
                          title={removeTitle}
                          onClick={() => onRemoveWorktree(wt)}
                          className="dv-btn-row-danger shrink-0"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          移除
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {snapshots.length === 0 ? (
        <div className="dv-card p-10 text-center text-xs text-fg-3">
          暂无代码快照，请确认已填写本地仓库路径并运行一次工作流
        </div>
      ) : (
        snapshots.map((sn) => {
          const snAlign = describeSnapshotAlignment(sn);
          return (
            <div key={sn.id} className="dv-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <GitBranch className="h-4 w-4 shrink-0 text-accent-fg" />
                  <span
                    title={`${sn.branch} @ ${sn.headSha}`}
                    className="font-mono-code min-w-0 truncate text-sm font-semibold text-fg"
                  >
                    {sn.branch} @ {sn.headSha.slice(0, 7)}
                  </span>
                  <Badge tone={snAlign.tone}>{snAlign.label}</Badge>
                  <Badge tone={sn.dirtyCount > 0 ? 'warning' : 'success'}>
                    {sn.dirtyCount > 0 ? `本地未提交 ${sn.dirtyCount}` : '工作区干净'}
                  </Badge>
                </div>
                <span className="font-mono-code text-xs text-fg-3">
                  {formatDateTime(sn.createdAt)}
                </span>
              </div>
              {(sn.meta?.containerEnv ||
                sn.meta?.imageCreatedAt ||
                (sn.meta?.localBranch && sn.meta.localBranch !== sn.branch)) && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-fg-3">
                  {sn.meta?.containerEnv && (
                    <span>
                      容器环境：<code className="font-mono-code text-fg-2">{sn.meta.containerEnv}</code>
                    </span>
                  )}
                  {sn.meta?.imageCreatedAt && (
                    <span>
                      镜像构建：
                      <code className="font-mono-code text-fg-2">
                        {formatDateTime(sn.meta.imageCreatedAt)}
                      </code>
                    </span>
                  )}
                  {sn.meta?.commitCreatedAt && (
                    <span>
                      快照提交：
                      <code className="font-mono-code text-fg-2">
                        {formatDateTime(sn.meta.commitCreatedAt)}
                      </code>
                    </span>
                  )}
                  {sn.meta?.localBranch && sn.meta.localBranch !== sn.branch && (
                    <span>
                      本地检出：<code className="font-mono-code text-fg-2">{sn.meta.localBranch}</code>
                    </span>
                  )}
                </div>
              )}
              {sn.meta?.warnings && sn.meta.warnings.length > 0 && (
                <div
                  className={`mt-2.5 space-y-1 rounded-md border px-3 py-2 text-xs ${
                    sn.meta.mismatch
                      ? 'border-warning-border bg-warning-soft text-warning-fg'
                      : 'border-line bg-surface-2 text-fg-2'
                  }`}
                >
                  {sn.meta.warnings.map((w, wIdx) => (
                    <div key={wIdx} className="flex items-start gap-1.5 leading-5">
                      {sn.meta?.mismatch && <AlertTriangle className="mt-1 h-3.5 w-3.5 shrink-0" />}
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}
              {sn.commits.length > 0 && (
                <div className="mt-2.5 divide-y divide-line rounded-md border border-line">
                  {sn.commits.map((cm) => (
                    <div key={cm.sha} className="flex items-center gap-2.5 px-3 py-1.5 text-xs">
                      <span className="font-mono-code shrink-0 text-accent-fg">
                        {cm.sha.slice(0, 7)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-fg">{cm.subject}</span>
                      <span className="shrink-0 text-xs text-fg-3">{cm.author}</span>
                      {cm.date && (
                        <span className="font-mono-code hidden shrink-0 text-xs text-fg-3 md:inline">
                          {formatDateTime(cm.date)}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {sn.diffStat && (
                <pre className="font-mono-code mt-2.5 max-h-40 overflow-auto rounded-md border border-line bg-bg p-2.5 text-xs text-fg-2">
                  {sn.diffStat}
                </pre>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
