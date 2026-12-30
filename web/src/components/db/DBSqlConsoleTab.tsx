import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ChangeEvent as ReactChangeEvent, type Dispatch, type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
} from 'react';
import {
  AlertTriangle, ChevronDown, ChevronUp, Clock, Download, Eraser, FileCode2,
  Loader2, Play, Save, Sparkles, Square, Terminal, Upload,
} from 'lucide-react';
import { isAbortError } from '../../aiStream';
import { ApiError, api } from '../../api';
import { detectClientDangerousSql, getSqlCompletions } from '../../sqlHelpers';
import type {
  ConfirmFn, DBConnView, DBExportFormat, DBSqlExecuteResult, DBSqlHistoryEntry,
  DBSqlScript, DBSqlStatementResult, DBTableSummary, NotifyFn,
} from '../../types';
import { errorMessage, shouldEvictBgSqlResult } from '../../utils';
import Badge from '../Badge';
import CopyIconButton from '../CopyIconButton';
import InlineAlert from '../InlineAlert';
import GradientText from '../fx/GradientText';
import LatticeLoader from '../fx/LatticeLoader';
import TopProgressBar from '../fx/TopProgressBar';
import DBCellDrawer from './DBCellDrawer';
import DBSqlAiBar, { type DBSqlAiBarHandle } from './DBSqlAiBar';
import DBSqlToolbarPopovers, {
  MAX_SQL_SCRIPT_NAME_LEN, sanitizeSqlFilename, triggerSqlFileDownload, type SaveScriptModalState,
} from './DBSqlToolbarPopovers';
import SqlResultGrid, { EMPTY_ROWS_LIST, EMPTY_STR_LIST, type InspectingCell } from './SqlResultGrid';

interface DBSqlConsoleTabProps {
  serverId: string;
  conn: DBConnView;
  activeDatabase: string;
  tables: DBTableSummary[];
  visible?: boolean;
  keepFullResult?: boolean;
  scripts: DBSqlScript[];
  loadingScripts: boolean;
  onScriptsChange: Dispatch<SetStateAction<DBSqlScript[]>>;
  history: DBSqlHistoryEntry[];
  loadingHistory: boolean;
  onHistoryChange: Dispatch<SetStateAction<DBSqlHistoryEntry[]>>;
  columnsByTable: Record<string, string[]>;
  onEnsureTableColumns: (tableNames: readonly string[]) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onTitleChange?: (title: string | null) => void;
  onOpenAISettings?: () => void;
  onSchemaMaybeChanged?: () => void;
  onConfirm: ConfirmFn;
  onNotify: NotifyFn;
}

