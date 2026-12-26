import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  Clock,
  Copy,
  Eraser,
  Loader2,
  Play,
  Square,
  Terminal,
} from 'lucide-react';
import { isAbortError } from '../../aiStream';
import { ApiError, api } from '../../api';
import { detectClientDangerousRedisCmd } from '../../redisHelpers';
import type { ConfirmFn, DBConnView, NotifyFn, RedisExecResult } from '../../types';
import { copyWithNotify, errorMessage } from '../../utils';
import InlineAlert from '../InlineAlert';
import Select, { type SelectOption } from '../Select';
import LatticeLoader from '../fx/LatticeLoader';

export interface RedisConsoleTabProps {
  serverId: string;
  conn: DBConnView;
  db: number;
  onDataMutated?: () => void;
  onConfirm: ConfirmFn;
  onNotify: NotifyFn;
}

interface RedisHistoryEntry {
  id: string;
  command: string;
  db: number;
  durationMs: number;
}

const MAX_HISTORY_ITEMS = 25;

const QUICK_COMMANDS: readonly string[] = [
  'PING',
  'DBSIZE',
  'INFO memory',
  'INFO clients',
  'SLOWLOG GET 10',
  'CLIENT LIST',
];

function summarizeHistoryLabel(entry: RedisHistoryEntry): string {
  const compact = entry.command.replace(/\s+/g, ' ').trim();
  const shortCmd = compact.length > 42 ? `${compact.slice(0, 42)}…` : compact;
  return `[db${entry.db}] ${shortCmd} (${entry.durationMs}ms)`;
}

function outputTypeBadgeClass(outputType: string): string {
  const norm = (outputType ?? '').trim().toLowerCase();
  if (norm === 'error') return 'border-danger-border bg-danger-soft text-danger-fg';
  if (norm === 'nil' || norm === 'null') return 'border-line bg-sunken text-fg-3';
  if (norm === 'integer' || norm === 'number') return 'border-accent-border bg-accent-soft text-accent-fg';
  if (norm === 'array' || norm === 'map') return 'border-info-border bg-info-soft text-info-fg';
  return 'border-success-border bg-success-soft text-success-fg';
}

