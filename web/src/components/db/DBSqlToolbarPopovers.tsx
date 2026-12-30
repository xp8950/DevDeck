import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FormEvent as ReactFormEvent,
  type SetStateAction,
} from 'react';
import {
  BookMarked,
  ChevronDown,
  Download,
  FilePlus2,
  History,
  Loader2,
  Pencil,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import { ApiError, api } from '../../api';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import type { ConfirmFn, DBSqlHistoryEntry, DBSqlScript, NotifyFn } from '../../types';
import { errorMessage } from '../../utils';
import Badge from '../Badge';
import Modal from '../Modal';

/** 保存或重命名 SQL 脚本的名称最大长度 */
export const MAX_SQL_SCRIPT_NAME_LEN = 80;

/** 保存 / 重命名 SQL 脚本弹窗状态 */
export interface SaveScriptModalState {
  mode: 'create' | 'rename';
  scriptId?: string;
  name: string;
  database: string;
  content: string;
  bindActive: boolean;
}

/** 清理文件名中的非法字符以安全导出 .sql 文件 */
export function sanitizeSqlFilename(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!cleaned) return 'query';
  return cleaned.length > 64 ? cleaned.slice(0, 64) : cleaned;
}

/** 触发浏览器下载纯文本 .sql 文件 */
export function triggerSqlFileDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'application/sql;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 折叠空白并截断单行 SQL 摘要 */
function summarizeSqlPreview(sqlText: string, maxLen = 72): string {
  const compact = sqlText.replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

/** 将 ISO 时间格式化为紧凑的时间或月日时分展示 */
function formatCompactSqlTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

interface DBSqlToolbarPopoversProps {
  connScope: string;
  serverId: string;
  connId: string;
  connName: string;
  exportDb: string;
  executing: boolean;
  hasEditorSql: boolean;
  scripts: DBSqlScript[];
  loadingScripts: boolean;
  activeScriptId: string | null;
  savingScript: boolean;
  saveModal: SaveScriptModalState | null;
  history: DBSqlHistoryEntry[];
  loadingHistory: boolean;
  onScriptsChange: Dispatch<SetStateAction<DBSqlScript[]>>;
  onHistoryChange: Dispatch<SetStateAction<DBSqlHistoryEntry[]>>;
  onActiveScriptIdChange: Dispatch<SetStateAction<string | null>>;
  onSavingScriptChange: Dispatch<SetStateAction<boolean>>;
  onChangeSaveModal: Dispatch<SetStateAction<SaveScriptModalState | null>>;
  onClearDraftFileName: () => void;
  onSaveCurrentAs: () => void;
  onSaveHistoryAsScript: (entry: DBSqlHistoryEntry) => void;
  onLoadScript: (script: DBSqlScript) => Promise<boolean>;
  onLoadHistoryEntry: (entry: DBSqlHistoryEntry) => Promise<boolean>;
  onScriptsMutated?: () => void;
  onTitleChange?: (title: string | null) => void;
  onConfirm: ConfirmFn;
  onNotify: NotifyFn;
}

/**
 * SQL 控制台顶部工具栏中的「已存脚本库浮层」「执行历史浮层」以及「保存/重命名脚本弹窗」。
 */
export default function DBSqlToolbarPopovers({
  connScope,
  serverId,
  connId,
  connName,
  exportDb,
  executing,
  hasEditorSql,
  scripts,
  loadingScripts,
  activeScriptId,
  savingScript,
  saveModal,
  history,
  loadingHistory,
  onScriptsChange,
  onHistoryChange,
  onActiveScriptIdChange,
  onSavingScriptChange,
  onChangeSaveModal,
  onClearDraftFileName,
  onSaveCurrentAs,
  onSaveHistoryAsScript,
  onLoadScript,
  onLoadHistoryEntry,
  onScriptsMutated,
  onTitleChange,
  onConfirm,
  onNotify,
}: DBSqlToolbarPopoversProps) {
  const [scriptsOpen, setScriptsOpen] = useState(false);
  const [scriptSearch, setScriptSearch] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);

  const scriptsPopoverRef = useRef<HTMLDivElement>(null);
  const historyPopoverRef = useRef<HTMLDivElement>(null);
  const connScopeRef = useRef(connScope);
  connScopeRef.current = connScope;
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;

  const closeScriptsPopover = useCallback(() => setScriptsOpen(false), []);
  const closeHistoryPopover = useCallback(() => setHistoryOpen(false), []);
  useClickOutside(scriptsPopoverRef, scriptsOpen, closeScriptsPopover);
  useClickOutside(historyPopoverRef, historyOpen, closeHistoryPopover);
  useEscapeKey(scriptsOpen, closeScriptsPopover);
  useEscapeKey(historyOpen, closeHistoryPopover);

  // 切换连接作用域时自动收起浮层并清空搜索词
  useEffect(() => {
    setScriptsOpen(false);
    setScriptSearch('');
    setHistoryOpen(false);
  }, [connScope]);

  const refreshScriptsSilent = useCallback(() => {
    const capturedScope = connScopeRef.current;
    api
      .listDBSqlScripts(serverId, connId)
      .then((list) => {
        if (connScopeRef.current === capturedScope) {
          onScriptsChange(list);
        }
      })
      .catch(() => {
        // 静默忽略刷新失败，保留当前列表
      });
  }, [serverId, connId, onScriptsChange]);

  const refreshHistorySilent = useCallback(() => {
    const capturedScope = connScopeRef.current;
    api
      .listDBSqlHistory(serverId, connId)
      .then((list) => {
        if (connScopeRef.current === capturedScope) {
          onHistoryChange(list);
        }
      })
      .catch(() => {
        // 静默忽略刷新失败，保留当前历史
      });
  }, [serverId, connId, onHistoryChange]);

  const handleSaveModalSubmit = async (e: ReactFormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!saveModal || savingScript) return;
    const trimmedName = saveModal.name.trim();
    if (!trimmedName) {
      onNotify(false, '请输入脚本名称');
      return;
    }
    if (!saveModal.content.trim()) {
      onNotify(false, 'SQL 内容不能为空');
      return;
    }

    const capturedScope = connScopeRef.current;
    onSavingScriptChange(true);
    try {
      if (saveModal.mode === 'rename' && saveModal.scriptId) {
        const updated = await api.updateDBSqlScript(serverId, connId, saveModal.scriptId, {
          name: trimmedName,
          database: saveModal.database.trim(),
          content: saveModal.content,
        });
        if (connScopeRef.current !== capturedScope) return;
        onScriptsChange((prev) => [updated, ...prev.filter((item) => item.id !== updated.id)]);
        if (activeScriptId === updated.id) {
          onTitleChangeRef.current?.(updated.name);
        }
        onScriptsMutated?.();
        onChangeSaveModal(null);
        onNotify(true, `已重命名脚本为「${updated.name}」`);
      } else {
        const created = await api.createDBSqlScript(serverId, connId, {
          name: trimmedName,
          database: saveModal.database.trim(),
          content: saveModal.content,
        });
        if (connScopeRef.current !== capturedScope) return;
        onScriptsChange((prev) => [created, ...prev]);
        if (saveModal.bindActive) {
          onActiveScriptIdChange(created.id);
          onClearDraftFileName();
          onTitleChangeRef.current?.(created.name);
        }
        onScriptsMutated?.();
        onChangeSaveModal(null);
        onNotify(true, `已保存 SQL 脚本「${created.name}」`);
      }
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        if (
          saveModal.mode === 'rename' &&
          saveModal.scriptId &&
          err instanceof ApiError &&
          err.status === 404
        ) {
          const deletedId = saveModal.scriptId;
          onScriptsChange((prev) => prev.filter((item) => item.id !== deletedId));
          if (activeScriptId === deletedId) {
            onActiveScriptIdChange(null);
            onTitleChangeRef.current?.(null);
          }
          onScriptsMutated?.();
          onChangeSaveModal(null);
          onNotify(false, '目标脚本已被删除');
          return;
        }
        onNotify(false, errorMessage(err, '保存 SQL 脚本失败'));
      }
    } finally {
      if (connScopeRef.current === capturedScope) {
        onSavingScriptChange(false);
      }
    }
  };

  const handleDeleteScript = async (script: DBSqlScript) => {
    setScriptsOpen(false);
    const capturedScope = connScopeRef.current;
    const ok = await onConfirm(
      '删除 SQL 脚本',
      `确定删除已保存的 SQL 脚本「${script.name}」吗？此操作不可撤销。`,
      { confirmLabel: '删除脚本', danger: true },
    );
    if (!ok || connScopeRef.current !== capturedScope) return;
    try {
      await api.deleteDBSqlScript(serverId, connId, script.id);
      if (connScopeRef.current !== capturedScope) return;
      onScriptsChange((prev) => prev.filter((item) => item.id !== script.id));
      if (activeScriptId === script.id) {
        onActiveScriptIdChange(null);
        onTitleChangeRef.current?.(null);
      }
      onScriptsMutated?.();
      onNotify(true, `已删除脚本「${script.name}」`);
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        if (err instanceof ApiError && err.status === 404) {
          onScriptsChange((prev) => prev.filter((item) => item.id !== script.id));
          if (activeScriptId === script.id) {
            onActiveScriptIdChange(null);
            onTitleChangeRef.current?.(null);
          }
          onScriptsMutated?.();
        }
        onNotify(false, errorMessage(err, '删除 SQL 脚本失败'));
      }
    }
  };

  const handleClearHistory = async () => {
    setHistoryOpen(false);
    const capturedScope = connScopeRef.current;
    const ok = await onConfirm(
      '清空执行历史',
      `确定清空当前连接「${connName}」保存的 ${history.length} 条 SQL 执行历史吗？`,
      { confirmLabel: '清空历史', danger: true },
    );
    if (!ok || connScopeRef.current !== capturedScope) return;
    try {
      await api.clearDBSqlHistory(serverId, connId);
      if (connScopeRef.current !== capturedScope) return;
      onHistoryChange([]);
      onNotify(true, '已清空 SQL 执行历史');
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        onNotify(false, errorMessage(err, '清空执行历史失败'));
      }
    }
  };

  const filteredScripts = useMemo(() => {
    const q = scriptSearch.trim().toLowerCase();
    if (!q) return scripts;
    return scripts.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.database.toLowerCase().includes(q) ||
        item.content.toLowerCase().includes(q),
    );
  }, [scripts, scriptSearch]);

  const duplicateScriptName = useMemo(() => {
    if (!saveModal) return false;
    const target = saveModal.name.trim().toLowerCase();
    if (!target) return false;
    return scripts.some(
      (item) =>
        item.name.trim().toLowerCase() === target &&
        (saveModal.mode !== 'rename' || item.id !== saveModal.scriptId),
    );
  }, [saveModal, scripts]);

  return (
    <>
      {/* 已存 SQL 脚本库浮层 */}
      <div ref={scriptsPopoverRef} className="relative shrink-0">
        <button
          type="button"
          aria-expanded={scriptsOpen}
          aria-haspopup="dialog"
          onClick={() => {
            setHistoryOpen(false);
            setScriptsOpen((v) => {
              const next = !v;
              if (next) refreshScriptsSilent();
              return next;
            });
          }}
          title="打开当前连接的 SQL 脚本库"
          className={`${scriptsOpen ? 'dv-btn-tint' : 'dv-btn-secondary'} h-7 px-2.5 text-xs`}
        >
          <BookMarked className="h-3.5 w-3.5 text-accent-fg" />
          <span>脚本</span>
          {scripts.length > 0 && (
            <span className="font-mono-code tabular-nums text-fg-3">({scripts.length})</span>
          )}
          <ChevronDown className="h-3 w-3 text-fg-3" />
        </button>

        {scriptsOpen && (
          <div
            role="dialog"
            aria-label="已保存的 SQL 脚本"
            className="absolute left-0 top-full z-30 mt-1.5 flex w-[348px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
          >
            <div className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 px-3 py-2">
              <span className="text-xs font-semibold text-fg">
                SQL 脚本库{' '}
                <span className="font-mono-code font-normal text-fg-3">({scripts.length})</span>
              </span>
              <button
                type="button"
                disabled={!hasEditorSql}
                onClick={() => {
                  setScriptsOpen(false);
                  onSaveCurrentAs();
                }}
                className="dv-btn-tint-xs h-6 px-2"
              >
                <FilePlus2 className="h-3 w-3" />
                另存为
              </button>
            </div>

            {scripts.length > 0 && (
              <div className="border-b border-line px-2.5 py-2">
                <div className="relative flex items-center">
                  <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-fg-3" />
                  <input
                    type="text"
                    value={scriptSearch}
                    onChange={(e) => setScriptSearch(e.target.value)}
                    placeholder="搜索脚本名、库名或 SQL…"
                    aria-label="搜索已保存的 SQL 脚本"
                    className="dv-input h-7 w-full pl-8 pr-2.5 text-xs"
                  />
                </div>
              </div>
            )}

            <div className="max-h-72 overflow-y-auto p-1.5">
              {loadingScripts && scripts.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-fg-3">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-accent-fg" />
                  <span>加载脚本库…</span>
                </div>
              ) : scripts.length === 0 ? (
                <div className="px-3 py-7 text-center text-xs text-fg-3">
                  暂无已保存脚本，按{' '}
                  <kbd className="font-mono-code rounded border border-line bg-surface-2 px-1 py-0.5 text-fg-2">
                    Ctrl+S
                  </kbd>{' '}
                  保存当前 SQL
                </div>
              ) : filteredScripts.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-fg-3">
                  未找到匹配的 SQL 脚本
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredScripts.map((item) => {
                    const isCurrent = item.id === activeScriptId;
                    return (
                      <div
                        key={item.id}
                        className={`group flex items-start gap-1.5 rounded-md border px-2.5 py-2 transition ${
                          isCurrent
                            ? 'border-accent-border bg-accent-soft/50'
                            : 'border-transparent hover:border-line hover:bg-surface-2'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            void onLoadScript(item).then((loaded) => {
                              if (loaded) setScriptsOpen(false);
                            });
                          }}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`truncate text-xs font-semibold ${
                                isCurrent ? 'text-accent-fg' : 'text-fg'
                              }`}
                            >
                              {item.name}
                            </span>
                            {item.database && (
                              <Badge
                                tone={item.database === exportDb ? 'accent' : 'neutral'}
                                size="xs"
                                mono
                                className="shrink-0"
                              >
                                {item.database}
                              </Badge>
                            )}
                          </div>
                          <div className="font-mono-code mt-0.5 truncate text-caption text-fg-3">
                            {summarizeSqlPreview(item.content, 64)}
                          </div>
                          <div className="font-mono-code mt-0.5 text-caption text-fg-3/80">
                            {formatCompactSqlTime(item.updatedAt)}
                          </div>
                        </button>

                        <div className="flex shrink-0 items-center gap-0.5 pt-0.5 opacity-80 transition group-hover:opacity-100">
                          <button
                            type="button"
                            title="重命名脚本"
                            aria-label={`重命名脚本 ${item.name}`}
                            onClick={() => {
                              setScriptsOpen(false);
                              onChangeSaveModal({
                                mode: 'rename',
                                scriptId: item.id,
                                name: item.name,
                                database: item.database,
                                content: item.content,
                                bindActive: item.id === activeScriptId,
                              });
                            }}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 hover:bg-accent-soft hover:text-accent-fg"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="导出为 .sql 文件"
                            aria-label={`导出脚本 ${item.name}`}
                            onClick={() => {
                              const filename = `${sanitizeSqlFilename(item.name)}.sql`;
                              triggerSqlFileDownload(filename, item.content);
                              onNotify(true, `已导出 ${filename}`);
                            }}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 hover:bg-accent-soft hover:text-accent-fg"
                          >
                            <Download className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="删除脚本"
                            aria-label={`删除脚本 ${item.name}`}
                            onClick={() => void handleDeleteScript(item)}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 hover:bg-danger-soft hover:text-danger-fg"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 持久化执行历史浮层 */}
      <div ref={historyPopoverRef} className="relative shrink-0">
        <button
          type="button"
          disabled={executing}
          aria-expanded={historyOpen}
          aria-haspopup="dialog"
          onClick={() => {
            setScriptsOpen(false);
            setHistoryOpen((v) => {
              const next = !v;
              if (next) refreshHistorySilent();
              return next;
            });
          }}
          title="查看并复用持久化的 SQL 执行历史"
          className={`${historyOpen ? 'dv-btn-tint' : 'dv-btn-secondary'} h-7 px-2.5 text-xs`}
        >
          <History className="h-3.5 w-3.5 text-accent-fg" />
          <span>历史</span>
          {history.length > 0 && (
            <span className="font-mono-code tabular-nums text-fg-3">({history.length})</span>
          )}
          <ChevronDown className="h-3 w-3 text-fg-3" />
        </button>

        {historyOpen && (
          <div
            role="dialog"
            aria-label="SQL 执行历史"
            className="absolute left-0 top-full z-30 mt-1.5 flex w-[368px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
          >
            <div className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 px-3 py-2">
              <span className="text-xs font-semibold text-fg">
                执行历史{' '}
                <span className="font-mono-code font-normal text-fg-3">({history.length})</span>
              </span>
              {history.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleClearHistory()}
                  className="inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg"
                >
                  <Trash2 className="h-3 w-3" />
                  清空
                </button>
              )}
            </div>

            <div className="max-h-72 overflow-y-auto p-1.5">
              {loadingHistory && history.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-fg-3">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-accent-fg" />
                  <span>加载执行历史…</span>
                </div>
              ) : history.length === 0 ? (
                <div className="px-3 py-7 text-center text-xs text-fg-3">
                  暂无执行记录，成功执行的 SQL 会自动持久保存
                </div>
              ) : (
                <div className="space-y-1">
                  {history.map((entry) => (
                    <div
                      key={entry.id}
                      className="group flex items-start gap-1.5 rounded-md border border-transparent px-2.5 py-2 transition hover:border-line hover:bg-surface-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          void onLoadHistoryEntry(entry).then((loaded) => {
                            if (loaded) setHistoryOpen(false);
                          });
                        }}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="font-mono-code truncate text-xs text-fg">
                          {summarizeSqlPreview(entry.sql, 72)}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-fg-3">
                          {entry.database && (
                            <Badge tone="neutral" size="xs" mono className="shrink-0">
                              {entry.database}
                            </Badge>
                          )}
                          <span className="font-mono-code tabular-nums">{entry.durationMs}ms</span>
                          {entry.statementCount > 1 && (
                            <span className="font-mono-code tabular-nums">
                              · {entry.statementCount} 条语句
                            </span>
                          )}
                          <span className="font-mono-code tabular-nums text-fg-3/80">
                            · {formatCompactSqlTime(entry.executedAt)}
                          </span>
                        </div>
                      </button>

                      <button
                        type="button"
                        title="将此历史语句存为常用脚本"
                        aria-label="将此历史语句存为常用脚本"
                        onClick={() => {
                          setHistoryOpen(false);
                          onSaveHistoryAsScript(entry);
                        }}
                        className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-fg-3 opacity-80 transition group-hover:opacity-100 hover:bg-accent-soft hover:text-accent-fg"
                      >
                        <Save className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 保存 / 重命名 SQL 脚本弹窗 */}
      <Modal
        open={saveModal !== null}
        title={saveModal?.mode === 'rename' ? '重命名 SQL 脚本' : '保存 SQL 脚本'}
        subtitle={
          saveModal?.mode === 'rename'
            ? `修改连接「${connName}」下的脚本名称与归属库`
            : `将 SQL 持久保存到本地脚本库（连接：${connName}）`
        }
        icon={<BookMarked className="h-4 w-4 text-accent-fg" />}
        maxWidthClass="max-w-md"
        closeDisabled={savingScript}
        onClose={() => onChangeSaveModal(null)}
      >
        {saveModal && (
          <form onSubmit={(e) => void handleSaveModalSubmit(e)} className="flex min-h-0 flex-1 flex-col">
            <div className="space-y-3.5 p-5">
            <div>
              <label
                htmlFor="sql-script-name-input"
                className="mb-1.5 block text-xs font-semibold text-fg"
              >
                脚本名称 <span className="text-danger-fg">*</span>
              </label>
              <input
                id="sql-script-name-input"
                type="text"
                required
                maxLength={MAX_SQL_SCRIPT_NAME_LEN}
                value={saveModal.name}
                disabled={savingScript}
                onChange={(e) =>
                  onChangeSaveModal((prev) => (prev ? { ...prev, name: e.target.value } : prev))
                }
                placeholder="例如：订单日报统计 / 用户状态排查"
                className="dv-input h-9 w-full px-3 text-sm"
              />
              {duplicateScriptName && (
                <p className="mt-1 text-xs text-warning-fg">
                  当前连接已存在同名脚本「{saveModal.name.trim()}」，保存后将保留为独立条目。
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="sql-script-db-input"
                className="mb-1.5 block text-xs font-semibold text-fg"
              >
                关联数据库（可选）
              </label>
              <input
                id="sql-script-db-input"
                type="text"
                maxLength={128}
                value={saveModal.database}
                disabled={savingScript}
                onChange={(e) =>
                  onChangeSaveModal((prev) =>
                    prev ? { ...prev, database: e.target.value } : prev,
                  )
                }
                placeholder="默认记录当前选定数据库"
                className="dv-input font-mono-code h-9 w-full px-3 text-sm"
              />
            </div>

            {saveModal.mode === 'create' && (
              <div>
                <div className="mb-1 text-xs font-semibold text-fg-2">SQL 预览</div>
                <pre className="font-mono-code max-h-28 overflow-auto rounded-md border border-line bg-bg p-2.5 text-xs text-fg-2">
                  {saveModal.content.length > 400
                    ? `${saveModal.content.slice(0, 400)}…`
                    : saveModal.content}
                </pre>
              </div>
            )}

            </div>

            <div className="flex items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
              <button
                type="button"
                disabled={savingScript}
                onClick={() => onChangeSaveModal(null)}
                className="dv-btn-secondary h-8 px-3 text-xs"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={savingScript || !saveModal.name.trim()}
                className="dv-btn-primary h-8 px-3.5 text-xs"
              >
                {savingScript ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>{saveModal.mode === 'rename' ? '保存修改' : '保存到脚本库'}</span>
              </button>
            </div>
          </form>
        )}
      </Modal>
    </>
  );
}