const TRAILING_TOKEN_AT_CURSOR_RE = /([`A-Za-z0-9_$]+(?:\.[`A-Za-z0-9_$]*)?)$/;
const DDL_MAYBE_RE = /\b(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i;
const MAX_HISTORY_ITEMS = 50;
const MAX_SQL_IMPORT_BYTES = 1024 * 1024; // 单文件导入上限 1 MiB

function normalizeSqlLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n');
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

export default function DBSqlConsoleTab({
  serverId, conn, activeDatabase, tables,
  visible = true, keepFullResult = true,
  scripts, loadingScripts, onScriptsChange,
  history, loadingHistory, onHistoryChange,
  columnsByTable, onEnsureTableColumns,
  onDirtyChange,
  onTitleChange, onOpenAISettings, onSchemaMaybeChanged, onConfirm, onNotify,
}: DBSqlConsoleTabProps) {
  const [sql, setSql] = useState('SELECT NOW() AS server_time, VERSION() AS mysql_version;');
  const [cursorPos, setCursorPos] = useState(0);
  const [hasSelection, setHasSelection] = useState(false);
  const [completionDismissedAt, setCompletionDismissedAt] = useState<number>(-1);

  const [executing, setExecuting] = useState(false);
  const [execError, setExecError] = useState('');
  const [lastAttemptSql, setLastAttemptSql] = useState('');
  const [execResult, setExecResult] = useState<DBSqlExecuteResult | null>(null);
  const [resultEvictedHint, setResultEvictedHint] = useState(false);
  const [activeResultIdx, setActiveResultIdx] = useState(0);

  // 当前标签页绑定的持久化脚本、草稿文件名与保存弹窗状态
  const [activeScriptId, setActiveScriptId] = useState<string | null>(null);
  const [draftFileName, setDraftFileName] = useState('');
  const [savingScript, setSavingScript] = useState(false);
  const [saveModal, setSaveModal] = useState<SaveScriptModalState | null>(null);

  const [inspectCell, setInspectCell] = useState<InspectingCell | null>(null);

  const [aiOpen, setAiOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const importFileInputRef = useRef<HTMLInputElement>(null);
  const aiBarRef = useRef<DBSqlAiBarHandle>(null);
  const execSeqRef = useRef(0);
  const execAbortRef = useRef<AbortController | null>(null);
  const connScopeRef = useRef(`${serverId}\0${conn.id}`);
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const connScope = `${serverId}\0${conn.id}`;
  connScopeRef.current = connScope;

  const abortSqlExec = useCallback(() => {
    if (execAbortRef.current) {
      execAbortRef.current.abort();
      execAbortRef.current = null;
    }
  }, []);

  useEffect(() => () => abortSqlExec(), [abortSqlExec]);

  // 切换主机或数据库连接时，立即终止本标签在途查询并清空本地执行结果状态
  useEffect(() => {
    execSeqRef.current++;
    abortSqlExec();
    setExecuting(false);
    setExecError('');
    setExecResult(null);
    setResultEvictedHint(false);
    setActiveResultIdx(0);
    setActiveScriptId(null);
    setDraftFileName('');
    setSaveModal(null);
    setInspectCell(null);
    onTitleChangeRef.current?.(null);
  }, [connScope, abortSqlExec]);

  // 标签隐藏时关闭单元格检视抽屉；排在最近活跃前 3 名之外且结果累计超过 200 行时自动回收大结果集
  useEffect(() => {
    if (!visible) {
      setInspectCell(null);
    }
  }, [visible]);

  useEffect(() => {
    if (
      shouldEvictBgSqlResult({
        visible,
        keepFullResult,
        executing,
        execResult,
      })
    ) {
      setExecResult(null);
      setActiveResultIdx(0);
      setInspectCell(null);
      setResultEvictedHint(true);
    }
  }, [visible, keepFullResult, executing, execResult]);

  const dbScope = `${connScope}\0${activeDatabase}`;
  const dbScopeRef = useRef(dbScope);
  dbScopeRef.current = dbScope;

  const tableNames = useMemo(() => tables.map((t) => t.name), [tables]);

  // 当前光标处的词缀与补全候选
  const cursorTokenInfo = useMemo(() => {
    if (hasSelection || cursorPos <= 0 || cursorPos > sql.length || completionDismissedAt === cursorPos) {
      return { rawToken: '', tokenStart: cursorPos };
    }
    const m = TRAILING_TOKEN_AT_CURSOR_RE.exec(sql.slice(0, cursorPos));
    if (!m || !m[1]) return { rawToken: '', tokenStart: cursorPos };
    return { rawToken: m[1], tokenStart: cursorPos - m[1].length };
  }, [sql, cursorPos, hasSelection, completionDismissedAt]);

  // 当可见标签用户输入 table. 或在 SQL 中引用已知表时，防抖 220ms 委托顶层连接共享缓存按需拉取表字段
  useEffect(() => {
    if (!visible || !activeDatabase || tableNames.length === 0) return;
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

      const missing: string[] = [];
      for (const tbl of candidates) {
        if (!columnsByTable[tbl]) {
          missing.push(tbl);
        }
      }
      if (missing.length > 0) {
        onEnsureTableColumns(missing);
      }
    }, 220);

    return () => window.clearTimeout(timer);
  }, [
    visible,
    activeDatabase,
    dbScope,
    tableNames,
    cursorTokenInfo.rawToken,
    sql,
    columnsByTable,
    onEnsureTableColumns,
  ]);

  const completions = useMemo(() => {
    if (!cursorTokenInfo.rawToken) return [];
    return getSqlCompletions(cursorTokenInfo.rawToken, tableNames, columnsByTable)
      .filter((item) => item !== cursorTokenInfo.rawToken)
      .slice(0, 8);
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
    const nextSql = `${sql.slice(0, start)}${candidate}${sql.slice(cursorPos)}`;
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

  const executeSqlNow = useCallback(async () => {
    if (executing) return;
    let targetSql = sql.trim();
    const el = textareaRef.current;
    if (el) {
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (start !== end) {
        const selected = sql.slice(start, end).trim();
        if (selected.length > 0) targetSql = selected;
      }
    }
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
        { confirmLabel: '长按确认执行', danger: true, holdToConfirm: true },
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
      setResultEvictedHint(false);
      setLastAttemptSql(targetSql);

      try {
        const res = await api.executeDBSql(
          serverId,
          conn.id,
          { database: effectiveDb || undefined, sql: targetSql, maxRows: 2000, confirmDangerous },
          ctrl.signal,
        );
        if (seq !== execSeqRef.current || connScopeRef.current !== startScope) return;

        setResultEvictedHint(false);
        setExecResult(res);
        setActiveResultIdx(0);

        const nowIso = new Date().toISOString();
        const stmtCount = Math.max(1, res.results.length);
        onHistoryChange((prev) => {
          const cleanTarget = normalizeSqlLineEndings(targetSql).trim();
          const head = prev[0];
          if (head && head.database === effectiveDb && head.sql === cleanTarget) {
            return [
              { ...head, durationMs: res.totalDurationMs, statementCount: stmtCount, executedAt: nowIso },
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

        // 后台回拉持久化历史，同步后端记录的真实 ID 与时间到连接级共享状态
        api
          .listDBSqlHistory(serverId, conn.id)
          .then((list) => {
            if (connScopeRef.current === startScope) onHistoryChange(list);
          })
          .catch(() => {});

        if (DDL_MAYBE_RE.test(targetSql)) onSchemaMaybeChanged?.();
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
            { confirmLabel: '长按确认执行', danger: true, holdToConfirm: true },
          );
          if (ok && connScopeRef.current === startScope) await runWithConfirmFlag(true);
          return;
        }
        setExecError(errorMessage(err, 'SQL 执行失败'));
      } finally {
        if (seq === execSeqRef.current) setExecuting(false);
      }
    };

    await runWithConfirmFlag(confirmedDanger);
  }, [
    executing, sql, activeDatabase, conn.id, conn.name, conn.defaultDatabase, conn.readOnly,
    serverId, onConfirm, onNotify, onSchemaMaybeChanged, onHistoryChange, abortSqlExec,
  ]);

  const exportDb = activeDatabase || conn.defaultDatabase || '';
  const hasEditorSql = Boolean(sql.trim());

  // 脚本列表更新后（如跨标签页重命名或删除）同步对齐当前绑定脚本与标签标题
  useEffect(() => {
    if (loadingScripts || !activeScriptId) return;
    const match = scripts.find((s) => s.id === activeScriptId);
    if (!match) {
      setActiveScriptId(null);
      onTitleChangeRef.current?.(null);
    } else {
      onTitleChangeRef.current?.(match.name);
    }
  }, [scripts, loadingScripts, activeScriptId]);

  const activeScript = useMemo(
    () => scripts.find((s) => s.id === activeScriptId) ?? null,
    [scripts, activeScriptId],
  );

  const isScriptDirty = useMemo(
    () => Boolean(activeScript && normalizeSqlLineEndings(sql) !== normalizeSqlLineEndings(activeScript.content)),
    [activeScript, sql],
  );

  useEffect(() => {
    onDirtyChangeRef.current?.(isScriptDirty);
  }, [isScriptDirty]);

  useEffect(() => () => onDirtyChangeRef.current?.(false), []);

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

  const handleSaveCurrentAs = useCallback(() => {
    openSaveAsModal({ content: sql, database: exportDb, bindActive: true });
  }, [openSaveAsModal, sql, exportDb]);

  const handleSaveHistoryAsScript = useCallback(
    (entry: DBSqlHistoryEntry) => {
      openSaveAsModal({
        content: entry.sql,
        database: entry.database || exportDb,
        suggestedName: entry.database ? `${entry.database}_查询` : '历史查询',
        bindActive: false,
      });
    },
    [openSaveAsModal, exportDb],
  );

  const clearDraftFileName = useCallback(() => setDraftFileName(''), []);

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
        database: activeScript.database,
        content: sql,
      });
      if (connScopeRef.current !== capturedScope) return;
      onScriptsChange((prev) => [updated, ...prev.filter((item) => item.id !== updated.id)]);
      onTitleChangeRef.current?.(updated.name);
      onNotify(true, `已保存脚本「${updated.name}」`);
    } catch (err) {
      if (connScopeRef.current === capturedScope) {
        if (err instanceof ApiError && err.status === 404) {
          setActiveScriptId(null);
          onScriptsChange((prev) => prev.filter((item) => item.id !== activeScript.id));
          onTitleChangeRef.current?.(null);
          onNotify(false, '原脚本已被删除，请重新命名保存');
          openSaveAsModal({
            content: sql,
            database: activeScript.database,
            suggestedName: activeScript.name,
            bindActive: true,
          });
          return;
        }
        onNotify(false, errorMessage(err, '保存 SQL 脚本失败'));
      }
    } finally {
      if (connScopeRef.current === capturedScope) setSavingScript(false);
    }
  }, [savingScript, sql, activeScript, openSaveAsModal, exportDb, serverId, conn.id, onScriptsChange, onNotify]);

  const handleLoadScript = useCallback(
    async (script: DBSqlScript): Promise<boolean> => {
      const capturedScope = connScopeRef.current;
      const ok = await confirmDiscardDirtyScript('加载已存脚本');
      if (!ok || connScopeRef.current !== capturedScope) return false;
      setSql(script.content);
      setCursorPos(script.content.length);
      setHasSelection(false);
      setCompletionDismissedAt(-1);
      setActiveScriptId(script.id);
      setDraftFileName('');
      onTitleChangeRef.current?.(script.name);
      requestAnimationFrame(() => textareaRef.current?.focus());
      return true;
    },
    [confirmDiscardDirtyScript],
  );

  const handleLoadHistoryEntry = useCallback(
    async (entry: DBSqlHistoryEntry): Promise<boolean> => {
      const capturedScope = connScopeRef.current;
      const ok = await confirmDiscardDirtyScript('加载历史 SQL');
      if (!ok || connScopeRef.current !== capturedScope) return false;
      setSql(entry.sql);
      setCursorPos(entry.sql.length);
      setHasSelection(false);
      setCompletionDismissedAt(-1);
      setActiveScriptId(null);
      setDraftFileName('');
      onTitleChangeRef.current?.(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
      return true;
    },
    [confirmDiscardDirtyScript],
  );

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
    const filename = `${sanitizeSqlFilename(activeScript?.name || draftFileName || exportDb || 'query')}.sql`;
    triggerSqlFileDownload(filename, sql);
    onNotify(true, `已导出 ${filename}`);
  };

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

    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !hasSelection) {
      if (completions.length > 0) {
        e.preventDefault();
        acceptCompletion(completions[0]);
        return;
      }
      e.preventDefault();
      const el = e.currentTarget;
      const pos = el.selectionStart ?? cursorPos;
      const nextPos = pos + 2;
      setSql(`${sql.slice(0, pos)}  ${sql.slice(pos)}`);
      setCursorPos(nextPos);
      requestAnimationFrame(() => el.setSelectionRange(nextPos, nextPos));
    }
  };

  const applyAiSqlBlock = useCallback(
    async (block: string, mode: 'replace' | 'append') => {
      const clean = block.trim();
      if (!clean) return;
      if (mode === 'append' && sql.trim()) {
        const next = `${sql.trimEnd()}\n\n${clean}`;
        setSql(next);
        setCursorPos(next.length);
      } else {
        const capturedScope = connScopeRef.current;
        const ok = await confirmDiscardDirtyScript('覆盖当前编辑器 SQL');
        if (!ok || connScopeRef.current !== capturedScope) return;
        setSql(clean);
        setCursorPos(clean.length);
      }
      setHasSelection(false);
      setCompletionDismissedAt(-1);
      onNotify(true, mode === 'append' ? '已追加 SQL 到编辑器末尾' : '已将 SQL 填入编辑器');
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [sql, confirmDiscardDirtyScript, onNotify],
  );

  const handleInspectCell = useCallback((cell: InspectingCell) => setInspectCell(cell), []);

  const activeStmtResult: DBSqlStatementResult | undefined =
    execResult?.results[activeResultIdx] ?? execResult?.results[0];
  const showExportLinks = Boolean(
    exportDb && activeStmtResult && canExportSelectStatement(activeStmtResult),
  );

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
            disabled={executing || !hasEditorSql}
            onClick={() => void executeSqlNow()}
            title={hasSelection ? '执行选中 SQL (Ctrl+Enter)' : '执行 SQL (Ctrl+Enter)'}
            className="dv-btn-primary h-7 shrink-0 px-3 text-xs"
          >
            {executing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3 fill-current" />}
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
            disabled={savingScript || !hasEditorSql}
            onClick={() => void handleQuickSave()}
            title={
              activeScript
                ? `覆盖保存脚本「${activeScript.name}」(Ctrl+S)`
                : '将当前 SQL 保存到脚本库 (Ctrl+S)'
            }
            className={`${isScriptDirty ? 'dv-btn-tint' : 'dv-btn-secondary'} h-7 shrink-0 px-2.5 text-xs`}
          >
            {savingScript ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5 text-accent-fg" />
            )}
            <span>保存</span>
            {isScriptDirty && (
              <span aria-label="有未保存更改" className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
            )}
          </button>

          <DBSqlToolbarPopovers
            connScope={connScope}
            serverId={serverId}
            connId={conn.id}
            connName={conn.name}
            exportDb={exportDb}
            executing={executing}
            hasEditorSql={hasEditorSql}
            scripts={scripts}
            loadingScripts={loadingScripts}
            activeScriptId={activeScriptId}
            savingScript={savingScript}
            saveModal={saveModal}
            history={history}
            loadingHistory={loadingHistory}
            onScriptsChange={onScriptsChange}
            onHistoryChange={onHistoryChange}
            onActiveScriptIdChange={setActiveScriptId}
            onSavingScriptChange={setSavingScript}
            onChangeSaveModal={setSaveModal}
            onClearDraftFileName={clearDraftFileName}
            onSaveCurrentAs={handleSaveCurrentAs}
            onSaveHistoryAsScript={handleSaveHistoryAsScript}
            onLoadScript={handleLoadScript}
            onLoadHistoryEntry={handleLoadHistoryEntry}
            onTitleChange={onTitleChange}
            onConfirm={onConfirm}
            onNotify={onNotify}
          />

          <button
            type="button"
            disabled={!sql}
            onClick={() => {
              void (async () => {
                const capturedScope = connScopeRef.current;
                const ok = await confirmDiscardDirtyScript('清空编辑器内容');
                if (!ok || connScopeRef.current !== capturedScope) return;
                setSql('');
                setCursorPos(0);
                setHasSelection(false);
                setCompletionDismissedAt(-1);
                setActiveScriptId(null);
                setDraftFileName('');
                onTitleChangeRef.current?.(null);
                requestAnimationFrame(() => textareaRef.current?.focus());
              })();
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
            disabled={!hasEditorSql}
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
            {aiOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
        </div>
      </div>

      {/* 2. 可折叠 AI 辅助写 SQL / 解读报错栏 */}
      <DBSqlAiBar
        ref={aiBarRef}
        open={aiOpen}
        connScope={connScope}
        serverId={serverId}
        connId={conn.id}
        exportDb={exportDb}
        sql={sql}
        lastAttemptSql={lastAttemptSql}
        execError={execError}
        aiBusy={aiBusy}
        onOpenChange={setAiOpen}
        onBusyChange={setAiBusy}
        onApplySqlBlock={applyAiSqlBlock}
        onOpenAISettings={onOpenAISettings}
      />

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
              {isScriptDirty && <span className="shrink-0 text-warning-fg">· 未保存</span>}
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
        {resultEvictedHint && !executing && !execResult && (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-4 py-2 text-xs text-fg-2"
          >
            <span>已自动释放后台大查询结果以节省内存，按 Ctrl+Enter 可重新执行</span>
          </div>
        )}
        {execError && (
          <div className="shrink-0 border-b border-danger-border bg-surface px-4 py-2.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <InlineAlert tone="error" message={execError} className="min-w-0 flex-1" />
              <button
                type="button"
                disabled={aiBusy}
                onClick={() => aiBarRef.current?.explainLastError()}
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
                  <div role="tablist" aria-label="多语句执行结果集" className="flex items-center gap-1">
                    {execResult.results.map((r, idx) => {
                      const active = idx === activeResultIdx;
                      const badgeText = r.isQuery ? `${r.rows?.length ?? 0} 行` : `影响 ${r.affectedRows ?? 0}`;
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

            {/* 当前选中语句的结果主体（查询表格自带独立虚拟滚动容器，避免双层 overflow-auto） */}
            {activeStmtResult &&
              (!activeStmtResult.isQuery || (activeStmtResult.columns?.length ?? 0) === 0 ? (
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
                  ) : (
                    <div className="py-14 text-center text-xs text-fg-3">查询已完成，无返回列</div>
                  )}
                </div>
              ) : (
                <SqlResultGrid
                  columns={activeStmtResult.columns ?? EMPTY_STR_LIST}
                  columnTypes={activeStmtResult.columnTypes ?? EMPTY_STR_LIST}
                  rows={activeStmtResult.rows ?? EMPTY_ROWS_LIST}
                  onInspectCell={handleInspectCell}
                />
              ))}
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

      {/* 只读单元格完整内容 / JSON 格式化查看弹窗（仅在当前标签可见且选中单元格时挂载） */}
      {visible && inspectCell !== null && (
        <DBCellDrawer
          open
          columnName={inspectCell.columnName}
          columnType={inspectCell.columnType}
          value={inspectCell.value}
          readOnly
          onClose={() => setInspectCell(null)}
          onNotify={onNotify}
        />
      )}
    </div>
  );
}
