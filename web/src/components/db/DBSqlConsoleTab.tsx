import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type CSSProperties,
  type FormEvent as ReactFormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  BookMarked,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Eraser,
  FileCode2,
  FilePlus2,
  History,
  Loader2,
  Maximize2,
  Pencil,
  Play,
  Save,
  Search,
  Send,
  Settings,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import { isAbortError } from '../../aiStream';
import { ApiError, api } from '../../api';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import {
  detectClientDangerousSql,
  extractSqlBlocksFromMarkdown,
  formatCellPreview,
  getSqlCompletions,
} from '../../sqlHelpers';
import type {
  ConfirmFn,
  DBCellValue,
  DBConnView,
  DBExportFormat,
  DBSqlExecuteResult,
  DBSqlHistoryEntry,
  DBSqlScript,
  DBSqlStatementResult,
  DBTableSummary,
  NotifyFn,
} from '../../types';
import { errorMessage } from '../../utils';
import Badge from '../Badge';
import CopyIconButton from '../CopyIconButton';
import InlineAlert from '../InlineAlert';
import Modal from '../Modal';
import SimpleMarkdown from '../SimpleMarkdown';
import LatticeLoader from '../fx/LatticeLoader';
import GradientText from '../fx/GradientText';
import TopProgressBar from '../fx/TopProgressBar';
import DBCellDrawer from './DBCellDrawer';

export interface DBSqlConsoleTabProps {
  serverId: string;
  conn: DBConnView;
  activeDatabase: string;
  tables: DBTableSummary[];
  onTitleChange?: (title: string | null) => void;
  onOpenAISettings?: () => void;
  onSchemaMaybeChanged?: () => void;
  onConfirm: ConfirmFn;
  onNotify: NotifyFn;
}

interface InspectingCell {
  columnName: string;
  columnType: string;
  value: DBCellValue;
}

interface SaveScriptModalState {
  mode: 'create' | 'rename';
  scriptId?: string;
  name: string;
  database: string;
  content: string;
  bindActive: boolean;
}