export default function RedisConsoleTab({
  serverId,
  conn,
  db,
  onDataMutated,
  onConfirm,
  onNotify,
}: RedisConsoleTabProps) {
  const [command, setCommand] = useState('PING');
  const [executing, setExecuting] = useState(false);
  const [execError, setExecError] = useState('');
  const [result, setResult] = useState<RedisExecResult | null>(null);
  const [history, setHistory] = useState<RedisHistoryEntry[]>([]);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const execSeqRef = useRef(0);
  const execAbortRef = useRef<AbortController | null>(null);
  const connScope = `${serverId}\0${conn.id}`;
  const connScopeRef = useRef(connScope);
  connScopeRef.current = connScope;

  const abortExec = useCallback(() => {
    if (execAbortRef.current) {
      execAbortRef.current.abort();
      execAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      abortExec();
    };
  }, [abortExec]);

  // 切换主机或连接时立即取消在途命令并清空结果与历史
  useEffect(() => {
    execSeqRef.current++;
    abortExec();
    setExecuting(false);
    setExecError('');
    setResult(null);
    setHistory([]);
  }, [connScope, abortExec]);

  const executeCommand = useCallback(
    async (overrideCmd?: string) => {
      if (executing) return;
      const targetCmd = (overrideCmd ?? command).trim();
      if (!targetCmd) {
        onNotify(false, '请输入需要执行的 Redis 命令');
        return;
      }

      const precheck = detectClientDangerousRedisCmd(targetCmd);
      if (precheck.isBlocked) {
        const msg =
          precheck.reason || `命令 ${precheck.command} 不支持在命令控制台中执行`;
        setExecError(msg);
        onNotify(false, msg);
        return;
      }

      if (conn.readOnly && (precheck.isWrite || precheck.isDangerous)) {
        const msg =
          '当前连接已开启「只读保护锁」，已拦截写入或高危命令。如需执行，请先在顶部工具栏解锁只读保护。';
        setExecError(msg);
        onNotify(false, '只读保护锁已开启，请先在顶部工具栏解锁只读保护');
        return;
      }

      const startScope = connScopeRef.current;
      let confirmedDanger = false;

      if (precheck.isDangerous) {
        const snippet = targetCmd.length > 220 ? `${targetCmd.slice(0, 220)}…` : targetCmd;
        const ok = await onConfirm(
          '高危 Redis 命令确认',
          `${precheck.reason || '检测到高危 Redis 命令'}：\n\n${snippet}\n\n目标连接：${conn.name} / db${db}\n确认继续执行吗？`,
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
        abortExec();
        const ctrl = new AbortController();
        execAbortRef.current = ctrl;
        const seq = ++execSeqRef.current;

        setExecuting(true);
        setExecError('');

        try {
          const res = await api.execRedisCommand(
            serverId,
            conn.id,
            {
              db,
              command: targetCmd,
              confirmDangerous,
            },
            ctrl.signal,
          );
          if (seq !== execSeqRef.current || connScopeRef.current !== startScope) return;

          setResult(res);
          setHistory((prev) => {
            const deduped = prev.filter(
              (item) => item.command !== targetCmd || item.db !== db,
            );
            return [
              {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                command: targetCmd,
                db,
                durationMs: res.durationMs,
              },
              ...deduped,
            ].slice(0, MAX_HISTORY_ITEMS);
          });

          if (!res.isReadOnly) {
            onDataMutated?.();
          }
        } catch (err) {
          if (seq !== execSeqRef.current || connScopeRef.current !== startScope || isAbortError(err)) {
            return;
          }
          if (
            !confirmDangerous &&
            err instanceof ApiError &&
            (err.status === 409 || err.code === 'dangerous_sql')
          ) {
            setExecuting(false);
            const ok = await onConfirm(
              '高危 Redis 命令确认',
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
          setExecError(errorMessage(err, 'Redis 命令执行失败'));
        } finally {
          if (seq === execSeqRef.current) {
            setExecuting(false);
          }
        }
      };

      await runWithConfirmFlag(confirmedDanger);
    },
    [
      executing,
      command,
      conn.readOnly,
      conn.name,
      conn.id,
      db,
      serverId,
      onConfirm,
      onNotify,
      onDataMutated,
      abortExec,
    ],
  );

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void executeCommand();
    }
  };

  const historyOptions = useMemo<SelectOption[]>(() => {
    const placeholder = history.length > 0 ? `执行历史 (${history.length})` : '执行历史';
    return [
      { value: '', label: placeholder },
      ...history.map((h) => ({
        value: h.id,
        label: summarizeHistoryLabel(h),
      })),
    ];
  }, [history]);

  const outputLineCount = useMemo(() => {
    if (!result?.output) return 0;
    return result.output.split(/\r?\n/).length;
  }, [result?.output]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {/* 1. 单行不折行工具栏（严格 40px 高度 + 统一 28px / h-7 控件） */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            disabled={executing || !command.trim()}
            onClick={() => void executeCommand()}
            title="执行 Redis 命令 (Ctrl+Enter)"
            className="dv-btn-primary h-7 px-3 text-xs"
          >
            {executing ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Play className="h-3 w-3 fill-current" />
            )}
            <span>执行</span>
          </button>

          {executing && (
            <button
              type="button"
              onClick={() => {
                execSeqRef.current++;
                abortExec();
                setExecuting(false);
              }}
              className="dv-btn-danger h-7 px-2.5 text-xs"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              取消
            </button>
          )}

          <Select
            ariaLabel="会话 Redis 命令执行历史"
            title="选择本会话执行过的命令填入输入框"
            size="xs"
            disabled={history.length === 0 || executing}
            value=""
            options={historyOptions}
            onChange={(selectedId) => {
              const found = history.find((h) => h.id === selectedId);
              if (found) {
                setCommand(found.command);
                requestAnimationFrame(() => textareaRef.current?.focus());
              }
            }}
          />

          <button
            type="button"
            disabled={!command}
            onClick={() => {
              setCommand('');
              requestAnimationFrame(() => textareaRef.current?.focus());
            }}
            title="清空命令输入框"
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            <Eraser className="h-3.5 w-3.5" />
            清空
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            title={`当前命令将在逻辑库 db${db} 中执行`}
            className="font-mono-code inline-flex h-7 items-center rounded-sm border border-line bg-surface-2 px-2 text-xs font-semibold text-fg-2"
          >
            db{db}
          </span>
        </div>
      </div>

      {/* 2. 深色嵌入命令输入区 + 固定 28px (h-7) 快捷诊断芯片栏 */}
      <div className="dv-term-panel flex shrink-0 flex-col border-b border-line">
        <textarea
          ref={textareaRef}
          aria-label="Redis 命令输入框"
          value={command}
          spellCheck={false}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="输入单条 Redis 命令（支持双引号参数，如 GET &quot;user:1001&quot;，按 Ctrl+Enter 执行）"
          className="font-mono-code h-28 w-full resize-none border-0 bg-transparent px-4 py-3 text-xs leading-[1.6] text-term-fg caret-accent placeholder:text-term-muted outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/35"
        />

        <div
          aria-label="常用只读诊断命令"
          className="dv-no-scrollbar flex h-7 shrink-0 items-center justify-between gap-2 overflow-x-auto border-t border-term-line bg-term-surface px-3.5 text-xs"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 text-xs font-medium text-term-muted">快捷命令</span>
            {QUICK_COMMANDS.map((chip) => (
              <button
                key={chip}
                type="button"
                disabled={executing}
                onClick={() => {
                  setCommand(chip);
                  void executeCommand(chip);
                }}
                className="font-mono-code inline-flex h-5 shrink-0 items-center rounded-sm border border-term-line bg-term-surface-2 px-2 text-xs text-term-fg/85 transition hover:border-accent/50 hover:text-term-fg disabled:opacity-50"
              >
                {chip}
              </button>
            ))}
          </div>

          <span className="font-mono-code shrink-0 text-xs text-term-muted">
            Ctrl+Enter
          </span>
        </div>
      </div>

      {/* 3. 执行报错与结果展示区 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
        {execError && (
          <div className="shrink-0 border-b border-danger-border bg-surface px-4 py-2.5">
            <InlineAlert tone="error" message={execError} />
          </div>
        )}

        {executing && !result ? (
          <div className="flex flex-1 items-center justify-center gap-2.5 text-xs text-fg-3">
            <LatticeLoader />
            <span>正在远端执行 Redis 命令…</span>
          </div>
        ) : result ? (
          <>
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-3.5">
              <div className="flex min-w-0 items-center gap-2 text-xs">
                <Terminal className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                <span
                  title={result.command}
                  className="font-mono-code truncate font-semibold text-fg"
                >
                  {result.command}
                </span>
                {result.outputType && (
                  <span
                    className={`font-mono-code shrink-0 rounded-sm border px-1.5 py-0.5 text-caption font-semibold uppercase ${outputTypeBadgeClass(
                      result.outputType,
                    )}`}
                  >
                    {result.outputType}
                  </span>
                )}
                <span className="font-mono-code inline-flex shrink-0 items-center gap-1 text-xs text-fg-3">
                  <Clock className="h-3 w-3" />
                  {result.durationMs} ms
                </span>
                {result.truncated && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-warning-border bg-warning-soft px-1.5 py-0.5 text-xs font-medium text-warning-fg">
                    <AlertTriangle className="h-3 w-3" />
                    输出较长已截断展示
                  </span>
                )}
              </div>

              <button
                type="button"
                disabled={!result.output}
                onClick={() =>
                  void copyWithNotify(result.output, '已复制命令输出结果', onNotify)
                }
                className="dv-btn-secondary h-7 shrink-0 px-2.5 text-xs"
              >
                <Copy className="h-3.5 w-3.5" />
                复制输出
              </button>
            </div>

            <div className="dv-term-panel min-h-0 flex-1 overflow-auto p-4">
              <pre className="font-mono-code whitespace-pre-wrap break-words text-xs leading-[1.6] text-term-fg select-text">
                {result.output || '(empty)'}
              </pre>
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center bg-surface-2 p-6 text-center">
            <p className="text-xs font-medium text-fg-3">
              按{' '}
              <kbd className="font-mono-code rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-fg-2">
                Ctrl+Enter
              </kbd>{' '}
              执行命令，或点击上方常用只读诊断芯片
            </p>
          </div>
        )}
      </div>

      {/* 4. 底部状态栏（严格 40px / --dv-footer-h，与侧边栏底栏齐平） */}
      <div className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-3 text-xs text-fg-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span>
            当前库 <strong className="font-mono-code text-fg">db{db}</strong>
          </span>
          {result && (
            <>
              <span className="text-fg-3">·</span>
              <span className="text-fg-3">
                {result.isReadOnly ? '只读命令' : '写入命令'}
              </span>
              <span className="text-fg-3">·</span>
              <span className="text-fg-3">
                <span className="font-mono-code">{outputLineCount}</span> 行输出
              </span>
            </>
          )}
        </div>

        <span
          className={`shrink-0 text-xs text-fg-3 ${result ? 'font-mono-code' : ''}`}
        >
          {result ? `${result.durationMs} ms` : '就绪'}
        </span>
      </div>
    </div>
  );
}
