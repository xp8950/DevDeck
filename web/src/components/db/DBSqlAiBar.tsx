import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ArrowDownToLine, Send, Settings, Sparkles, Square } from 'lucide-react';
import { isAbortError } from '../../aiStream';
import { ApiError, api } from '../../api';
import { extractSqlBlocksFromMarkdown } from '../../sqlHelpers';
import { errorMessage } from '../../utils';
import Badge from '../Badge';
import InlineAlert from '../InlineAlert';
import SimpleMarkdown from '../SimpleMarkdown';
import LatticeLoader from '../fx/LatticeLoader';

const AI_QUICK_PROMPTS = [
  '根据当前库表结构写一条常用聚合统计 SQL',
  '分析当前编辑器 SQL 的性能与索引优化建议',
  '写一条查看当前连接与慢查询状态的诊断 SQL',
];

export interface DBSqlAiBarHandle {
  explainLastError: () => void;
}

interface DBSqlAiBarProps {
  open: boolean;
  connScope: string;
  serverId: string;
  connId: string;
  exportDb: string;
  sql: string;
  lastAttemptSql: string;
  execError: string;
  aiBusy: boolean;
  onOpenChange: (open: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  onApplySqlBlock: (block: string, mode: 'replace' | 'append') => void;
  onOpenAISettings?: () => void;
}

/**
 * SQL 控制台可折叠 AI 助手面板：封装流式 SQL 生成、性能优化建议与报错诊断。
 */
const DBSqlAiBar = forwardRef<DBSqlAiBarHandle, DBSqlAiBarProps>(function DBSqlAiBar(
  {
    open,
    connScope,
    serverId,
    connId,
    exportDb,
    sql,
    lastAttemptSql,
    execError,
    aiBusy,
    onOpenChange,
    onBusyChange,
    onApplySqlBlock,
    onOpenAISettings,
  },
  ref,
) {
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiModel, setAiModel] = useState('');
  const [aiReply, setAiReply] = useState('');
  const [aiError, setAiError] = useState('');
  const [aiUnconfigured, setAiUnconfigured] = useState(false);

  const aiSeqRef = useRef(0);
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiStreamBufRef = useRef('');
  const aiRafRef = useRef(0);
  const connScopeRef = useRef(connScope);
  connScopeRef.current = connScope;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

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

  useEffect(() => {
    return () => {
      abortAiStream();
    };
  }, [abortAiStream]);

  // 切换主机或连接时立即终止在途流式生成并重置回复状态
  const prevScopeRef = useRef(connScope);
  useEffect(() => {
    if (prevScopeRef.current === connScope) return;
    prevScopeRef.current = connScope;
    aiSeqRef.current++;
    abortAiStream();
    onBusyChangeRef.current(false);
    setAiReply('');
    setAiError('');
    setAiUnconfigured(false);
  }, [connScope, abortAiStream]);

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
      const questionText = opts?.explainLastError
        ? ''
        : (opts?.customQuestion ?? aiPrompt).trim();
      const sqlContext = (opts?.explainLastError ? lastAttemptSql || sql : sql).trim();
      const errContext = opts?.explainLastError
        ? execError.trim() || undefined
        : opts?.customQuestion
          ? undefined
          : execError.trim() || undefined;

      if (!questionText && !errContext && !sqlContext) {
        setAiError('请输入自然语言需求，或在编辑器中填写需要分析的 SQL');
        return;
      }

      abortAiStream();
      const ctrl = new AbortController();
      aiAbortRef.current = ctrl;
      const seq = ++aiSeqRef.current;
      const startScope = connScopeRef.current;

      onOpenChange(true);
      onBusyChangeRef.current(true);
      setAiError('');
      setAiUnconfigured(false);
      setAiReply('');

      try {
        const res = await api.assistDBSqlStream(
          serverId,
          connId,
          {
            database: exportDb || undefined,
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
          onBusyChangeRef.current(false);
        }
      }
    },
    [
      aiPrompt,
      lastAttemptSql,
      sql,
      execError,
      abortAiStream,
      onOpenChange,
      serverId,
      connId,
      exportDb,
      scheduleAiDelta,
    ],
  );

  const handleStopAi = useCallback(() => {
    const partial = aiStreamBufRef.current;
    aiSeqRef.current++;
    abortAiStream();
    onBusyChangeRef.current(false);
    if (partial) {
      setAiReply(`${partial}\n\n*（已手动停止生成）*`);
    }
  }, [abortAiStream]);

  useImperativeHandle(
    ref,
    () => ({
      explainLastError: () => {
        void runAiAssist({ explainLastError: true });
      },
    }),
    [runAiAssist],
  );

  const hasEditorSql = Boolean(sql.trim());
  const aiSqlBlocks = useMemo(
    () => (open && aiReply ? extractSqlBlocksFromMarkdown(aiReply) : []),
    [open, aiReply],
  );

  if (!open) return null;

  return (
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
          <button type="button" onClick={handleStopAi} className="dv-btn-danger h-8 shrink-0 px-3">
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
            <button type="button" onClick={onOpenAISettings} className="dv-btn-primary h-8 shrink-0">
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
                        onClick={() => onApplySqlBlock(block, 'replace')}
                        className="dv-btn-tint-xs h-6 px-2.5"
                      >
                        <ArrowDownToLine className="h-3 w-3" />
                        {aiSqlBlocks.length > 1 ? `填入编辑器 (#${idx + 1})` : '填入编辑器'}
                      </button>
                      {hasEditorSql && (
                        <button
                          type="button"
                          onClick={() => onApplySqlBlock(block, 'append')}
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
  );
});

export default DBSqlAiBar;
