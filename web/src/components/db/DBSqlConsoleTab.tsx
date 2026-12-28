import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Eraser,
  Loader2,
  Maximize2,
  Play,
  Send,
  Settings,
  Sparkles,
  Square,
  Terminal,
} from 'lucide-react';
import { isAbortError } from '../../aiStream';
import { ApiError, api } from '../../api';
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
  DBSqlStatementResult,
  DBTableSummary,
  NotifyFn,
} from '../../types';
import { errorMessage } from '../../utils';
import Badge from '../Badge';
import CopyIconButton from '../CopyIconButton';
import InlineAlert from '../InlineAlert';
import Select, { type SelectOption } from '../Select';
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
  onOpenAISettings?: () => void;
  onSchemaMaybeChanged?: () => void;
  onConfirm: ConfirmFn;
  onNotify: NotifyFn;
}

interface SqlHistoryEntry {
  id: string;
  sql: string;
  database: string;
  durationMs: number;
  executedAt: string;
}

interface InspectingCell {
  columnName: string;
  columnType: string;
  value: DBCellValue;
}

const TRAILING_TOKEN_AT_CURSOR_RE = /([`A-Za-z0-9_$]+(?:\.[`A-Za-z0-9_$]*)?)$/;
const DDL_MAYBE_RE = /\b(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i;
const MAX_HISTORY_ITEMS = 25;

const AI_QUICK_PROMPTS = [
  '根据当前库表结构写一条常用聚合统计 SQL',
  '分析当前编辑器 SQL 的性能与索引优化建议',
  '写一条查看当前连接与慢查询状态的诊断 SQL',
];

function summarizeHistoryLabel(entry: SqlHistoryEntry): string {
  const compact = entry.sql.replace(/\s+/g, ' ').trim();
  const shortSql = compact.length > 44 ? `${compact.slice(0, 44)}…` : compact;
  const dbPrefix = entry.database ? `[${entry.database}] ` : '';
  return `${dbPrefix}${shortSql} (${entry.durationMs}ms)`;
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
  const [history, setHistory] = useState<SqlHistoryEntry[]>([]);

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
  const execSeqRef = useRef(0);
  const execAbortRef = useRef<AbortController | null>(null);
  const aiSeqRef = useRef(0);
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiStreamBufRef = useRef('');
  const aiRafRef = useRef(0);
  const inflightTableColsRef = useRef<Set<string>>(new Set());
  const connScopeRef = useRef(`${serverId}\0${conn.id}`);

  const connScope = `${serverId}\0${conn.id}`;
  connScopeRef.current = connScope;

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

  // 切换主机或数据库连接时，立即终止在途请求并清空跨连接结果、历史与弹窗
  useEffect(() => {
    execSeqRef.current++;
    aiSeqRef.current++;
    abortSqlExec();
    abortAiStream();
    setExecuting(false);
    setExecError('');
    setExecResult(null);
    setActiveResultIdx(0);
    setHistory([]);
    setInspectCell(null);
    setAiBusy(false);
    setAiReply('');
    setAiError('');
    setAiUnconfigured(false);
  }, [connScope, abortSqlExec, abortAiStream]);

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

        const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        setHistory((prev) => {
          const deduped = prev.filter((item) => item.sql !== targetSql || item.database !== effectiveDb);
          return [
            {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              sql: targetSql,
              database: effectiveDb,
              durationMs: res.totalDurationMs,
              executedAt: nowTime,
            },
            ...deduped,
          ].slice(0, MAX_HISTORY_ITEMS);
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

  const handleEditorKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void executeSqlNow();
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

  const historyOptions = useMemo<SelectOption[]>(() => {
    const placeholderLabel = history.length > 0 ? `历史 (${history.length})` : '执行历史';
    return [
      { value: '', label: placeholderLabel },
      ...history.map((h) => ({
        value: h.id,
        label: summarizeHistoryLabel(h),
      })),
    ];
  }, [history]);

  const activeStmtResult: DBSqlStatementResult | undefined =
    execResult?.results[activeResultIdx] ?? execResult?.results[0];
  const exportDb = activeDatabase || conn.defaultDatabase || '';
  const showExportLinks = Boolean(
    exportDb && activeStmtResult && canExportSelectStatement(activeStmtResult),
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {/* 1. 单行紧凑 SQL 工具栏（40px 高 + 统一 28px 控件，绝不折行） */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            disabled={executing || !sql.trim()}
            onClick={() => void executeSqlNow()}
            title={hasSelection ? '执行选中 SQL (Ctrl+Enter)' : '执行 SQL (Ctrl+Enter)'}
            className="dv-btn-primary h-7 px-3 text-xs"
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
              className="dv-btn-danger h-7 px-2.5 text-xs"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              取消
            </button>
          )}

          <Select
            ariaLabel="会话 SQL 执行历史"
            title="选择本会话执行过的 SQL 语句填入编辑器"
            size="xs"
            disabled={history.length === 0 || executing}
            value=""
            options={historyOptions}
            onChange={(selectedId) => {
              const found = history.find((h) => h.id === selectedId);
              if (found) {
                setSql(found.sql);
                setCursorPos(found.sql.length);
                setHasSelection(false);
                setCompletionDismissedAt(-1);
                requestAnimationFrame(() => textareaRef.current?.focus());
              }
            }}
          />

          <button
            type="button"
            disabled={!sql}
            onClick={() => {
              setSql('');
              setCursorPos(0);
              setHasSelection(false);
              requestAnimationFrame(() => textareaRef.current?.focus());
            }}
            title="清空编辑器内容"
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            <Eraser className="h-3.5 w-3.5" />
            清空
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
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

        {/* 固定 28px (h-7) 深色一体化非侵入式补全芯片栏 */}
        <div
          aria-label="SQL 自动补全与状态栏"
          className="dv-no-scrollbar flex h-7 shrink-0 items-center justify-between gap-2 overflow-x-auto border-t border-term-line bg-term-surface px-4 text-xs"
        >
          {completions.length > 0 ? (
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="font-mono-code shrink-0 rounded-sm bg-accent-soft px-1.5 py-0.5 text-caption font-semibold text-accent-fg">
                Tab 补全
              </span>
              {completions.map((cand, idx) => (
                <button
                  key={cand}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => acceptCompletion(cand)}
                  className={`font-mono-code inline-flex h-5 shrink-0 items-center rounded-sm border px-2 text-xs transition ${
                    idx === 0
                      ? 'border-accent/50 bg-accent-soft font-semibold text-term-fg'
                      : 'border-term-line bg-term-surface-2 text-term-fg/85 hover:border-accent/50 hover:text-term-fg'
                  }`}
                >
                  {cand}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-term-muted">
              <Terminal className="h-3 w-3 shrink-0 text-term-muted" />
              <span className="truncate">
                当前库：<strong className="font-mono-code font-semibold text-term-fg">{exportDb || '未选定'}</strong>
                {' · '}输入关键字 / 表名 / <code className="font-mono-code">表名.</code> 按 Tab 补全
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
            {/* 多语句结果标签页 + 总耗时 + 截断告警 + CSV/JSON/SQL 导出 */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface px-4 py-1.5">
              <div className="dv-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                {execResult.results.length > 1 ? (
                  <div role="tablist" aria-label="多语句执行结果集" className="flex items-center gap-1">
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
                          onClick={() => setActiveResultIdx(idx)}
                          className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-sm border px-2.5 text-xs font-semibold transition ${
                            active
                              ? 'dv-soft-accent-hover border-accent-border bg-accent-soft text-accent-fg'
                              : 'border-transparent text-fg-2 hover:bg-sunken hover:text-fg'
                          }`}
                        >
                          <span>结果 {idx + 1}</span>
                          <span className="font-mono-code rounded bg-surface/80 px-1 py-0.5 text-caption text-fg-3">
                            {badgeText} · {r.durationMs}ms
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : activeStmtResult ? (
                  <div className="flex items-center gap-2 text-xs text-fg-2">
                    <span className="font-semibold text-fg">
                      {activeStmtResult.isQuery
                        ? `返回 ${activeStmtResult.rows?.length ?? 0} 行`
                        : `影响 ${activeStmtResult.affectedRows ?? 0} 行`}
                    </span>
                    <span className="font-mono-code inline-flex items-center gap-1 text-xs text-fg-3">
                      <Clock className="h-3 w-3" />
                      {activeStmtResult.durationMs} ms
                    </span>
                  </div>
                ) : null}

                {execResult.results.length > 1 && (
                  <span className="font-mono-code shrink-0 text-xs text-fg-3">
                    总耗时 {execResult.totalDurationMs} ms
                  </span>
                )}

                {activeStmtResult?.truncated && (
                  <Badge tone="warning">
                    <AlertTriangle className="mr-1 h-3 w-3 shrink-0" />
                    结果超过上限已截断展示，完整数据请使用右侧流式导出
                  </Badge>
                )}
              </div>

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

            {/* 当前选中语句的结果主体 */}
            {activeStmtResult && (
              <div className="min-h-0 flex-1 overflow-auto bg-surface">
                {!activeStmtResult.isQuery ? (
                  <div className="p-4">
                    <div className="dv-card max-w-2xl space-y-2.5 p-4">
                      <div className="flex flex-wrap items-center gap-3 text-xs">
                        <Badge tone="success">语句执行成功</Badge>
                        <span className="font-mono-code text-fg-2">
                          影响行数：<strong>{activeStmtResult.affectedRows ?? 0}</strong>
                        </span>
                        {typeof activeStmtResult.lastInsertId === 'number' &&
                          activeStmtResult.lastInsertId > 0 && (
                            <span className="font-mono-code text-fg-2">
                              自增 ID：<strong>{activeStmtResult.lastInsertId}</strong>
                            </span>
                          )}
                        <span className="font-mono-code text-fg-3">
                          耗时：{activeStmtResult.durationMs} ms
                        </span>
                      </div>
                      <div className="flex items-start justify-between gap-2 rounded-md border border-line bg-bg p-2.5">
                        <pre className="font-mono-code min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-words text-xs text-fg-2">
                          {activeStmtResult.statement}
                        </pre>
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
              按 <kbd className="font-mono-code rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-fg-2">Ctrl+Enter</kbd> 执行当前语句或选中片段
            </p>
          </div>
        )}
      </div>

      {/* 底部状态栏（与表数据 / 表结构页严格齐平，切换标签无底边跳动） */}
      <div className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-3 text-xs text-fg-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="truncate">
            当前库 <strong className="font-mono-code text-fg">{exportDb || '未选定'}</strong>
          </span>
          {execResult && execResult.results.length > 0 && (
            <>
              <span className="text-fg-3">·</span>
              <span className="font-mono-code whitespace-nowrap text-fg-3">
                {execResult.results.length} 条结果 · 总耗时 {execResult.totalDurationMs} ms
              </span>
            </>
          )}
        </div>
        <span className="font-mono-code shrink-0 whitespace-nowrap text-xs text-fg-3">
          {conn.readOnly ? '只读保护' : '读写模式'} · Ctrl+Enter 执行
        </span>
      </div>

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
