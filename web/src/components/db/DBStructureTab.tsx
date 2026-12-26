import { useCallback, useEffect, useRef, useState } from 'react';
import { Code2, Copy, KeyRound, Layers, ListTree, RefreshCw, Table2 } from 'lucide-react';
import { isAbortError } from '../../aiStream';
import { api } from '../../api';
import type { DBTableDetail, NotifyFn } from '../../types';
import { copyWithNotify, errorMessage } from '../../utils';
import InlineAlert from '../InlineAlert';
import LatticeLoader from '../fx/LatticeLoader';

export interface DBStructureTabProps {
  serverId: string;
  connId: string;
  database: string;
  table: string;
  refreshKey?: number;
  onNotify: NotifyFn;
}

function keyBadgeClass(key: string): string {
  const upper = key.trim().toUpperCase();
  if (upper === 'PRI') return 'border-warning-border bg-warning-soft text-warning-fg';
  if (upper === 'UNI') return 'border-accent-border bg-accent-soft text-accent-fg';
  if (upper === 'MUL') return 'border-line bg-sunken text-fg-2';
  return 'border-line bg-surface-2 text-fg-3';
}

export default function DBStructureTab({
  serverId,
  connId,
  database,
  table,
  refreshKey = 0,
  onNotify,
}: DBStructureTabProps) {
  const [detail, setDetail] = useState<DBTableDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastTargetKeyRef = useRef('');

  const targetKey = `${serverId}\0${connId}\0${database}\0${table}`;

  const fetchSchema = useCallback(
    async (isSameTargetRefresh: boolean) => {
      if (!serverId || !connId || !database || !table) return;

      if (abortRef.current) {
        abortRef.current.abort();
      }
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const seq = ++reqSeqRef.current;

      if (!isSameTargetRefresh) {
        setDetail(null);
      }
      setError('');
      setLoading(true);

      try {
        const res = await api.inspectDBTable(serverId, connId, database, table, ctrl.signal);
        if (seq !== reqSeqRef.current) return;
        setDetail(res);
      } catch (err) {
        if (seq !== reqSeqRef.current || isAbortError(err)) return;
        setError(errorMessage(err, '读取表结构与建表 DDL 失败'));
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [serverId, connId, database, table],
  );

  useEffect(() => {
    const sameTarget = lastTargetKeyRef.current === targetKey;
    lastTargetKeyRef.current = targetKey;
    void fetchSchema(sameTarget);
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, [targetKey, refreshKey, fetchSchema]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-surface-2">
      {/* 顶部结构摘要与动作条（40px 高度，统一 28px 控件） */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="font-mono-code inline-flex items-center gap-1.5 font-semibold text-fg">
            <Table2 className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
            <span className="truncate">
              {database}.{table}
            </span>
          </span>

          {detail && (
            <>
              <span
                className={`rounded-sm border px-1.5 py-0.5 text-xs font-semibold ${
                  detail.type === 'VIEW'
                    ? 'border-info-border bg-info-soft text-info-fg'
                    : 'border-accent-border bg-accent-soft text-accent-fg'
                }`}
              >
                {detail.type === 'VIEW' ? '视图 (VIEW)' : '数据表 (BASE TABLE)'}
              </span>
              <span className="text-xs text-fg-3">
                {detail.columns.length} 个字段 · {detail.indexes.length} 个索引
              </span>
              {detail.primaryKey.length > 0 ? (
                <span className="font-mono-code inline-flex items-center gap-1 rounded-sm border border-warning-border bg-warning-soft px-1.5 py-0.5 text-xs font-semibold text-warning-fg">
                  <KeyRound className="h-3 w-3 shrink-0 text-warning-fg" />
                  PK: {detail.primaryKey.join(', ')}
                </span>
              ) : detail.type === 'BASE TABLE' ? (
                <span className="rounded-sm border border-line bg-sunken px-1.5 py-0.5 text-xs text-fg-3">
                  未定义主键
                </span>
              ) : null}
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {detail?.ddl && (
            <button
              type="button"
              onClick={() => void copyWithNotify(detail.ddl, `已复制 ${table} 建表 DDL`, onNotify)}
              className="dv-btn-secondary h-7 px-2.5 text-xs"
            >
              <Copy className="h-3.5 w-3.5 text-accent-fg" />
              复制 DDL
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchSchema(true)}
            aria-label="刷新表结构"
            className="dv-btn-secondary h-7 w-7 px-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-accent-fg ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* 主体滚动区 */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {error && <InlineAlert tone="error" mono={false} message={error} />}

        {loading && !detail ? (
          <div className="dv-card flex h-56 items-center justify-center gap-2.5 text-xs text-fg-3">
            <LatticeLoader />
            <span>正在读取字段、索引与 DDL 结构…</span>
          </div>
        ) : detail ? (
          <>
            {/* 1. 字段结构列表 */}
            <section aria-label="表字段结构" className="dv-card overflow-hidden">
              <div className="flex items-center justify-between border-b border-line bg-surface-2 px-4 py-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                  <Layers className="h-3.5 w-3.5 text-accent-fg" />
                  <span>字段列表</span>
                  <span className="font-mono-code rounded bg-accent-soft px-1.5 py-0.5 text-xs font-semibold text-accent-fg">
                    {detail.columns.length}
                  </span>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-line bg-surface-2 text-xs font-semibold text-fg-3">
                    <tr>
                      <th className="w-10 px-3 py-2 text-center">#</th>
                      <th className="px-3 py-2">字段名</th>
                      <th className="px-3 py-2">类型</th>
                      <th className="w-16 px-3 py-2 text-center">可空</th>
                      <th className="w-20 px-3 py-2 text-center">键</th>
                      <th className="px-3 py-2">默认值</th>
                      <th className="px-3 py-2">额外属性</th>
                      <th className="px-4 py-2">注释</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line bg-surface">
                    {detail.columns.map((col, idx) => {
                      const isPk = detail.primaryKey.includes(col.name) || col.key.toUpperCase() === 'PRI';
                      return (
                        <tr key={col.name} className="hover:bg-surface-2">
                          <td className="font-mono-code tabular-nums px-3 py-2 text-center text-xs text-fg-3">
                            {idx + 1}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2">
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono-code font-semibold text-fg">{col.name}</span>
                              {isPk && (
                                <span title="主键字段">
                                  <KeyRound className="h-3 w-3 shrink-0 text-warning-fg" />
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3 py-2 text-xs font-medium text-accent-fg">
                            {col.columnType || col.dataType}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-center">
                            <span
                              className={`font-mono-code inline-block rounded px-1.5 py-0.5 text-caption font-semibold ${
                                col.nullable
                                  ? 'bg-sunken text-fg-3'
                                  : 'bg-danger-soft text-danger-fg'
                              }`}
                            >
                              {col.nullable ? 'YES' : 'NO'}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-center">
                            {col.key ? (
                              <span
                                className={`font-mono-code inline-block rounded border px-1.5 py-0.5 text-caption font-semibold ${keyBadgeClass(
                                  col.key,
                                )}`}
                              >
                                {col.key}
                              </span>
                            ) : (
                              <span className="text-fg-3">—</span>
                            )}
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3 py-2 text-xs">
                            {col.defaultValue === null ? (
                              <span className="italic text-fg-3">NULL</span>
                            ) : col.defaultValue === '' ? (
                              <span className="text-fg-3">''</span>
                            ) : (
                              <span className="text-fg">{col.defaultValue}</span>
                            )}
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3 py-2 text-xs text-fg-2">
                            {col.extra || <span className="text-fg-3">—</span>}
                          </td>
                          <td className="max-w-[280px] px-4 py-2 text-fg-2">
                            {col.comment ? (
                              <span title={col.comment} className="line-clamp-2 break-words">
                                {col.comment}
                              </span>
                            ) : (
                              <span className="text-fg-3">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* 2. 索引列表 */}
            <section aria-label="表索引列表" className="dv-card overflow-hidden">
              <div className="flex items-center justify-between border-b border-line bg-surface-2 px-4 py-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                  <ListTree className="h-3.5 w-3.5 text-accent-fg" />
                  <span>索引列表</span>
                  <span className="font-mono-code rounded bg-accent-soft px-1.5 py-0.5 text-xs font-semibold text-accent-fg">
                    {detail.indexes.length}
                  </span>
                </div>
              </div>

              {detail.indexes.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-fg-3">
                  {detail.type === 'VIEW' ? '视图对象不包含物理索引' : '当前数据表未创建索引'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-line bg-surface-2 text-xs font-semibold text-fg-3">
                      <tr>
                        <th className="px-4 py-2">索引名</th>
                        <th className="w-24 px-3 py-2 text-center">唯一</th>
                        <th className="w-24 px-3 py-2 text-center">类型</th>
                        <th className="px-3 py-2">字段列</th>
                        <th className="px-4 py-2">注释</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line bg-surface">
                      {detail.indexes.map((idxItem) => {
                        const isPrimary = idxItem.name.toUpperCase() === 'PRIMARY';
                        return (
                          <tr key={idxItem.name} className="hover:bg-surface-2">
                            <td className="whitespace-nowrap px-4 py-2">
                              <span
                                className={`font-mono-code font-semibold ${
                                  isPrimary ? 'text-warning-fg' : 'text-fg'
                                }`}
                              >
                                {idxItem.name}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 text-center">
                              <span
                                className={`inline-block rounded border px-1.5 py-0.5 text-caption font-semibold ${
                                  idxItem.unique
                                    ? 'border-accent-border bg-accent-soft text-accent-fg'
                                    : 'border-line bg-surface-2 text-fg-2'
                                }`}
                              >
                                {idxItem.unique ? '唯一' : '普通'}
                              </span>
                            </td>
                            <td className="font-mono-code whitespace-nowrap px-3 py-2 text-center text-xs text-fg-2">
                              {idxItem.indexType || 'BTREE'}
                            </td>
                            <td className="px-3 py-2">
                              <div className="flex flex-wrap items-center gap-1">
                                {idxItem.columns.map((colName, cIdx) => (
                                  <span
                                    key={`${idxItem.name}-${colName}-${cIdx}`}
                                    className="font-mono-code inline-flex items-center gap-1 rounded-sm border border-line bg-surface-2 px-1.5 py-0.5 text-xs text-fg"
                                  >
                                    <span className="text-caption text-fg-3">{cIdx + 1}.</span>
                                    {colName}
                                  </span>
                                ))}
                              </div>
                            </td>
                            <td className="px-4 py-2 text-fg-2">
                              {idxItem.comment || <span className="text-fg-3">—</span>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* 3. SHOW CREATE TABLE 建表 DDL */}
            <section aria-label="建表 DDL 语句" className="dv-card overflow-hidden">
              <div className="flex items-center justify-between border-b border-line bg-surface-2 px-4 py-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                  <Code2 className="h-3.5 w-3.5 text-accent-fg" />
                  <span>SHOW CREATE {detail.type === 'VIEW' ? 'VIEW' : 'TABLE'}</span>
                </div>
                <button
                  type="button"
                  disabled={!detail.ddl}
                  onClick={() => void copyWithNotify(detail.ddl, `已复制 ${table} 建表 DDL`, onNotify)}
                  className="dv-btn-tint-xs"
                >
                  <Copy className="h-3 w-3" />
                  复制 DDL
                </button>
              </div>
              <pre className="font-mono-code overflow-x-auto bg-bg p-4 text-xs leading-relaxed text-fg">
                {detail.ddl || '-- 未获取到 DDL 语句'}
              </pre>
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}