const TRAILING_TOKEN_AT_CURSOR_RE = /([`A-Za-z0-9_$]+(?:\.[`A-Za-z0-9_$]*)?)$/;
const DDL_MAYBE_RE = /\b(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i;
const MAX_HISTORY_ITEMS = 50;
const MAX_SQL_IMPORT_BYTES = 1024 * 1024; // 单文件导入上限 1 MiB
const MAX_SQL_SCRIPT_NAME_LEN = 80;

const AI_QUICK_PROMPTS = [
  '根据当前库表结构写一条常用聚合统计 SQL',
  '分析当前编辑器 SQL 的性能与索引优化建议',
  '写一条查看当前连接与慢查询状态的诊断 SQL',
];

function normalizeSqlLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function summarizeSqlPreview(sqlText: string, maxLen = 72): string {
  const compact = sqlText.replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

function sanitizeSqlFilename(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!cleaned) return 'query';
  return cleaned.length > 64 ? cleaned.slice(0, 64) : cleaned;
}

function triggerSqlFileDownload(filename: string, content: string): void {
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

function canExportSelectStatement(stmt: DBSqlStatementResult): boolean {
  if (!stmt.isQuery || !stmt.statement.trim()) return false;
  const check = detectClientDangerousSql(stmt.statement);
  if (check.isWrite || check.isDangerous) return false;
  const stripped = stmt.statement
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(?:^|\n)\s*(?:--|#).*$/gm, ' ')
    .trim();
  return /^(?:\(\s*)?(?:SELECT|WITH)\b/i.test(stripped);
}

const EMPTY_STR_LIST: readonly string[] = [];
const EMPTY_ROWS_LIST: readonly (readonly DBCellValue[])[] = [];

interface SqlResultGridProps {
  columns: readonly string[];
  columnTypes: readonly string[];
  rows: readonly (readonly DBCellValue[])[];
  onInspectCell: (cell: InspectingCell) => void;
}

const SqlResultGridBody = memo(function SqlResultGridBody({
  columns,
  columnTypes,
  rows,
  onInspectCell,
}: SqlResultGridProps) {
  if (rows.length === 0) {
    return (
      <tbody className="divide-y divide-line">
        <tr>
          <td colSpan={columns.length + 1} className="py-12 text-center text-xs text-fg-3">
            查询结果为空（0 行）
          </td>
        </tr>
      </tbody>
    );
  }

  return (
    <tbody className="divide-y divide-line">
      {rows.map((row, rIdx) => (
        <tr key={rIdx} className="hover:bg-surface-2">
          <td className="font-mono-code tabular-nums border-r border-line bg-surface-2 px-2.5 py-1.5 text-center text-xs text-fg-3 select-none">
            {rIdx + 1}
          </td>
          {columns.map((colName, cIdx) => {
            const val = cIdx < row.length ? row[cIdx] : null;
            const colType = columnTypes[cIdx] ?? '';
            const preview = formatCellPreview(val, 96);
            const openDetail = () =>
              onInspectCell({
                columnName: colName,
                columnType: colType,
                value: val,
              });

            return (
              <td
                key={cIdx}
                style={{
                  width: `var(--sql-col-${cIdx}, auto)`,
                  minWidth: `var(--sql-col-${cIdx}, 110px)`,
                  maxWidth: `var(--sql-col-${cIdx}, 320px)`,
                }}
                onDoubleClick={openDetail}
                className="border-r border-line px-3 py-1.5 last:border-r-0"
              >
                <div className="group/cell font-mono-code flex min-h-[20px] items-center justify-between gap-1.5 text-xs">
                  {preview.isNull ? (
                    <Badge tone="neutral" mono className="h-[18px] px-1.5 text-fg-3 select-text">
                      NULL
                    </Badge>
                  ) : (
                    <span className="flex min-w-0 items-center gap-1.5 truncate select-text">
                      {preview.isJson && (
                        <Badge tone="accent" mono className="h-[18px] px-1">
                          JSON
                        </Badge>
                      )}
                      <span
                        title={
                          preview.truncated
                            ? '双击或点击右侧按钮查看完整内容 / 格式化 JSON'
                            : preview.text
                        }
                        className={`truncate ${
                          typeof val === 'number' || typeof val === 'boolean'
                            ? 'text-accent-fg'
                            : 'text-fg'
                        }`}
                      >
                        {preview.text}
                      </span>
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={`展开查看 ${colName} 单元格详情`}
                    title="查看完整内容 / JSON 格式化"
                    onClick={(e) => {
                      e.stopPropagation();
                      openDetail();
                    }}
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-3 opacity-0 transition group-hover/cell:opacity-100 focus-visible:opacity-100 hover:bg-surface hover:text-accent-fg"
                  >
                    <Maximize2 className="h-3 w-3" />
                  </button>
                </div>
              </td>
            );
          })}
        </tr>
      ))}
    </tbody>
  );
});

const SqlResultGrid = memo(function SqlResultGrid({
  columns,
  columnTypes,
  rows,
  onInspectCell,
}: SqlResultGridProps) {
  const [colWidths, setColWidths] = useState<Record<number, number>>({});
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setColWidths({});
  }, [columns]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const startColResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, colIdx: number) => {
      e.preventDefault();
      e.stopPropagation();
      dragCleanupRef.current?.();

      const thEl = e.currentTarget.parentElement;
      const startWidth =
        colWidths[colIdx] ?? Math.round(thEl?.getBoundingClientRect().width ?? 150);
      const startX = e.clientX;
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onMove = (ev: PointerEvent) => {
        const nextW = Math.max(72, Math.min(960, Math.round(startWidth + (ev.clientX - startX))));
        setColWidths((prev) => (prev[colIdx] === nextW ? prev : { ...prev, [colIdx]: nextW }));
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
    },
    [colWidths],
  );

  const tableColVars = useMemo<CSSProperties>(() => {
    const vars: Record<string, string> = {};
    for (const [k, w] of Object.entries(colWidths)) {
      vars[`--sql-col-${k}`] = `${w}px`;
    }
    return vars as CSSProperties;
  }, [colWidths]);

  return (
    <table style={tableColVars} className="w-full border-collapse text-left text-xs">
      <thead className="dv-thead-sticky sticky top-0 z-10 bg-surface-2 text-xs font-semibold text-fg-2">
        <tr>
          <th className="w-11 border-r border-line px-2.5 py-2 text-center text-fg-3 select-none">
            #
          </th>
          {columns.map((colName, cIdx) => {
            const colType = columnTypes[cIdx] ?? '';
            return (
              <th
                key={`${colName}-${cIdx}`}
                style={{
                  width: `var(--sql-col-${cIdx}, auto)`,
                  minWidth: `var(--sql-col-${cIdx}, 110px)`,
                  maxWidth: `var(--sql-col-${cIdx}, 320px)`,
                }}
                className="relative whitespace-nowrap border-r border-line px-3 py-2 last:border-r-0"
              >
                <div className="font-mono-code truncate pr-1 font-semibold text-fg">
                  {colName}
                </div>
                {colType && (
                  <div className="font-mono-code truncate pr-1 text-caption font-normal text-fg-3">
                    {colType}
                  </div>
                )}
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`调整列 ${colName} 宽度`}
                  title="拖拽调整列宽（双击恢复默认宽度）"
                  onPointerDown={(e) => startColResize(e, cIdx)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setColWidths((prev) => {
                      if (!(cIdx in prev)) return prev;
                      const copy = { ...prev };
                      delete copy[cIdx];
                      return copy;
                    });
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className="absolute right-0 top-0 bottom-0 z-10 w-1.5 cursor-col-resize select-none touch-none hover:bg-accent/45 active:bg-accent"
                />
              </th>
            );
          })}
        </tr>
      </thead>
      <SqlResultGridBody
        columns={columns}
        columnTypes={columnTypes}
        rows={rows}
        onInspectCell={onInspectCell}
      />
    </table>
  );
});

export default function DBSqlConsoleTab({
  serverId,
  conn,
  activeDatabase,
  tables,
  onTitleChange,
  onOpenAISettings,
  onSchemaMaybeChanged,
  onConfirm,
  onNotify,
}: DBSqlConsoleTabProps) {
  const [sql, setSql] = useState('SELECT NOW() AS server_time, VERSION() AS mysql_version;');
  const [cursorPos, setCursorPos] = useState(0);
  const [hasSelection, setHasSelection] = useState(false);
  const [completionDismissedAt, setCompletionDismissedAt] = useState<number>(-1);

  const [executing, setExecuting] = useState(false);
  const [execError, setExecError] = useState('');
  const [lastAttemptSql, setLastAttemptSql] = useState('');
  const [execResult, setExecResult] = useState<DBSqlExecuteResult | null>(null);
  const [activeResultIdx, setActiveResultIdx] = useState(0);

  // 持久化 SQL 脚本库与执行历史状态
  const [scripts, setScripts] = useState<DBSqlScript[]>([]);
  const [loadingScripts, setLoadingScripts] = useState(false);
  const [activeScriptId, setActiveScriptId] = useState<string | null>(null);
  const [draftFileName, setDraftFileName] = useState('');
  const [scriptsOpen, setScriptsOpen] = useState(false);
  const [scriptSearch, setScriptSearch] = useState('');
  const [savingScript, setSavingScript] = useState(false);
  const [saveModal, setSaveModal] = useState<SaveScriptModalState | null>(null);

  const [history, setHistory] = useState<DBSqlHistoryEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  const [columnsByTable, setColumnsByTable] = useState<Record<string, string[]>>({});
  const [inspectCell, setInspectCell] = useState<InspectingCell | null>(null);

  // AI 辅助写 SQL / 解读报错状态
  const [aiOpen, setAiOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiModel, setAiModel] = useState('');
  const [aiReply, setAiReply] = useState('');
  const [aiError, setAiError] = useState('');
  const [aiUnconfigured, setAiUnconfigured] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const importFileInputRef = useRef<HTMLInputElement>(null);
  const scriptsPopoverRef = useRef<HTMLDivElement>(null);
  const historyPopoverRef = useRef<HTMLDivElement>(null);
  const execSeqRef = useRef(0);
  const execAbortRef = useRef<AbortController | null>(null);
  const aiSeqRef = useRef(0);
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiStreamBufRef = useRef('');
  const aiRafRef = useRef(0);
  const inflightTableColsRef = useRef<Set<string>>(new Set());
  const connScopeRef = useRef(`${serverId}\0${conn.id}`);
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;

  const connScope = `${serverId}\0${conn.id}`;
  connScopeRef.current = connScope;

  const closeScriptsPopover = useCallback(() => setScriptsOpen(false), []);
  const closeHistoryPopover = useCallback(() => setHistoryOpen(false), []);
  useClickOutside(scriptsPopoverRef, scriptsOpen, closeScriptsPopover);
  useClickOutside(historyPopoverRef, historyOpen, closeHistoryPopover);
  useEscapeKey(scriptsOpen, closeScriptsPopover);
  useEscapeKey(historyOpen, closeHistoryPopover);

  const abortAiStream = useCallback(() => {
    if (aiRafRef.current) {
      window.cancelAnimationFrame(aiRafRef.current);
      aiRafRef.current = 0;
    }
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
    aiStreamBufRef.current = '';
  }, []);

  const abortSqlExec = useCallback(() => {
    if (execAbortRef.current) {
      execAbortRef.current.abort();
      execAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      abortSqlExec();
      abortAiStream();
    };
  }, [abortSqlExec, abortAiStream]);

  // 切换主机或数据库连接时，立即终止在途请求、重置状态并重新加载该连接的持久化脚本与历史
  useEffect(() => {
    execSeqRef.current++;
    aiSeqRef.current++;
    abortSqlExec();
    abortAiStream();
    setExecuting(false);
    setExecError('');
    setExecResult(null);
    setActiveResultIdx(0);
    setScripts([]);
    setActiveScriptId(null);
    setDraftFileName('');
    setScriptsOpen(false);
    setScriptSearch('');
    setSaveModal(null);
    setHistory([]);
    setHistoryOpen(false);
    setInspectCell(null);
    setAiBusy(false);
    setAiReply('');
    setAiError('');
    setAiUnconfigured(false);
    onTitleChangeRef.current?.(null);

    const capturedScope = connScope;
    const ctrl = new AbortController();
    setLoadingScripts(true);
    setLoadingHistory(true);

    api
      .listDBSqlScripts(serverId, conn.id, ctrl.signal)
      .then((list) => {
        if (ctrl.signal.aborted || connScopeRef.current !== capturedScope) return;
        setScripts(list);
      })
      .catch(() => {
        // 静默回退为空列表，不阻塞 SQL 执行
      })
      .finally(() => {
        if (!ctrl.signal.aborted && connScopeRef.current === capturedScope) {
          setLoadingScripts(false);
        }
      });

    api
      .listDBSqlHistory(serverId, conn.id, ctrl.signal)
      .then((list) => {
        if (ctrl.signal.aborted || connScopeRef.current !== capturedScope) return;
        setHistory(list);
      })
      .catch(() => {
        // 静默回退为空历史
      })
      .finally(() => {
        if (!ctrl.signal.aborted && connScopeRef.current === capturedScope) {
          setLoadingHistory(false);
        }
      });

    return () => {
      ctrl.abort();
    };
  }, [connScope, serverId, conn.id, abortSqlExec, abortAiStream]);

  // 切换数据库时重置缓存的列字典
  const dbScope = `${connScope}\0${activeDatabase}`;
  const dbScopeRef = useRef(dbScope);
  dbScopeRef.current = dbScope;
  useEffect(() => {
    inflightTableColsRef.current.clear();
    setColumnsByTable({});
  }, [dbScope]);

  const tableNames = useMemo(() => tables.map((t) => t.name), [tables]);

  // 当前光标处的词缀与补全候选
  const cursorTokenInfo = useMemo(() => {
    if (hasSelection || cursorPos <= 0 || cursorPos > sql.length || completionDismissedAt === cursorPos) {
      return { rawToken: '', tokenStart: cursorPos };
    }
    const before = sql.slice(0, cursorPos);
    const m = TRAILING_TOKEN_AT_CURSOR_RE.exec(before);
    if (!m || !m[1]) {
      return { rawToken: '', tokenStart: cursorPos };
    }
    return {
      rawToken: m[1],
      tokenStart: cursorPos - m[1].length,
    };
  }, [sql, cursorPos, hasSelection, completionDismissedAt]);

  // 当用户输入 table. 或在 SQL 中引用已知表时，防抖 220ms 按需懒加载该表字段以提供精准的 table.column 补全，避免敲击期间高频触发 SSH RPC
  useEffect(() => {
    if (!activeDatabase || tableNames.length === 0) return;
    const capturedScope = dbScope;
    const timer = window.setTimeout(() => {
      if (dbScopeRef.current !== capturedScope) return;
      const candidates = new Set<string>();

      const dotIdx = cursorTokenInfo.rawToken.indexOf('.');
      if (dotIdx > 0) {
        const tblPart = cursorTokenInfo.rawToken.slice(0, dotIdx).replace(/`/g, '').toLowerCase();
        const matched = tableNames.find((t) => t.toLowerCase() === tblPart);
        if (matched) candidates.add(matched);
      }

      const tableRefRe = /\b(?:FROM|JOIN|UPDATE|INTO)\s+`?([A-Za-z0-9_$]+)`?/gi;
      let m: RegExpExecArray | null;
      while ((m = tableRefRe.exec(sql)) !== null && candidates.size < 4) {
        const refLower = m[1].toLowerCase();
        const matched = tableNames.find((t) => t.toLowerCase() === refLower);
        if (matched) candidates.add(matched);
      }

      for (const tbl of candidates) {
        if (columnsByTable[tbl] || inflightTableColsRef.current.has(tbl)) continue;
        inflightTableColsRef.current.add(tbl);
        api
          .inspectDBTable(serverId, conn.id, activeDatabase, tbl)
          .then((detail) => {
            if (dbScopeRef.current !== capturedScope) return;
            const cols = detail.columns.map((c) => c.name);
            setColumnsByTable((prev) => ({ ...prev, [tbl]: cols }));
          })
          .catch(() => {
            if (dbScopeRef.current === capturedScope) {
              inflightTableColsRef.current.delete(tbl);
            }
          });
      }
    }, 220);

    return () => {
      window.clearTimeout(timer);
    };
  }, [activeDatabase, dbScope, serverId, conn.id, tableNames, cursorTokenInfo.rawToken, sql, columnsByTable]);

  const completions = useMemo(() => {
    if (!cursorTokenInfo.rawToken) return [];
    const list = getSqlCompletions(cursorTokenInfo.rawToken, tableNames, columnsByTable);
    return list.filter((item) => item !== cursorTokenInfo.rawToken).slice(0, 8);
  }, [cursorTokenInfo.rawToken, tableNames, columnsByTable]);

  const syncSelectionState = () => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    setCursorPos(end);
    setHasSelection(start !== end && el.value.slice(start, end).trim().length > 0);
  };

  const acceptCompletion = (candidate: string) => {
    const start = cursorTokenInfo.tokenStart;
    const end = cursorPos;
    const nextSql = `${sql.slice(0, start)}${candidate}${sql.slice(end)}`;
    const nextCursor = start + candidate.length;
    setSql(nextSql);
    setCursorPos(nextCursor);
    setHasSelection(false);
    setCompletionDismissedAt(-1);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const getTargetSqlToExecute = (): { targetSql: string; isPartial: boolean } => {
    const el = textareaRef.current;
    if (el) {
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (start !== end) {
        const selected = sql.slice(start, end).trim();
        if (selected.length > 0) {
          return { targetSql: selected, isPartial: true };
        }
      }
    }
    return { targetSql: sql.trim(), isPartial: false };
  };

  const executeSqlNow = useCallback(async () => {
    if (executing) return;
    const { targetSql } = getTargetSqlToExecute();
    if (!targetSql) {
      onNotify(false, '请先输入需要执行的 SQL 语句');
      return;
    }

    const effectiveDb = activeDatabase || conn.defaultDatabase || '';
    const precheck = detectClientDangerousSql(targetSql);

    if (conn.readOnly && precheck.isWrite) {
      setExecError(
        '当前连接已开启「只读保护锁」，已拦截写操作或结构变更语句。如需执行，请先在顶部工具栏解锁只读保护。',
      );
      onNotify(false, '只读保护锁已开启，禁止执行写入 SQL');
      return;
    }

    const startScope = connScopeRef.current;
    let confirmedDanger = false;

    if (precheck.isDangerous) {
      const snippet = targetSql.length > 260 ? `${targetSql.slice(0, 260)}…` : targetSql;
      const ok = await onConfirm(
        '高危 SQL 执行确认',
        `${precheck.reason || '检测到高危 SQL 语句'}：\n\n${snippet}\n\n目标连接：${conn.name}${
          effectiveDb ? ` / ${effectiveDb}` : ''
        }\n确认继续执行吗？`,
        {
          confirmLabel: '长按确认执行',
          danger: true,
          holdToConfirm: true,
        },
      );
      if (!ok || connScopeRef.current !== startScope) return;
      confirmedDanger = true;
    }

    const runWithConfirmFlag = async (confirmDangerous: boolean): Promise<void> => {
      abortSqlExec();
      const ctrl = new AbortController();
      execAbortRef.current = ctrl;
      const seq = ++execSeqRef.current;

      setExecuting(true);
      setExecError('');
      setLastAttemptSql(targetSql);

      try {
        const res = await api.executeDBSql(
          serverId,
          conn.id,
          {
            database: effectiveDb || undefined,
            sql: targetSql,
            maxRows: 500,
            confirmDangerous,
          },
          ctrl.signal,
        );
        if (seq !== execSeqRef.current || connScopeRef.current !== startScope) return;

        setExecResult(res);
        setActiveResultIdx(0);

        const nowIso = new Date().toISOString();
        const stmtCount = Math.max(1, res.results.length);
        setHistory((prev) => {
          const cleanTarget = normalizeSqlLineEndings(targetSql).trim();
          const head = prev[0];
          if (head && head.database === effectiveDb && head.sql === cleanTarget) {
            return [
              {
                ...head,
                durationMs: res.totalDurationMs,
                statementCount: stmtCount,
                executedAt: nowIso,
              },
              ...prev.slice(1),
            ];
          }
          return [
            {
              id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              serverId,
              connId: conn.id,
              database: effectiveDb,
              sql: cleanTarget,
              durationMs: res.totalDurationMs,
              statementCount: stmtCount,
              executedAt: nowIso,
            },
            ...prev,
          ].slice(0, MAX_HISTORY_ITEMS);
        });

        // 后台回拉持久化历史，同步后端记录的真实 ID 与时间
        api
          .listDBSqlHistory(serverId, conn.id)
          .then((list) => {
            if (connScopeRef.current === startScope) {
              setHistory(list);
            }
          })
          .catch(() => {
            // 保持乐观更新的历史即可
          });

        if (DDL_MAYBE_RE.test(targetSql)) {
          onSchemaMaybeChanged?.();
        }
      } catch (err) {
        if (seq !== execSeqRef.current || connScopeRef.current !== startScope || isAbortError(err)) {
          return;
        }
        // 后端二次拦截到 409 dangerous_sql 时自动衔接到长按确认框重试
        if (
          !confirmDangerous &&
          err instanceof ApiError &&
          (err.status === 409 || err.code === 'dangerous_sql')
        ) {
          setExecuting(false);
          const ok = await onConfirm(
            '高危 SQL 执行确认',
            `${err.message}\n\n如确认无误，请长按下方按钮继续执行。`,
            {
              confirmLabel: '长按确认执行',
              danger: true,
              holdToConfirm: true,
            },
          );
          if (ok && connScopeRef.current === startScope) {
            await runWithConfirmFlag(true);
          }
          return;
        }
        setExecError(errorMessage(err, 'SQL 执行失败'));
      } finally {
        if (seq === execSeqRef.current) {
          setExecuting(false);
        }
      }
    };

    await runWithConfirmFlag(confirmedDanger);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    executing,
    sql,
    activeDatabase,
    conn.id,
    conn.name,
    conn.defaultDatabase,
    conn.readOnly,
    serverId,
    onConfirm,
    onNotify,
    onSchemaMaybeChanged,
    abortSqlExec,
  ]);

  const exportDb = activeDatabase || conn.defaultDatabase || '';

  const activeScript = useMemo(
    () => scripts.find((s) => s.id === activeScriptId) ?? null,
    [scripts, activeScriptId],
  );

  const isScriptDirty = useMemo(
    () =>
      Boolean(
        activeScript &&
          normalizeSqlLineEndings(sql) !== normalizeSqlLineEndings(activeScript.content),
      ),
    [activeScript, sql],
  );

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

  const confirmDiscardDirtyScript = useCallback(
    async (actionLabel: string): Promise<boolean> => {
      if (!isScriptDirty || !activeScript) return true;
      return onConfirm(
        actionLabel,
        `当前脚本「${activeScript.name}」有未保存的修改，继续后将覆盖编辑器内容。确认继续吗？`,
        { confirmLabel: '覆盖当前内容' },
      );
    },
    [isScriptDirty, activeScript, onConfirm],
  );

  const openSaveAsModal = useCallback(
    (opts?: { content?: string; database?: string; suggestedName?: string; bindActive?: boolean }) => {
      const targetContent = opts?.content ?? sql;
      if (!targetContent.trim()) {
        onNotify(false, 'SQL 内容为空，无法保存脚本');
        return;
      }
      const fallbackName =
        opts?.suggestedName ||
        draftFileName ||
        (activeScript ? `${activeScript.name} 副本` : exportDb ? `${exportDb}_查询` : '常用查询');
      setSaveModal({
        mode: 'create',
        name: fallbackName.slice(0, MAX_SQL_SCRIPT_NAME_LEN),
        database: opts?.database ?? exportDb,
        content: targetContent,
        bindActive: opts?.bindActive ?? true,
      });
    },
    [sql, draftFileName, activeScript, exportDb, onNotify],
  );

  const handleQuickSave = useCallback(async () => {
    if (savingScript) return;
    if (!sql.trim()) {
      onNotify(false, 'SQL 内容为空，无法保存脚本');
      return;
    }
    if (!activeScript) {
      openSaveAsModal({ content: sql, database: exportDb, bindActive: true });
      return;
    }

    const capturedScope = connScopeRef.current;
    setSavingScript(true);
    try {
      const updated = await api.updateDBSqlScript(serverId, conn.id, activeScript.id, {
        name: activeScript.name,
        database: activeScript.database || exportDb,
        content: sql,
      });
      if (connScopeRef.current !== capturedScope) return;
      setScripts((prev) => [updated, ...prev.filter((item) => item.id !== updated.id)]);
      onTitleChangeRef.current?.(updated.name);
      onNotify(true, `已保存脚本「${updated.name}」`);
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        if (err instanceof ApiError && err.status === 404) {
          setActiveScriptId(null);
          setScripts((prev) => prev.filter((item) => item.id !== activeScript.id));
          onTitleChangeRef.current?.(null);
          onNotify(false, '原脚本已被删除，请重新命名保存');
          openSaveAsModal({
            content: sql,
            database: activeScript.database || exportDb,
            suggestedName: activeScript.name,
            bindActive: true,
          });
          return;
        }
        onNotify(false, errorMessage(err, '保存 SQL 脚本失败'));
      }
    } finally {
      if (connScopeRef.current === capturedScope) {
        setSavingScript(false);
      }
    }
  }, [savingScript, sql, activeScript, openSaveAsModal, exportDb, serverId, conn.id, onNotify]);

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
    setSavingScript(true);
    try {
      if (saveModal.mode === 'rename' && saveModal.scriptId) {
        const updated = await api.updateDBSqlScript(serverId, conn.id, saveModal.scriptId, {
          name: trimmedName,
          database: saveModal.database.trim(),
          content: saveModal.content,
        });
        if (connScopeRef.current !== capturedScope) return;
        setScripts((prev) => [updated, ...prev.filter((item) => item.id !== updated.id)]);
        if (activeScriptId === updated.id) {
          onTitleChangeRef.current?.(updated.name);
        }
        setSaveModal(null);
        onNotify(true, `已重命名脚本为「${updated.name}」`);
      } else {
        const created = await api.createDBSqlScript(serverId, conn.id, {
          name: trimmedName,
          database: saveModal.database.trim(),
          content: saveModal.content,
        });
        if (connScopeRef.current !== capturedScope) return;
        setScripts((prev) => [created, ...prev]);
        if (saveModal.bindActive) {
          setActiveScriptId(created.id);
          setDraftFileName('');
          onTitleChangeRef.current?.(created.name);
        }
        setSaveModal(null);
        onNotify(true, `已保存 SQL 脚本「${created.name}」`);
      }
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        if (saveModal.mode === 'rename' && saveModal.scriptId && err instanceof ApiError && err.status === 404) {
          const deletedId = saveModal.scriptId;
          setScripts((prev) => prev.filter((item) => item.id !== deletedId));
          if (activeScriptId === deletedId) {
            setActiveScriptId(null);
            onTitleChangeRef.current?.(null);
          }
          setSaveModal(null);
          onNotify(false, '目标脚本已被删除');
          return;
        }
        onNotify(false, errorMessage(err, '保存 SQL 脚本失败'));
      }
    } finally {
      if (connScopeRef.current === capturedScope) {
        setSavingScript(false);
      }
    }
  };

  const handleLoadScript = async (script: DBSqlScript) => {
    if (script.id !== activeScriptId) {
      const ok = await confirmDiscardDirtyScript('加载已存脚本');
      if (!ok) return;
    }
    setSql(script.content);
    setCursorPos(script.content.length);
    setHasSelection(false);
    setCompletionDismissedAt(-1);
    setActiveScriptId(script.id);
    setDraftFileName('');
    setScriptsOpen(false);
    onTitleChangeRef.current?.(script.name);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleDeleteScript = async (script: DBSqlScript) => {
    const capturedScope = connScopeRef.current;
    const ok = await onConfirm(
      '删除 SQL 脚本',
      `确定删除已保存的 SQL 脚本「${script.name}」吗？此操作不可撤销。`,
      { confirmLabel: '删除脚本', danger: true },
    );
    if (!ok || connScopeRef.current !== capturedScope) return;
    try {
      await api.deleteDBSqlScript(serverId, conn.id, script.id);
      if (connScopeRef.current !== capturedScope) return;
      setScripts((prev) => prev.filter((item) => item.id !== script.id));
      if (activeScriptId === script.id) {
        setActiveScriptId(null);
        onTitleChangeRef.current?.(null);
      }
      onNotify(true, `已删除脚本「${script.name}」`);
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        onNotify(false, errorMessage(err, '删除 SQL 脚本失败'));
      }
    }
  };

  const handleLoadHistoryEntry = async (entry: DBSqlHistoryEntry) => {
    const ok = await confirmDiscardDirtyScript('加载历史 SQL');
    if (!ok) return;
    setSql(entry.sql);
    setCursorPos(entry.sql.length);
    setHasSelection(false);
    setCompletionDismissedAt(-1);
    setActiveScriptId(null);
    setDraftFileName('');
    setHistoryOpen(false);
    onTitleChangeRef.current?.(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleClearHistory = async () => {
    const capturedScope = connScopeRef.current;
    const ok = await onConfirm(
      '清空执行历史',
      `确定清空当前连接「${conn.name}」保存的 ${history.length} 条 SQL 执行历史吗？`,
      { confirmLabel: '清空历史', danger: true },
    );
    if (!ok || connScopeRef.current !== capturedScope) return;
    try {
      await api.clearDBSqlHistory(serverId, conn.id);
      if (connScopeRef.current !== capturedScope) return;
      setHistory([]);
      setHistoryOpen(false);
      onNotify(true, '已清空 SQL 执行历史');
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        onNotify(false, errorMessage(err, '清空执行历史失败'));
      }
    }
  };

  const handleImportSqlFile = async (e: ReactChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (file.size === 0) {
      onNotify(false, '导入的 SQL 文件为空');
      return;
    }
    if (file.size > MAX_SQL_IMPORT_BYTES) {
      onNotify(false, 'SQL 文件超过 1 MB 上限，请拆分后再导入编辑器');
      return;
    }

    const capturedScope = connScopeRef.current;
    try {
      const buf = await file.arrayBuffer();
      if (connScopeRef.current !== capturedScope) return;
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0) {
          onNotify(false, '文件包含二进制内容，请导入纯文本 UTF-8 格式的 .sql 文件');
          return;
        }
      }
      const decoded = normalizeSqlLineEndings(
        new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/^\uFEFF/, ''),
      );
      if (!decoded.trim()) {
        onNotify(false, '导入的 SQL 文件无有效内容');
        return;
      }

      const ok = await confirmDiscardDirtyScript('导入本地 .sql 文件');
      if (!ok || connScopeRef.current !== capturedScope) return;

      const baseName = file.name.replace(/\.(sql|txt)$/i, '').trim().slice(0, MAX_SQL_SCRIPT_NAME_LEN);
      setSql(decoded);
      setCursorPos(decoded.length);
      setHasSelection(false);
      setCompletionDismissedAt(-1);
      setActiveScriptId(null);
      setDraftFileName(baseName);
      onTitleChangeRef.current?.(baseName || null);
      onNotify(true, `已导入「${file.name}」，按 Ctrl+S 可保存到脚本库`);
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        onNotify(false, errorMessage(err, '读取本地 .sql 文件失败'));
      }
    }
  };

  const handleExportCurrentSql = () => {
    if (!sql.trim()) {
      onNotify(false, '编辑器内容为空，无法导出 .sql 文件');
      return;
    }
    const base = sanitizeSqlFilename(activeScript?.name || draftFileName || exportDb || 'query');
    const filename = `${base}.sql`;
    triggerSqlFileDownload(filename, sql);
    onNotify(true, `已导出 ${filename}`);
  };

  const refreshScriptsSilent = useCallback(() => {
    const capturedScope = connScopeRef.current;
    api
      .listDBSqlScripts(serverId, conn.id)
      .then((list) => {
        if (connScopeRef.current === capturedScope) {
          setScripts(list);
        }
      })
      .catch(() => {
        // 静默忽略刷新失败，保留当前列表
      });
  }, [serverId, conn.id]);

  const refreshHistorySilent = useCallback(() => {
    const capturedScope = connScopeRef.current;
    api
      .listDBSqlHistory(serverId, conn.id)
      .then((list) => {
        if (connScopeRef.current === capturedScope) {
          setHistory(list);
        }
      })
      .catch(() => {
        // 静默忽略刷新失败，保留当前历史
      });
  }, [serverId, conn.id]);

  const handleEditorKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void executeSqlNow();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void handleQuickSave();
      return;
    }

    if (e.key === 'Escape' && completions.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      setCompletionDismissedAt(cursorPos);
      return;
    }

    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (completions.length > 0 && !hasSelection) {
        e.preventDefault();
        acceptCompletion(completions[0]);
        return;
      }
      if (!hasSelection) {
        e.preventDefault();
        const el = e.currentTarget;
        const pos = el.selectionStart ?? cursorPos;
        const nextSql = `${sql.slice(0, pos)}  ${sql.slice(pos)}`;
        const nextPos = pos + 2;
        setSql(nextSql);
        setCursorPos(nextPos);
        requestAnimationFrame(() => {
          el.setSelectionRange(nextPos, nextPos);
        });
      }
    }
  };

  const scheduleAiDelta = useCallback((delta: string) => {
    aiStreamBufRef.current += delta;
    if (!aiRafRef.current) {
      aiRafRef.current = window.requestAnimationFrame(() => {
        aiRafRef.current = 0;
        setAiReply(aiStreamBufRef.current);
      });
    }
  }, []);

  const runAiAssist = useCallback(
    async (opts?: { customQuestion?: string; explainLastError?: boolean }) => {
      const questionText = (opts?.customQuestion ?? aiPrompt).trim();
      const sqlContext = (opts?.explainLastError ? lastAttemptSql || sql : sql).trim();
      const errContext = opts?.explainLastError ? execError.trim() : execError.trim() || undefined;

      if (!questionText && !errContext && !sqlContext) {
        setAiError('请输入自然语言需求，或在编辑器中填写需要分析的 SQL');
        return;
      }

      abortAiStream();
      const ctrl = new AbortController();
      aiAbortRef.current = ctrl;
      const seq = ++aiSeqRef.current;
      const startScope = connScopeRef.current;

      setAiOpen(true);
      setAiBusy(true);
      setAiError('');
      setAiUnconfigured(false);
      setAiReply('');

      try {
        const res = await api.assistDBSqlStream(
          serverId,
          conn.id,
          {
            database: activeDatabase || conn.defaultDatabase || undefined,
            sql: sqlContext || undefined,
            errorText: errContext,
            question:
              questionText ||
              (opts?.explainLastError
                ? '请解读这条 MySQL 报错原因，并给出修正后的可执行 SQL 代码块'
                : '请结合当前库表结构审阅并优化这条 SQL'),
          },
          {
            signal: ctrl.signal,
            onMeta: (m) => {
              if (seq === aiSeqRef.current && m.model) {
                setAiModel(m.model);
              }
            },
            onDelta: (delta) => {
              if (seq === aiSeqRef.current) {
                scheduleAiDelta(delta);
              }
            },
          },
        );
        if (seq !== aiSeqRef.current || connScopeRef.current !== startScope) return;
        setAiReply(res.reply);
        if (res.model) setAiModel(res.model);
      } catch (err) {
        if (seq !== aiSeqRef.current || connScopeRef.current !== startScope || isAbortError(err)) {
          return;
        }
        if (err instanceof ApiError && err.status === 428) {
          setAiUnconfigured(true);
        }
        setAiError(errorMessage(err, 'AI SQL 助手请求失败'));
      } finally {
        if (seq === aiSeqRef.current) {
          if (aiRafRef.current) {
            window.cancelAnimationFrame(aiRafRef.current);
            aiRafRef.current = 0;
          }
          aiAbortRef.current = null;
          aiStreamBufRef.current = '';
          setAiBusy(false);
        }
      }
    },
    [
      aiPrompt,
      lastAttemptSql,
      sql,
      execError,
      abortAiStream,
      serverId,
      conn.id,
      conn.defaultDatabase,
      activeDatabase,
      scheduleAiDelta,
    ],
  );

  const handleStopAi = () => {
    const partial = aiStreamBufRef.current;
    aiSeqRef.current++;
    abortAiStream();
    setAiBusy(false);
    if (partial) {
      setAiReply(`${partial}\n\n*（已手动停止生成）*`);
    }
  };

  const applyAiSqlBlock = (block: string, mode: 'replace' | 'append') => {
    const clean = block.trim();
    if (!clean) return;
    if (mode === 'append' && sql.trim()) {
      const next = `${sql.trimEnd()}\n\n${clean}`;
      setSql(next);
      setCursorPos(next.length);
    } else {
      setSql(clean);
      setCursorPos(clean.length);
    }
    setHasSelection(false);
    setCompletionDismissedAt(-1);
    onNotify(true, mode === 'append' ? '已追加 SQL 到编辑器末尾' : '已将 SQL 填入编辑器');
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const handleInspectCell = useCallback((cell: InspectingCell) => {
    setInspectCell(cell);
  }, []);

  const aiSqlBlocks = useMemo(() => extractSqlBlocksFromMarkdown(aiReply), [aiReply]);

  const activeStmtResult: DBSqlStatementResult | undefined =
    execResult?.results[activeResultIdx] ?? execResult?.results[0];
  const showExportLinks = Boolean(
    exportDb && activeStmtResult && canExportSelectStatement(activeStmtResult),
  );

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
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      <input
        ref={importFileInputRef}
        type="file"
        accept=".sql,.txt,text/plain,application/sql"
        className="hidden"
        onChange={(e) => void handleImportSqlFile(e)}
      />

      {/* 1. 单行紧凑 SQL 工具栏（40px 高 + 统一 28px 控件，支持脚本库/持久化历史/.sql 读写） */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            disabled={executing || !sql.trim()}
            onClick={() => void executeSqlNow()}
            title={hasSelection ? '执行选中 SQL (Ctrl+Enter)' : '执行 SQL (Ctrl+Enter)'}
            className="dv-btn-primary h-7 shrink-0 px-3 text-xs"
          >
            {executing ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Play className="h-3 w-3 fill-current" />
            )}
            <span>{hasSelection ? '执行选中' : '执行'}</span>
          </button>

          {executing && (
            <button
              type="button"
              onClick={() => {
                execSeqRef.current++;
                abortSqlExec();
                setExecuting(false);
              }}
              className="dv-btn-danger h-7 shrink-0 px-2.5 text-xs"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              取消
            </button>
          )}

          <button
            type="button"
            disabled={savingScript || !sql.trim()}
            onClick={() => void handleQuickSave()}
            title={
              activeScript
                ? `覆盖保存脚本「${activeScript.name}」(Ctrl+S)`
                : '将当前 SQL 保存到脚本库 (Ctrl+S)'
            }
            className={`${
              isScriptDirty ? 'dv-btn-tint' : 'dv-btn-secondary'
            } h-7 shrink-0 px-2.5 text-xs`}
          >
            {savingScript ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5 text-accent-fg" />
            )}
            <span>保存</span>
            {isScriptDirty && (
              <span
                aria-label="有未保存更改"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
              />
            )}
          </button>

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
              className={`${
                scriptsOpen ? 'dv-btn-tint' : 'dv-btn-secondary'
              } h-7 px-2.5 text-xs`}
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
                    disabled={!sql.trim()}
                    onClick={() => {
                      setScriptsOpen(false);
                      openSaveAsModal({ content: sql, database: exportDb, bindActive: true });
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
                              onClick={() => void handleLoadScript(item)}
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
                                    mono
                                    className="h-[18px] shrink-0 px-1.5"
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
                                  setSaveModal({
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
              className={`${
                historyOpen ? 'dv-btn-tint' : 'dv-btn-secondary'
              } h-7 px-2.5 text-xs`}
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
                            onClick={() => void handleLoadHistoryEntry(entry)}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="font-mono-code truncate text-xs text-fg">
                              {summarizeSqlPreview(entry.sql, 72)}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-fg-3">
                              {entry.database && (
                                <Badge tone="neutral" mono className="h-[18px] px-1.5">
                                  {entry.database}
                                </Badge>
                              )}
                              <span className="font-mono-code tabular-nums">
                                {entry.durationMs}ms
                              </span>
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
                              openSaveAsModal({
                                content: entry.sql,
                                database: entry.database || exportDb,
                                suggestedName: entry.database
                                  ? `${entry.database}_查询`
                                  : '历史查询',
                                bindActive: false,
                              });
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

          <button
            type="button"
            disabled={!sql}
            onClick={() => {
              setSql('');
              setCursorPos(0);
              setHasSelection(false);
              setActiveScriptId(null);
              setDraftFileName('');
              onTitleChangeRef.current?.(null);
              requestAnimationFrame(() => textareaRef.current?.focus());
            }}
            title="清空编辑器内容"
            aria-label="清空编辑器内容"
            className="dv-btn-secondary h-7 w-7 shrink-0 px-0 text-xs"
          >
            <Eraser className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={executing}
            onClick={() => importFileInputRef.current?.click()}
            title="从本地导入 .sql 文件（UTF-8，上限 1 MB）"
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            <Upload className="h-3.5 w-3.5 text-accent-fg" />
            <span>导入</span>
          </button>

          <button
            type="button"
            disabled={!sql.trim()}
            onClick={handleExportCurrentSql}
            title="将当前 SQL 导出为本地 .sql 文件"
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            <Download className="h-3.5 w-3.5 text-accent-fg" />
            <span>导出</span>
          </button>

          <button
            type="button"
            onClick={() => setAiOpen((v) => !v)}
            aria-expanded={aiOpen}
            title="AI 辅助编写 SQL 或解读报错"
            className={`group ${aiOpen ? 'dv-btn-tint h-7 px-2.5 text-xs' : 'dv-btn-secondary h-7 px-2.5 text-xs'}`}
          >
            <Sparkles className="h-3.5 w-3.5 text-accent-fg transition-transform duration-200 group-hover:rotate-12" />
            <GradientText variant="ai">AI 助手</GradientText>
            {aiOpen ? (
              <ChevronUp className="h-3 w-3" />
            ) : (
              <ChevronDown className="h-3 w-3" />
            )}
          </button>
        </div>
      </div>

      {/* 2. 可折叠 AI 辅助写 SQL / 解读报错栏 */}
      {aiOpen && (
        <div className="shrink-0 border-b border-line bg-bg px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
              <Sparkles className="h-3.5 w-3.5 text-accent-fg" />
              <span>AI SQL 助手</span>
              <span className="text-xs font-normal text-fg-3">
                （自动注入当前库 <code className="font-mono-code">{exportDb || '默认库'}</code> 表结构上下文）
              </span>
              {aiModel && (
                <Badge tone="accent" mono>
                  {aiModel}
                </Badge>
              )}
            </div>

            <div className="dv-no-scrollbar flex items-center gap-1 overflow-x-auto">
              {AI_QUICK_PROMPTS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={aiBusy}
                  onClick={() => {
                    setAiPrompt(chip);
                    void runAiAssist({ customQuestion: chip });
                  }}
                  className="shrink-0 whitespace-nowrap rounded-sm border border-line bg-surface px-2 py-0.5 text-xs text-fg-2 transition hover:border-accent hover:text-accent-fg disabled:opacity-50"
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-2 flex items-center gap-2">
            <input
              type="text"
              value={aiPrompt}
              disabled={aiBusy}
              aria-label="向 AI 描述 SQL 需求或报错问题"
              onChange={(e) => setAiPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void runAiAssist();
                }
              }}
              placeholder="输入自然语言需求（如：查询近 30 天新增用户数按天汇总）或回车分析当前 SQL…"
              className="dv-input h-8 flex-1 px-3"
            />

            {aiBusy ? (
              <button
                type="button"
                onClick={handleStopAi}
                className="dv-btn-danger h-8 shrink-0 px-3"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                停止生成
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void runAiAssist()}
                className="dv-btn-primary h-8 shrink-0 px-3"
              >
                <Send className="h-3.5 w-3.5" />
                生成 / 诊断
              </button>
            )}
          </div>

          {aiError && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <InlineAlert tone="error" mono={false} message={aiError} className="flex-1" />
              {aiUnconfigured && onOpenAISettings && (
                <button
                  type="button"
                  onClick={onOpenAISettings}
                  className="dv-btn-primary h-8 shrink-0"
                >
                  <Settings className="h-3.5 w-3.5" />
                  配置 AI 接口
                </button>
              )}
            </div>
          )}

          {(aiBusy || aiReply) && (
            <div className="dv-card mt-2.5 max-h-60 overflow-y-auto p-3">
              {aiBusy && !aiReply ? (
                <div className="flex items-center gap-2 text-xs text-fg-3">
                  <LatticeLoader />
                  <span>正在结合表结构流式生成 SQL 建议…</span>
                </div>
              ) : (
                <>
                  <SimpleMarkdown content={aiReply} />
                  {aiSqlBlocks.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-line pt-2">
                      {aiSqlBlocks.map((block, idx) => (
                        <div key={idx} className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => applyAiSqlBlock(block, 'replace')}
                            className="dv-btn-tint-xs h-6 px-2.5"
                          >
                            <ArrowDownToLine className="h-3 w-3" />
                            {aiSqlBlocks.length > 1 ? `填入编辑器 (#${idx + 1})` : '填入编辑器'}
                          </button>
                          {sql.trim() && (
                            <button
                              type="button"
                              onClick={() => applyAiSqlBlock(block, 'append')}
                              className="inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface px-2 text-xs font-medium text-fg-2 transition hover:border-accent hover:text-accent-fg"
                            >
                              追加到末尾
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* 3. 深色嵌入 SQL 代码编辑区 + 零遮挡 28px 内联补全芯片条 */}
      <div className="dv-term-panel flex shrink-0 flex-col border-b border-line">
        <textarea
          ref={textareaRef}
          aria-label="SQL 语句编辑器"
          value={sql}
          spellCheck={false}
          onChange={(e) => {
            const start = e.currentTarget.selectionStart ?? 0;
            const end = e.currentTarget.selectionEnd ?? 0;
            setSql(e.currentTarget.value);
            setCursorPos(end);
            setHasSelection(start !== end);
            setCompletionDismissedAt(-1);
          }}
          onSelect={syncSelectionState}
          onKeyUp={syncSelectionState}
          onMouseUp={syncSelectionState}
          onKeyDown={handleEditorKeyDown}
          placeholder={`-- 在此输入 MySQL 语句（支持多语句以 ; 分隔，Ctrl+Enter 执行全文或选中片段）\nSELECT * FROM \`${tableNames[0] || 'users'}\` LIMIT 50;`}
          className="font-mono-code h-40 min-h-[120px] max-h-[42vh] w-full resize-y border-0 bg-transparent px-4 py-3 text-xs leading-[1.6] text-term-fg caret-accent placeholder:text-term-muted outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/35"
        />

        {/* 固定 28px (h-7) 深色一体化非侵入式补全芯片栏（去除与页脚重复的当前库展示） */}
        <div
          aria-label="SQL 自动补全与状态栏"
          className="dv-no-scrollbar flex h-7 shrink-0 items-center justify-between gap-2 overflow-x-auto border-t border-term-line bg-term-surface px-4 text-xs"
        >
          {completions.length > 0 ? (
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="font-mono-code inline-flex h-5 shrink-0 items-center rounded-sm bg-accent-soft px-1.5 text-caption font-semibold leading-none text-accent-fg">
                Tab 补全
              </span>
              {completions.map((cand, idx) => (
                <button
                  key={cand}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => acceptCompletion(cand)}
                  className={`font-mono-code inline-flex h-5 shrink-0 items-center rounded-sm border px-2 text-xs leading-none transition ${
                    idx === 0
                      ? 'border-accent/50 bg-accent-soft font-semibold text-term-fg'
                      : 'border-term-line bg-term-surface-2 text-term-fg/85 hover:border-accent/50 hover:text-term-fg'
                  }`}
                >
                  {cand}
                </button>
              ))}
            </div>
          ) : activeScript ? (
            <div className="flex min-w-0 items-center gap-1.5 text-term-muted">
              <FileCode2 className="h-3 w-3 shrink-0 text-accent-fg" />
              <span className="truncate font-medium text-term-fg">{activeScript.name}</span>
              {isScriptDirty && (
                <span className="shrink-0 text-warning-fg">· 未保存</span>
              )}
              <span className="hidden shrink-0 sm:inline">· 按 Tab 自动补全</span>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5 text-term-muted">
              <Terminal className="h-3 w-3 shrink-0 text-term-muted" />
              <span className="truncate">
                {draftFileName ? `${draftFileName}（未保存到脚本库）` : '未保存草稿'}
                {' · '}按 Tab 补全关键字/表名 · Ctrl+S 保存
              </span>
            </div>
          )}

          <span className="font-mono-code tabular-nums shrink-0 text-xs text-term-muted">
            {hasSelection ? '已选中片段' : `${sql.length} 字符`}
          </span>
        </div>
      </div>

      {/* 4. 执行报错或结果集多标签区 */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <TopProgressBar visible={executing && execResult !== null} ariaLabel="正在执行 SQL 语句" />
        {execError && (
          <div className="shrink-0 border-b border-danger-border bg-surface px-4 py-2.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <InlineAlert tone="error" message={execError} className="min-w-0 flex-1" />
              <button
                type="button"
                disabled={aiBusy}
                onClick={() => void runAiAssist({ explainLastError: true })}
                className="dv-btn-tint h-8 shrink-0"
              >
                <Sparkles className="h-3.5 w-3.5" />
                AI 解读报错
              </button>
            </div>
          </div>
        )}

        {executing && !execResult ? (
          <div className="flex flex-1 items-center justify-center gap-2.5 text-xs text-fg-3">
            <LatticeLoader />
            <span>正在远端执行 SQL 语句…</span>
          </div>
        ) : execResult && execResult.results.length > 0 ? (
          <>
            {/* 单层对齐结果标签栏：标签仅显示结果序号与行数/影响行数，右侧仅展示当前语句耗时与导出 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface px-3.5 py-1.5">
              <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                {execResult.results.length > 1 ? (
                  <div
                    role="tablist"
                    aria-label="多语句执行结果集"
                    className="flex items-center gap-1"
                  >
                    {execResult.results.map((r, idx) => {
                      const active = idx === activeResultIdx;
                      const badgeText = r.isQuery
                        ? `${r.rows?.length ?? 0} 行`
                        : `影响 ${r.affectedRows ?? 0}`;
                      return (
                        <button
                          key={idx}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          title={`结果 ${idx + 1} · ${badgeText} · ${r.durationMs}ms`}
                          onClick={() => setActiveResultIdx(idx)}
                          className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-sm border px-2.5 text-xs leading-none transition ${
                            active
                              ? 'dv-soft-accent-hover border-accent-border bg-accent-soft text-accent-fg'
                              : 'border-transparent text-fg-2 hover:bg-sunken hover:text-fg'
                          }`}
                        >
                          <span className="font-semibold leading-none">结果 {idx + 1}</span>
                          <span
                            className={`font-mono-code tabular-nums text-xs leading-none ${
                              active ? 'text-accent-fg/80' : 'text-fg-3'
                            }`}
                          >
                            {badgeText}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : activeStmtResult ? (
                  <div className="inline-flex h-7 items-center gap-2 text-xs leading-none text-fg-2">
                    <span className="font-semibold leading-none text-fg">
                      {activeStmtResult.isQuery
                        ? `返回 ${activeStmtResult.rows?.length ?? 0} 行`
                        : `影响 ${activeStmtResult.affectedRows ?? 0} 行`}
                    </span>
                  </div>
                ) : null}

                {activeStmtResult?.truncated && (
                  <Badge tone="warning">
                    <AlertTriangle className="mr-1 h-3 w-3 shrink-0" />
                    结果超过上限已截断展示，完整数据请使用右侧流式导出
                  </Badge>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {activeStmtResult && (
                  <span
                    title="当前选中语句耗时"
                    className="font-mono-code tabular-nums inline-flex h-7 items-center gap-1 text-xs leading-none text-fg-3"
                  >
                    <Clock className="h-3 w-3 shrink-0" />
                    <span>{activeStmtResult.durationMs}ms</span>
                  </span>
                )}

                {showExportLinks && activeStmtResult && (
                  <div className="flex shrink-0 items-center gap-1">
                    {(['csv', 'json', 'sql'] as DBExportFormat[]).map((fmt) => (
                      <a
                        key={fmt}
                        href={api.dbExportUrl(serverId, conn.id, {
                          database: exportDb,
                          format: fmt,
                          sql: activeStmtResult.statement,
                        })}
                        download
                        title={`流式导出当前查询结果为 ${fmt.toUpperCase()}`}
                        className="dv-btn-secondary h-7 px-2 text-xs font-mono-code uppercase"
                      >
                        <Download className="h-3 w-3 text-accent-fg" />
                        {fmt}
                      </a>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* 当前选中语句的结果主体 */}
            {activeStmtResult && (
              <div className="min-h-0 flex-1 overflow-auto bg-surface">
                {!activeStmtResult.isQuery ? (
                  <div className="p-4">
                    <div className="dv-card max-w-2xl space-y-2.5 p-4">
                      <div className="flex flex-wrap items-center gap-3 text-xs">
                        <Badge tone="success">语句执行成功</Badge>
                        <span className="font-mono-code tabular-nums text-fg-2">
                          影响行数：<strong>{activeStmtResult.affectedRows ?? 0}</strong>
                        </span>
                        {typeof activeStmtResult.lastInsertId === 'number' &&
                          activeStmtResult.lastInsertId > 0 && (
                            <span className="font-mono-code tabular-nums text-fg-2">
                              自增 ID：<strong>{activeStmtResult.lastInsertId}</strong>
                            </span>
                          )}
                        <span className="font-mono-code tabular-nums text-fg-3">
                          耗时：{activeStmtResult.durationMs}ms
                        </span>
                      </div>
                      <div className="flex items-start justify-between gap-2 rounded-md border border-line bg-bg p-2.5">
                        <pre className="font-mono-code min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-words text-xs text-fg-2">
                          {activeStmtResult.statement}
                        </pre>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            title="将该语句保存到脚本库"
                            onClick={() =>
                              openSaveAsModal({
                                content: activeStmtResult.statement,
                                database: exportDb,
                                suggestedName: exportDb ? `${exportDb}_语句` : 'SQL_语句',
                                bindActive: false,
                              })
                            }
                            className="inline-flex h-6 items-center gap-1 rounded-sm border border-line bg-surface px-2 text-xs text-fg-2 transition hover:border-accent hover:text-accent-fg"
                          >
                            <Save className="h-3 w-3" />
                            <span>存为脚本</span>
                          </button>
                          <CopyIconButton
                            value={activeStmtResult.statement}
                            label="已执行 SQL"
                            toastText="已复制 SQL 语句"
                            onNotify={onNotify}
                            size="xs"
                            className="hover:bg-surface hover:text-accent-fg"
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (activeStmtResult.columns?.length ?? 0) === 0 ? (
                  <div className="py-14 text-center text-xs text-fg-3">查询已完成，无返回列</div>
                ) : (
                  <SqlResultGrid
                    columns={activeStmtResult.columns ?? EMPTY_STR_LIST}
                    columnTypes={activeStmtResult.columnTypes ?? EMPTY_STR_LIST}
                    rows={activeStmtResult.rows ?? EMPTY_ROWS_LIST}
                    onInspectCell={handleInspectCell}
                  />
                )}
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center bg-surface-2 p-6 text-center">
            <p className="text-xs font-medium text-fg-3">
              按{' '}
              <kbd className="font-mono-code rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-fg-2">
                Ctrl+Enter
              </kbd>{' '}
              执行当前语句或选中片段 ·{' '}
              <kbd className="font-mono-code rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-fg-2">
                Ctrl+S
              </kbd>{' '}
              保存到脚本库
            </p>
          </div>
        )}
      </div>

      {/* 底部状态栏（唯一展示当前库与总耗时，与表数据 / 表结构页严格齐平） */}
      <div className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-3 text-xs text-fg-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="truncate">
            当前库 <strong className="font-mono-code text-fg">{exportDb || '未选定'}</strong>
          </span>
          {execResult && execResult.results.length > 0 && (
            <>
              <span className="text-fg-3">·</span>
              <span className="font-mono-code tabular-nums whitespace-nowrap text-fg-3">
                {execResult.results.length} 条结果 · 总耗时 {execResult.totalDurationMs}ms
              </span>
            </>
          )}
        </div>
        <span className="font-mono-code shrink-0 whitespace-nowrap text-xs text-fg-3">
          {conn.readOnly ? '只读保护' : '读写模式'} · Ctrl+Enter 执行 · Ctrl+S 保存
        </span>
      </div>

      {/* 保存 / 重命名 SQL 脚本弹窗 */}
      <Modal
        open={saveModal !== null}
        title={saveModal?.mode === 'rename' ? '重命名 SQL 脚本' : '保存 SQL 脚本'}
        subtitle={
          saveModal?.mode === 'rename'
            ? `修改连接「${conn.name}」下的脚本名称与归属库`
            : `将 SQL 持久保存到本地脚本库（连接：${conn.name}）`
        }
        icon={<BookMarked className="h-4 w-4 text-accent-fg" />}
        maxWidthClass="max-w-md"
        closeDisabled={savingScript}
        onClose={() => setSaveModal(null)}
      >
        {saveModal && (
          <form onSubmit={(e) => void handleSaveModalSubmit(e)} className="space-y-3.5">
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
                  setSaveModal((prev) => (prev ? { ...prev, name: e.target.value } : prev))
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
                  setSaveModal((prev) => (prev ? { ...prev, database: e.target.value } : prev))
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

            <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
              <button
                type="button"
                disabled={savingScript}
                onClick={() => setSaveModal(null)}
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

      {/* 只读单元格完整内容 / JSON 格式化查看弹窗 */}
      <DBCellDrawer
        open={inspectCell !== null}
        columnName={inspectCell?.columnName ?? ''}
        columnType={inspectCell?.columnType ?? ''}
        value={inspectCell?.value ?? null}
        readOnly
        onClose={() => setInspectCell(null)}
        onNotify={onNotify}
      />
    </div>
  );
}
