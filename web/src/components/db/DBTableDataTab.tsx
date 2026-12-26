import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Filter,
  KeyRound,
  Loader2,
  Maximize2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { isAbortError } from '../../aiStream';
import { api } from '../../api';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import {
  buildRowInsertSql,
  coerceCellDraftValue,
  formatCellEditDraft,
  formatCellPreview,
} from '../../sqlHelpers';
import type {
  ConfirmFn,
  DBCellValue,
  DBColumnInfo,
  DBConnView,
  DBExportFormat,
  DBMutateRowsInput,
  DBRowUpdateItem,
  DBTableRowsResult,
  NotifyFn,
} from '../../types';
import { copyWithNotify, errorMessage } from '../../utils';
import InlineAlert from '../InlineAlert';
import Modal from '../Modal';
import Select from '../Select';
import LatticeLoader from '../fx/LatticeLoader';
import SpringCheck from '../fx/SpringCheck';
import DBCellDrawer from './DBCellDrawer';

export interface DBTableDataTabProps {
  serverId: string;
  conn: DBConnView;
  database: string;
  table: string;
  tableType?: 'BASE TABLE' | 'VIEW';
  refreshKey?: number;
  onDirtyChange?: (dirty: boolean) => void;
  onDataMutated?: () => void;
  onConfirm?: ConfirmFn;
  onNotify: NotifyFn;
}

type PageSizeOption = 50 | 100 | 200;

interface ScopedQueryState {
  scopeKey: string;
  page: number;
  pageSize: PageSizeOption;
  orderBy: string;
  orderDir: 'ASC' | 'DESC';
  appliedWhere: string;
}

interface DraftInsertRow {
  id: string;
  values: Record<string, DBCellValue>;
}

interface PreparedRowItem {
  key: string;
  pk?: Record<string, DBCellValue>;
  row: DBCellValue[];
  rowIdx: number;
}

interface EditingCellState {
  mode: 'existing' | 'draft';
  targetId: string;
  pk?: Record<string, DBCellValue>;
  originalValue: DBCellValue;
  colIdx: number;
  colName: string;
  text: string;
}

interface DrawerCellState {
  mode: 'existing' | 'draft';
  targetId: string;
  pk?: Record<string, DBCellValue>;
  originalValue: DBCellValue;
  columnName: string;
  columnType: string;
  nullable: boolean;
  value: DBCellValue;
  canEdit: boolean;
}

interface PreviewModalState {
  payload: DBMutateRowsInput;
  previewSql: string[];
  hasDeletes: boolean;
}

const EMPTY_COLUMNS: DBColumnInfo[] = [];
const EMPTY_PK: string[] = [];

function cellValuesEqual(a: DBCellValue, b: DBCellValue, columnType?: string): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  return formatCellEditDraft(a, columnType) === formatCellEditDraft(b, columnType);
}

function resolveEffectiveExistingCell(
  rowUpdates: Record<string, DBRowUpdateItem>,
  rowKey: string,
  colName: string,
  originalVal: DBCellValue,
): DBCellValue {
  const item = rowUpdates[rowKey];
  if (item && Object.prototype.hasOwnProperty.call(item.changes, colName)) {
    return item.changes[colName];
  }
  return originalVal;
}

interface TableDataGridBodyProps {
  columns: readonly DBColumnInfo[];
  preparedRows: readonly PreparedRowItem[];
  draftRows: readonly DraftInsertRow[];
  rowUpdates: Record<string, DBRowUpdateItem>;
  deletedRows: Record<string, Record<string, DBCellValue>>;
  selectedKeys: Set<string>;
  editingCell: EditingCellState | null;
  editInputRef: RefObject<HTMLInputElement | null>;
  canMutate: boolean;
  canEditExistingRows: boolean;
  appliedWhere: string;
  onToggleRowSelect: (rowKey: string) => void;
  onUndoDeleteRow: (rowKey: string) => void;
  onRemoveDraftRow: (draftId: string) => void;
  onStartEditDraft: (draftId: string, colIdx: number, col: DBColumnInfo, cellVal: DBCellValue, hasVal: boolean) => void;
  onStartEditExisting: (
    rowKey: string,
    pk: Record<string, DBCellValue>,
    colIdx: number,
    col: DBColumnInfo,
    origVal: DBCellValue,
    effVal: DBCellValue,
  ) => void;
  onChangeEditText: (text: string) => void;
  onCommitEdit: (overrideNull?: boolean) => void;
  onCancelEdit: () => void;
  onTabMoveEdit: (delta: 1 | -1) => void;
  onOpenDrawer: (state: DrawerCellState) => void;
}

const TableDataGridBody = memo(function TableDataGridBody({
  columns,
  preparedRows,
  draftRows,
  rowUpdates,
  deletedRows,
  selectedKeys,
  editingCell,
  editInputRef,
  canMutate,
  canEditExistingRows,
  appliedWhere,
  onToggleRowSelect,
  onUndoDeleteRow,
  onRemoveDraftRow,
  onStartEditDraft,
  onStartEditExisting,
  onChangeEditText,
  onCommitEdit,
  onCancelEdit,
  onTabMoveEdit,
  onOpenDrawer,
}: TableDataGridBodyProps) {
  return (
    <tbody className="divide-y divide-line">
      {/* 新增行草稿区 */}
      {draftRows.map((draft) => (
        <tr
          key={draft.id}
          className="bg-success-soft transition-colors hover:bg-success-soft"
        >
          <td className="sticky left-0 z-10 border-r border-line bg-success-soft px-1.5 py-1 text-center">
            <button
              type="button"
              title="移除此新增草稿行"
              aria-label="移除此新增草稿行"
              onClick={() => onRemoveDraftRow(draft.id)}
              className="inline-flex h-5 w-5 items-center justify-center rounded text-danger-fg transition hover:bg-danger-soft hover:text-danger-fg"
            >
              <X className="h-3 w-3" />
            </button>
          </td>
          {columns.map((col, colIdx) => {
            const hasVal = Object.prototype.hasOwnProperty.call(draft.values, col.name);
            const cellVal: DBCellValue = hasVal ? draft.values[col.name] : null;
            const isEditing =
              editingCell?.mode === 'draft' &&
              editingCell.targetId === draft.id &&
              editingCell.colIdx === colIdx;
            const isAutoInc = col.extra.toLowerCase().includes('auto_increment');
            const preview = hasVal ? formatCellPreview(cellVal, 72) : null;

            return (
              <td
                key={col.name}
                style={{
                  width: `var(--tbl-col-${colIdx}, auto)`,
                  minWidth: `var(--tbl-col-${colIdx}, 116px)`,
                  maxWidth: `var(--tbl-col-${colIdx}, 280px)`,
                }}
                onDoubleClick={() => {
                  if (!canMutate) return;
                  onStartEditDraft(draft.id, colIdx, col, cellVal, hasVal);
                }}
                className="border-r border-line px-2.5 py-1 last:border-r-0"
              >
                {isEditing ? (
                  <div className="flex items-center gap-1">
                    <input
                      ref={editInputRef}
                      type="text"
                      value={editingCell.text}
                      aria-label={`编辑新增行 ${col.name}`}
                      placeholder={isAutoInc ? 'AUTO' : col.defaultValue ?? ''}
                      onChange={(e) => onChangeEditText(e.target.value)}
                      onBlur={() => onCommitEdit()}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          onCommitEdit();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          onCancelEdit();
                        } else if (e.key === 'Tab') {
                          e.preventDefault();
                          onTabMoveEdit(e.shiftKey ? -1 : 1);
                        }
                      }}
                      className="font-mono-code h-6 min-w-0 flex-1 rounded-sm border border-accent bg-surface px-1.5 text-xs text-fg focus:outline-none"
                    />
                    {col.nullable && (
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => onCommitEdit(true)}
                        title="设为 NULL"
                        className="font-mono-code shrink-0 rounded-sm border border-line-strong bg-sunken px-1 py-0.5 text-caption font-semibold text-fg-2 hover:bg-line"
                      >
                        NULL
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="group/cell flex min-h-[22px] items-center justify-between gap-1.5">
                    {!hasVal ? (
                      <span className="font-mono-code truncate text-xs italic text-success-fg/65">
                        {isAutoInc
                          ? '<AUTO>'
                          : col.defaultValue !== null
                            ? `<DEFAULT: ${col.defaultValue}>`
                            : '<双击填写>'}
                      </span>
                    ) : preview?.isNull ? (
                      <span className="font-mono-code inline-flex h-[18px] items-center rounded-sm border border-line bg-sunken px-1.5 text-caption font-semibold text-fg-3">
                        NULL
                      </span>
                    ) : (
                      <span className="font-mono-code flex min-w-0 items-center gap-1.5 truncate text-xs text-success-fg">
                        {preview?.isJson && (
                          <span className="shrink-0 rounded-sm border border-accent-border bg-accent-soft px-1 text-caption font-semibold leading-4 text-accent-fg">
                            JSON
                          </span>
                        )}
                        <span className="truncate">
                          {preview?.text === '' ? '""' : preview?.text}
                        </span>
                      </span>
                    )}
                    {canMutate && (
                      <button
                        type="button"
                        aria-label={`在抽屉中编辑 ${col.name}`}
                        title="展开长文本 / JSON 编辑器"
                        onClick={() =>
                          onOpenDrawer({
                            mode: 'draft',
                            targetId: draft.id,
                            originalValue: cellVal,
                            columnName: col.name,
                            columnType: col.columnType,
                            nullable: col.nullable,
                            value: cellVal,
                            canEdit: true,
                          })
                        }
                        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-3 opacity-0 transition group-hover/cell:opacity-100 hover:bg-surface hover:text-accent-fg"
                      >
                        <Maximize2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}
              </td>
            );
          })}
        </tr>
      ))}

      {/* 现有数据行 */}
      {preparedRows.length === 0 && draftRows.length === 0 ? (
        <tr>
          <td
            colSpan={columns.length + 1}
            className="py-16 text-center text-xs text-fg-3"
          >
            {appliedWhere ? '没有符合当前 WHERE 条件的数据行' : '当前数据表为空'}
          </td>
        </tr>
      ) : (
        preparedRows.map((item, idx) => {
          const checked = selectedKeys.has(item.key);
          const markedDeleted = Boolean(deletedRows[item.key]);
          const rowDirty = Boolean(rowUpdates[item.key]);
          const rowBg = markedDeleted
            ? 'bg-danger-soft text-danger-fg'
            : checked
              ? 'bg-accent-soft'
              : idx % 2 === 1
                ? 'bg-surface-2 hover:bg-surface-2'
                : 'bg-surface hover:bg-surface-2';

          return (
            <tr key={item.key} className={`transition-colors ${rowBg}`}>
              <td
                className={`sticky left-0 z-10 border-r border-line px-2.5 py-1 text-center ${
                  markedDeleted
                    ? 'bg-danger-soft'
                    : checked
                      ? 'bg-accent-soft'
                      : idx % 2 === 1
                        ? 'bg-surface-2'
                        : 'bg-surface'
                }`}
              >
                {markedDeleted ? (
                  <button
                    type="button"
                    title="撤销删除此行"
                    aria-label="撤销删除此行"
                    onClick={() => onUndoDeleteRow(item.key)}
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-danger-fg transition hover:bg-danger-soft"
                  >
                    <Undo2 className="h-3 w-3" />
                  </button>
                ) : (
                  <SpringCheck
                    ariaLabel={`选择第 ${idx + 1} 行`}
                    checked={checked}
                    onChange={() => onToggleRowSelect(item.key)}
                  />
                )}
              </td>

              {columns.map((col, colIdx) => {
                const origVal = item.row[colIdx] ?? null;
                const effVal = resolveEffectiveExistingCell(
                  rowUpdates,
                  item.key,
                  col.name,
                  origVal,
                );
                const cellChanged =
                  rowDirty &&
                  Boolean(
                    rowUpdates[item.key] &&
                      Object.prototype.hasOwnProperty.call(
                        rowUpdates[item.key].changes,
                        col.name,
                      ),
                  );
                const isEditing =
                  editingCell?.mode === 'existing' &&
                  editingCell.targetId === item.key &&
                  editingCell.colIdx === colIdx;
                const preview = formatCellPreview(effVal, 72);

                const openCellDrawer = () => {
                  onOpenDrawer({
                    mode: 'existing',
                    targetId: item.key,
                    pk: item.pk,
                    originalValue: origVal,
                    columnName: col.name,
                    columnType: col.columnType,
                    nullable: col.nullable,
                    value: effVal,
                    canEdit: canEditExistingRows && !markedDeleted,
                  });
                };

                return (
                  <td
                    key={col.name}
                    style={{
                      width: `var(--tbl-col-${colIdx}, auto)`,
                      minWidth: `var(--tbl-col-${colIdx}, 116px)`,
                      maxWidth: `var(--tbl-col-${colIdx}, 280px)`,
                    }}
                    onDoubleClick={() => {
                      if (!canEditExistingRows || markedDeleted || !item.pk) return;
                      onStartEditExisting(item.key, item.pk, colIdx, col, origVal, effVal);
                    }}
                    className={`border-r border-line px-2.5 py-1 last:border-r-0 ${
                      cellChanged && !markedDeleted ? 'dv-row-dirty' : ''
                    } ${markedDeleted ? 'line-through opacity-60' : ''}`}
                  >
                    {isEditing ? (
                      <div className="flex items-center gap-1">
                        <input
                          ref={editInputRef}
                          type="text"
                          value={editingCell.text}
                          aria-label={`编辑 ${col.name}`}
                          onChange={(e) => onChangeEditText(e.target.value)}
                          onBlur={() => onCommitEdit()}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              onCommitEdit();
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              e.stopPropagation();
                              onCancelEdit();
                            } else if (e.key === 'Tab') {
                              e.preventDefault();
                              onTabMoveEdit(e.shiftKey ? -1 : 1);
                            }
                          }}
                          className="font-mono-code h-6 min-w-0 flex-1 rounded-sm border border-accent bg-surface px-1.5 text-xs text-fg focus:outline-none"
                        />
                        {col.nullable && (
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => onCommitEdit(true)}
                            title="设为 NULL"
                            className="font-mono-code shrink-0 rounded-sm border border-line-strong bg-sunken px-1 py-0.5 text-caption font-semibold text-fg-2 hover:bg-line"
                          >
                            NULL
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="group/cell flex min-h-[22px] items-center justify-between gap-1.5">
                        {preview.isNull ? (
                          <span className="font-mono-code inline-flex h-[18px] items-center rounded-sm border border-line/90 bg-sunken px-1.5 text-caption font-semibold text-fg-3">
                            NULL
                          </span>
                        ) : (
                          <span
                            onClick={
                              preview.truncated || preview.isJson ? openCellDrawer : undefined
                            }
                            title={
                              preview.truncated || preview.isJson
                                ? '点击打开详情抽屉查看完整内容'
                                : preview.text
                            }
                            className={`font-mono-code flex min-w-0 items-center gap-1.5 truncate text-xs text-fg ${
                              preview.truncated || preview.isJson
                                ? 'cursor-pointer hover:text-accent-fg'
                                : ''
                            }`}
                          >
                            {preview.isJson && (
                              <span className="shrink-0 rounded-sm border border-accent-border bg-accent-soft px-1 text-caption font-semibold leading-4 text-accent-fg">
                                JSON
                              </span>
                            )}
                            <span className="truncate">{preview.text}</span>
                          </span>
                        )}
                        <button
                          type="button"
                          aria-label={`展开查看 ${col.name} 单元格详情`}
                          title="查看完整内容 / JSON 格式化"
                          onClick={openCellDrawer}
                          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-3 opacity-0 transition group-hover/cell:opacity-100 focus-visible:opacity-100 hover:bg-surface hover:text-accent-fg"
                        >
                          <Maximize2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </td>
                );
              })}
            </tr>
          );
        })
      )}
    </tbody>
  );
});

interface TableDataGridProps extends TableDataGridBodyProps {
  scopeKey: string;
  pkSet: Set<string>;
  orderBy: string;
  orderDir: 'ASC' | 'DESC';
  allPageSelected: boolean;
  somePageSelected: boolean;
  onToggleSelectAll: () => void;
  onToggleSort: (colName: string) => void;
}

const TableDataGrid = memo(function TableDataGrid({
  scopeKey,
  columns,
  pkSet,
  orderBy,
  orderDir,
  allPageSelected,
  somePageSelected,
  onToggleSelectAll,
  onToggleSort,
  ...bodyProps
}: TableDataGridProps) {
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setColWidths({});
  }, [scopeKey]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const startColResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, colName: string) => {
      e.preventDefault();
      e.stopPropagation();
      dragCleanupRef.current?.();

      const thEl = e.currentTarget.parentElement;
      const startWidth =
        colWidths[colName] ?? Math.round(thEl?.getBoundingClientRect().width ?? 150);
      const startX = e.clientX;
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onMove = (ev: PointerEvent) => {
        const nextW = Math.max(76, Math.min(960, Math.round(startWidth + (ev.clientX - startX))));
        setColWidths((prev) => (prev[colName] === nextW ? prev : { ...prev, [colName]: nextW }));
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
    for (let i = 0; i < columns.length; i++) {
      const w = colWidths[columns[i].name];
      if (w) {
        vars[`--tbl-col-${i}`] = `${w}px`;
      }
    }
    return vars as CSSProperties;
  }, [columns, colWidths]);

  return (
    <table style={tableColVars} className="w-full border-collapse text-left text-xs">
      <thead className="dv-thead-sticky sticky top-0 z-20 bg-surface-2">
        <tr>
          <th className="sticky left-0 z-30 w-9 border-r border-line bg-surface-2 px-2.5 py-2 text-center">
            <SpringCheck
              ariaLabel="全选当前页数据行"
              checked={allPageSelected}
              indeterminate={somePageSelected}
              disabled={bodyProps.preparedRows.length === 0}
              onChange={onToggleSelectAll}
            />
          </th>
          {columns.map((col, colIdx) => {
            const isPk = col.key === 'PRI' || pkSet.has(col.name);
            const sorted = orderBy === col.name;
            const tooltip = [
              `${col.name} (${col.columnType})`,
              col.nullable ? 'NULL' : 'NOT NULL',
              col.defaultValue !== null ? `DEFAULT ${col.defaultValue}` : '',
              col.extra || '',
              col.comment || '',
            ]
              .filter(Boolean)
              .join(' · ');

            return (
              <th
                key={col.name}
                title={tooltip}
                style={{
                  width: `var(--tbl-col-${colIdx}, auto)`,
                  minWidth: `var(--tbl-col-${colIdx}, 116px)`,
                  maxWidth: `var(--tbl-col-${colIdx}, 280px)`,
                }}
                className="relative border-r border-line px-0 py-0 font-semibold text-fg-2 last:border-r-0"
              >
                <button
                  type="button"
                  onClick={() => onToggleSort(col.name)}
                  className={`group flex h-8 w-full items-center justify-between gap-2 px-2.5 pr-3 text-left transition hover:bg-sunken ${
                    sorted ? 'bg-accent-soft text-accent-fg' : ''
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    {isPk && (
                      <span
                        title="主键列 (Primary Key)"
                        className="font-mono-code inline-flex h-4 shrink-0 items-center gap-0.5 rounded-sm border border-warning-border bg-warning-soft px-1 text-caption font-semibold leading-none text-warning-fg"
                      >
                        <KeyRound className="h-2.5 w-2.5" />
                        PK
                      </span>
                    )}
                    <span className="font-mono-code truncate text-xs font-semibold">
                      {col.name}
                    </span>
                    <span className="font-mono-code hidden truncate text-caption font-normal text-fg-3 xl:inline">
                      {col.dataType}
                    </span>
                  </span>
                  <span className="shrink-0">
                    {sorted ? (
                      orderDir === 'ASC' ? (
                        <ArrowUp className="h-3.5 w-3.5 text-accent-fg" />
                      ) : (
                        <ArrowDown className="h-3.5 w-3.5 text-accent-fg" />
                      )
                    ) : (
                      <ArrowUpDown className="h-3 w-3 text-fg-3 opacity-0 transition-opacity group-hover:opacity-100" />
                    )}
                  </span>
                </button>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`调整列 ${col.name} 宽度`}
                  title="拖拽调整列宽（双击恢复默认宽度）"
                  onPointerDown={(e) => startColResize(e, col.name)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setColWidths((prev) => {
                      if (!(col.name in prev)) return prev;
                      const copy = { ...prev };
                      delete copy[col.name];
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
      <TableDataGridBody columns={columns} {...bodyProps} />
    </table>
  );
});

export default function DBTableDataTab({
  serverId,
  conn,
  database,
  table,
  tableType = 'BASE TABLE',
  refreshKey = 0,
  onDirtyChange,
  onDataMutated,
  onConfirm,
  onNotify,
}: DBTableDataTabProps) {
  const scopeKey = `${serverId}::${conn.id}::${database}::${table}`;

  const [queryState, setQueryState] = useState<ScopedQueryState>(() => ({
    scopeKey,
    page: 1,
    pageSize: 50,
    orderBy: '',
    orderDir: 'ASC',
    appliedWhere: '',
  }));
  const [whereInput, setWhereInput] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [result, setResult] = useState<DBTableRowsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [draftRows, setDraftRows] = useState<DraftInsertRow[]>([]);
  const [rowUpdates, setRowUpdates] = useState<Record<string, DBRowUpdateItem>>({});
  const [deletedRows, setDeletedRows] = useState<Record<string, Record<string, DBCellValue>>>({});

  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const [drawerCell, setDrawerCell] = useState<DrawerCellState | null>(null);
  const [previewModal, setPreviewModal] = useState<PreviewModalState | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  const exportRef = useRef<HTMLDivElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const draftSeqRef = useRef(0);
  const reqSeqRef = useRef(0);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const effectiveQuery: ScopedQueryState =
    queryState.scopeKey === scopeKey
      ? queryState
      : {
          scopeKey,
          page: 1,
          pageSize: queryState.pageSize,
          orderBy: '',
          orderDir: 'ASC',
          appliedWhere: '',
        };

  const closeExport = useCallback(() => setExportOpen(false), []);
  useClickOutside(exportRef, exportOpen, closeExport);
  useEscapeKey(exportOpen, closeExport);

  // 切换主机 / 连接 / 库 / 表时重置所有查询、草稿与弹窗状态。
  useEffect(() => {
    setQueryState((prev) =>
      prev.scopeKey === scopeKey
        ? prev
        : {
            scopeKey,
            page: 1,
            pageSize: prev.pageSize,
            orderBy: '',
            orderDir: 'ASC',
            appliedWhere: '',
          },
    );
    setWhereInput('');
    setResult(null);
    setError('');
    setSelectedKeys(new Set());
    setDraftRows([]);
    setRowUpdates({});
    setDeletedRows({});
    setEditingCell(null);
    setDrawerCell(null);
    setPreviewModal(null);
    setExportOpen(false);
  }, [scopeKey]);

  // 开启只读保护锁时立即退出行内编辑态。
  useEffect(() => {
    if (conn.readOnly) {
      setEditingCell(null);
      setPreviewModal(null);
    }
  }, [conn.readOnly]);

  useEffect(() => {
    if (editingCell) {
      const id = window.setTimeout(() => {
        editInputRef.current?.focus();
        editInputRef.current?.select();
      }, 0);
      return () => window.clearTimeout(id);
    }
  }, [editingCell?.mode, editingCell?.targetId, editingCell?.colIdx]);

  // 拉取分页表数据（严格绑定 AbortController 与 scopeKey 防竞态串数据）。
  useEffect(() => {
    if (!database || !table) return;
    const controller = new AbortController();
    const reqId = ++reqSeqRef.current;
    const targetScope = scopeKey;
    setLoading(true);
    setError('');

    api
      .queryDBTableRows(
        serverId,
        conn.id,
        database,
        table,
        {
          page: effectiveQuery.page,
          pageSize: effectiveQuery.pageSize,
          orderBy: effectiveQuery.orderBy || undefined,
          orderDir: effectiveQuery.orderBy ? effectiveQuery.orderDir : undefined,
          where: effectiveQuery.appliedWhere || undefined,
        },
        controller.signal,
      )
      .then((res) => {
        if (
          controller.signal.aborted ||
          reqId !== reqSeqRef.current ||
          activeScopeRef.current !== targetScope
        ) {
          return;
        }
        setResult(res);
        setSelectedKeys(new Set());
        setEditingCell(null);
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          isAbortError(err) ||
          reqId !== reqSeqRef.current ||
          activeScopeRef.current !== targetScope
        ) {
          return;
        }
        setError(errorMessage(err, '加载表数据失败'));
      })
      .finally(() => {
        if (!controller.signal.aborted && reqId === reqSeqRef.current) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [
    scopeKey,
    serverId,
    conn.id,
    database,
    table,
    effectiveQuery.page,
    effectiveQuery.pageSize,
    effectiveQuery.orderBy,
    effectiveQuery.orderDir,
    effectiveQuery.appliedWhere,
    refreshKey,
    reloadTick,
  ]);

  const columns = result?.columns ?? EMPTY_COLUMNS;
  const colNames = useMemo(() => columns.map((c) => c.name), [columns]);
  const pkCols = result?.primaryKey ?? EMPTY_PK;
  const pkIndices = useMemo(
    () => pkCols.map((pk) => colNames.indexOf(pk)).filter((idx) => idx >= 0),
    [pkCols, colNames],
  );
  const pkSet = useMemo(() => new Set(pkCols), [pkCols]);
  const hasPrimaryKey = pkCols.length > 0 && pkIndices.length === pkCols.length;
  const canMutate = !conn.readOnly && tableType !== 'VIEW';
  const canEditExistingRows = canMutate && hasPrimaryKey;

  const preparedRows = useMemo<PreparedRowItem[]>(() => {
    const rawRows = result?.rows ?? [];
    return rawRows.map((row, rowIdx) => {
      let key = `idx:${effectiveQuery.page}:${rowIdx}`;
      let pk: Record<string, DBCellValue> | undefined;
      if (hasPrimaryKey) {
        const pkTuple: DBCellValue[] = [];
        const record: Record<string, DBCellValue> = {};
        for (let i = 0; i < pkCols.length; i++) {
          const val = row[pkIndices[i]] ?? null;
          pkTuple.push(val);
          record[pkCols[i]] = val;
        }
        key = `pk:${JSON.stringify(pkTuple)}`;
        pk = record;
      }
      return { key, pk, row, rowIdx };
    });
  }, [result?.rows, effectiveQuery.page, hasPrimaryKey, pkCols, pkIndices]);

  const updateCount = Object.keys(rowUpdates).length;
  const deleteCount = Object.keys(deletedRows).length;
  const insertCount = draftRows.length;
  const totalDirtyCount = insertCount + updateCount + deleteCount;
  const isDirty = totalDirtyCount > 0;

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  const discardAllChanges = useCallback(() => {
    setDraftRows([]);
    setRowUpdates({});
    setDeletedRows({});
    setEditingCell(null);
    setPreviewModal(null);
  }, []);

  const confirmDiscardIfDirty = useCallback(async (): Promise<boolean> => {
    if (totalDirtyCount === 0) return true;
    if (!onConfirm) {
      discardAllChanges();
      return true;
    }
    const ok = await onConfirm(
      '放弃未提交修改',
      '当前表存在未提交的新增、修改或删除记录，重新查询、排序或翻页后将丢失，是否继续？',
      { danger: true, confirmLabel: '放弃并继续' },
    );
    if (ok) {
      discardAllChanges();
    }
    return ok;
  }, [totalDirtyCount, onConfirm, discardAllChanges]);

  const getEffectiveExistingCell = useCallback(
    (rowKey: string, colName: string, originalVal: DBCellValue): DBCellValue =>
      resolveEffectiveExistingCell(rowUpdates, rowKey, colName, originalVal),
    [rowUpdates],
  );

  const applyExistingCellValue = useCallback(
    (
      rowKey: string,
      pk: Record<string, DBCellValue>,
      colName: string,
      columnType: string,
      originalVal: DBCellValue,
      nextVal: DBCellValue,
    ) => {
      setRowUpdates((prev) => {
        const existing = prev[rowKey];
        const nextChanges = existing ? { ...existing.changes } : {};
        if (cellValuesEqual(nextVal, originalVal, columnType)) {
          delete nextChanges[colName];
        } else {
          nextChanges[colName] = nextVal;
        }
        if (Object.keys(nextChanges).length === 0) {
          if (!existing) return prev;
          const copy = { ...prev };
          delete copy[rowKey];
          return copy;
        }
        return {
          ...prev,
          [rowKey]: { pk, changes: nextChanges },
        };
      });
    },
    [],
  );

  const applyDraftCellValue = useCallback(
    (draftId: string, colName: string, nextVal: DBCellValue | undefined) => {
      setDraftRows((prev) =>
        prev.map((d) => {
          if (d.id !== draftId) return d;
          const nextValues = { ...d.values };
          if (nextVal === undefined) {
            delete nextValues[colName];
          } else {
            nextValues[colName] = nextVal;
          }
          return { ...d, values: nextValues };
        }),
      );
    },
    [],
  );

  const editingCellRef = useRef<EditingCellState | null>(editingCell);
  editingCellRef.current = editingCell;
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  const draftRowsRef = useRef(draftRows);
  draftRowsRef.current = draftRows;
  const preparedRowsRef = useRef(preparedRows);
  preparedRowsRef.current = preparedRows;
  const rowUpdatesRef = useRef(rowUpdates);
  rowUpdatesRef.current = rowUpdates;

  const commitActiveEdit = useCallback(
    (overrideNull?: boolean): EditingCellState | null => {
      const cur = editingCellRef.current;
      if (!cur) return null;
      const col = columnsRef.current[cur.colIdx];
      if (!col) {
        editingCellRef.current = null;
        setEditingCell(null);
        return null;
      }
      if (cur.mode === 'existing' && cur.pk) {
        const nextVal: DBCellValue = overrideNull
          ? null
          : coerceCellDraftValue(cur.text, cur.originalValue, col.columnType);
        applyExistingCellValue(
          cur.targetId,
          cur.pk,
          col.name,
          col.columnType,
          cur.originalValue,
          nextVal,
        );
      } else if (cur.mode === 'draft') {
        if (overrideNull) {
          applyDraftCellValue(cur.targetId, col.name, null);
        } else if (cur.text === '' && cur.originalValue === null) {
          const draft = draftRowsRef.current.find((d) => d.id === cur.targetId);
          const hadExplicitEmpty =
            draft &&
            Object.prototype.hasOwnProperty.call(draft.values, col.name) &&
            draft.values[col.name] === '';
          applyDraftCellValue(cur.targetId, col.name, hadExplicitEmpty ? '' : undefined);
        } else {
          applyDraftCellValue(
            cur.targetId,
            col.name,
            coerceCellDraftValue(cur.text, cur.originalValue, col.columnType),
          );
        }
      }
      editingCellRef.current = null;
      setEditingCell(null);
      return cur;
    },
    [applyExistingCellValue, applyDraftCellValue],
  );

  const moveEditFocus = useCallback((finished: EditingCellState, delta: 1 | -1) => {
    const cols = columnsRef.current;
    const nextColIdx = finished.colIdx + delta;
    if (nextColIdx < 0 || nextColIdx >= cols.length) return;
    const nextCol = cols[nextColIdx];
    if (finished.mode === 'draft') {
      const draft = draftRowsRef.current.find((d) => d.id === finished.targetId);
      if (!draft) return;
      const hasVal = Object.prototype.hasOwnProperty.call(draft.values, nextCol.name);
      const curVal = hasVal ? draft.values[nextCol.name] : null;
      setEditingCell({
        mode: 'draft',
        targetId: draft.id,
        originalValue: curVal,
        colIdx: nextColIdx,
        colName: nextCol.name,
        text: hasVal && curVal !== null ? formatCellEditDraft(curVal, nextCol.columnType) : '',
      });
    } else {
      const rowItem = preparedRowsRef.current.find((r) => r.key === finished.targetId);
      if (!rowItem || !rowItem.pk) return;
      const origVal = rowItem.row[nextColIdx] ?? null;
      const effVal = resolveEffectiveExistingCell(
        rowUpdatesRef.current,
        rowItem.key,
        nextCol.name,
        origVal,
      );
      setEditingCell({
        mode: 'existing',
        targetId: rowItem.key,
        pk: rowItem.pk,
        originalValue: origVal,
        colIdx: nextColIdx,
        colName: nextCol.name,
        text: formatCellEditDraft(effVal, nextCol.columnType),
      });
    }
  }, []);

  const handleStartEditDraft = useCallback(
    (
      draftId: string,
      colIdx: number,
      col: DBColumnInfo,
      cellVal: DBCellValue,
      hasVal: boolean,
    ) => {
      commitActiveEdit();
      setEditingCell({
        mode: 'draft',
        targetId: draftId,
        originalValue: cellVal,
        colIdx,
        colName: col.name,
        text: hasVal && cellVal !== null ? formatCellEditDraft(cellVal, col.columnType) : '',
      });
    },
    [commitActiveEdit],
  );

  const handleStartEditExisting = useCallback(
    (
      rowKey: string,
      pk: Record<string, DBCellValue>,
      colIdx: number,
      col: DBColumnInfo,
      origVal: DBCellValue,
      effVal: DBCellValue,
    ) => {
      commitActiveEdit();
      setEditingCell({
        mode: 'existing',
        targetId: rowKey,
        pk,
        originalValue: origVal,
        colIdx,
        colName: col.name,
        text: formatCellEditDraft(effVal, col.columnType),
      });
    },
    [commitActiveEdit],
  );

  const handleChangeEditText = useCallback((text: string) => {
    setEditingCell((cur) => (cur ? { ...cur, text } : null));
  }, []);

  const handleCommitEdit = useCallback(
    (overrideNull?: boolean) => {
      commitActiveEdit(overrideNull);
    },
    [commitActiveEdit],
  );

  const handleCancelEdit = useCallback(() => {
    editingCellRef.current = null;
    setEditingCell(null);
  }, []);

  const handleTabMoveEdit = useCallback(
    (delta: 1 | -1) => {
      const fin = commitActiveEdit();
      if (fin) moveEditFocus(fin, delta);
    },
    [commitActiveEdit, moveEditFocus],
  );

  const handleRemoveDraftRow = useCallback((draftId: string) => {
    setDraftRows((prev) => prev.filter((d) => d.id !== draftId));
    setEditingCell((cur) => (cur?.targetId === draftId ? null : cur));
  }, []);

  const handleUndoDeleteRow = useCallback((rowKey: string) => {
    setDeletedRows((prev) => {
      if (!prev[rowKey]) return prev;
      const copy = { ...prev };
      delete copy[rowKey];
      return copy;
    });
  }, []);

  const handleOpenDrawer = useCallback((state: DrawerCellState) => {
    setDrawerCell(state);
  }, []);

  const handleApplyWhere = async () => {
    if (!(await confirmDiscardIfDirty())) return;
    const trimmed = whereInput.trim();
    setQueryState({
      ...effectiveQuery,
      page: 1,
      appliedWhere: trimmed,
    });
    if (trimmed === effectiveQuery.appliedWhere) {
      setReloadTick((t) => t + 1);
    }
  };

  const handleClearWhere = async () => {
    if (effectiveQuery.appliedWhere !== '' || effectiveQuery.page !== 1) {
      if (!(await confirmDiscardIfDirty())) return;
      setWhereInput('');
      setQueryState({
        ...effectiveQuery,
        page: 1,
        appliedWhere: '',
      });
      return;
    }
    setWhereInput('');
  };

  const effectiveQueryRef = useRef(effectiveQuery);
  effectiveQueryRef.current = effectiveQuery;

  const handleToggleSort = useCallback(
    (colName: string) => {
      void (async () => {
        if (!(await confirmDiscardIfDirty())) return;
        const cur = effectiveQueryRef.current;
        if (cur.orderBy !== colName) {
          setQueryState({ ...cur, page: 1, orderBy: colName, orderDir: 'ASC' });
        } else if (cur.orderDir === 'ASC') {
          setQueryState({ ...cur, page: 1, orderBy: colName, orderDir: 'DESC' });
        } else {
          setQueryState({ ...cur, page: 1, orderBy: '', orderDir: 'ASC' });
        }
      })();
    },
    [confirmDiscardIfDirty],
  );

  const handleManualReload = async () => {
    if (!(await confirmDiscardIfDirty())) return;
    setReloadTick((t) => t + 1);
  };

  const handlePageSizeChange = (v: string) => {
    const nextSize = (Number(v) as PageSizeOption) || 50;
    if (nextSize === effectiveQuery.pageSize) return;
    void (async () => {
      if (!(await confirmDiscardIfDirty())) return;
      setQueryState({ ...effectiveQueryRef.current, page: 1, pageSize: nextSize });
    })();
  };

  const handlePageStep = (delta: -1 | 1) => {
    void (async () => {
      if (!(await confirmDiscardIfDirty())) return;
      const cur = effectiveQueryRef.current;
      setQueryState({ ...cur, page: Math.max(1, cur.page + delta) });
    })();
  };

  const handleAddDraftRow = () => {
    if (!canMutate || columns.length === 0) return;
    const id = `draft-${++draftSeqRef.current}`;
    setDraftRows((prev) => [{ id, values: {} }, ...prev]);
    const firstEditableIdx = Math.max(
      0,
      columns.findIndex((c) => !c.extra.toLowerCase().includes('auto_increment')),
    );
    const col = columns[firstEditableIdx];
    if (col) {
      setEditingCell({
        mode: 'draft',
        targetId: id,
        originalValue: null,
        colIdx: firstEditableIdx,
        colName: col.name,
        text: '',
      });
    }
  };

  const buildMutationPayload = (
    overrideDrafts = draftRows,
    overrideUpdates = rowUpdates,
  ): DBMutateRowsInput | null => {
    for (const draft of overrideDrafts) {
      if (Object.keys(draft.values).length === 0) {
        onNotify(false, '存在未填写任何字段的新增草稿行，请双击填写字段或移除空行');
        return null;
      }
    }
    const inserts = overrideDrafts.map((d) => d.values);
    const updates = Object.entries(overrideUpdates)
      .filter(([key]) => !deletedRows[key])
      .map(([, item]) => item);
    const deletes = Object.values(deletedRows);
    if (inserts.length === 0 && updates.length === 0 && deletes.length === 0) {
      onNotify(false, '当前没有需要提交的有效变更');
      return null;
    }
    return {
      ...(inserts.length > 0 ? { inserts } : {}),
      ...(updates.length > 0 ? { updates } : {}),
      ...(deletes.length > 0 ? { deletes } : {}),
    };
  };

  const handleOpenSqlPreview = async () => {
    if (conn.readOnly) {
      onNotify(false, '当前连接处于只读保护模式，请先在顶部解除只读锁');
      return;
    }
    let nextDrafts = draftRows;
    let nextUpdates = rowUpdates;
    if (editingCell) {
      const col = columns[editingCell.colIdx];
      if (col) {
        if (editingCell.mode === 'existing' && editingCell.pk) {
          const nextVal = coerceCellDraftValue(
            editingCell.text,
            editingCell.originalValue,
            col.columnType,
          );
          const existing = nextUpdates[editingCell.targetId];
          const nextChanges = existing ? { ...existing.changes } : {};
          if (cellValuesEqual(nextVal, editingCell.originalValue, col.columnType)) {
            delete nextChanges[col.name];
          } else {
            nextChanges[col.name] = nextVal;
          }
          const copy = { ...nextUpdates };
          if (Object.keys(nextChanges).length === 0) {
            delete copy[editingCell.targetId];
          } else {
            copy[editingCell.targetId] = { pk: editingCell.pk, changes: nextChanges };
          }
          nextUpdates = copy;
          setRowUpdates(copy);
        } else if (editingCell.mode === 'draft' && editingCell.text !== '') {
          const nextVal = coerceCellDraftValue(
            editingCell.text,
            editingCell.originalValue,
            col.columnType,
          );
          nextDrafts = nextDrafts.map((d) =>
            d.id === editingCell.targetId
              ? { ...d, values: { ...d.values, [col.name]: nextVal } }
              : d,
          );
          setDraftRows(nextDrafts);
        }
      }
      editingCellRef.current = null;
      setEditingCell(null);
    }
    const payload = buildMutationPayload(nextDrafts, nextUpdates);
    if (!payload) return;
    const targetScope = scopeKey;
    setPreviewLoading(true);
    try {
      const preview = await api.mutateDBTableRows(serverId, conn.id, database, table, {
        ...payload,
        dryRun: true,
      });
      if (activeScopeRef.current !== targetScope) return;
      setPreviewModal({
        payload,
        previewSql: preview.previewSql,
        hasDeletes: Boolean(payload.deletes && payload.deletes.length > 0),
      });
    } catch (err) {
      if (activeScopeRef.current === targetScope) {
        onNotify(false, errorMessage(err, '生成 SQL 预览失败'));
      }
    } finally {
      if (activeScopeRef.current === targetScope) {
        setPreviewLoading(false);
      }
    }
  };

  const handleConfirmMutate = async () => {
    if (!previewModal || committing) return;
    const targetScope = scopeKey;
    setCommitting(true);
    try {
      const res = await api.mutateDBTableRows(serverId, conn.id, database, table, {
        ...previewModal.payload,
        dryRun: false,
      });
      if (activeScopeRef.current !== targetScope) return;
      setPreviewModal(null);
      discardAllChanges();
      onNotify(true, `已提交变更，影响 ${res.affectedRows} 行 (${res.durationMs} ms)`);
      onDataMutated?.();
      setReloadTick((t) => t + 1);
    } catch (err) {
      if (activeScopeRef.current === targetScope) {
        onNotify(false, errorMessage(err, '提交数据变更失败'));
      }
    } finally {
      if (activeScopeRef.current === targetScope) {
        setCommitting(false);
      }
    }
  };

  const allSelectableKeys = useMemo(() => preparedRows.map((r) => r.key), [preparedRows]);
  const allPageSelected =
    allSelectableKeys.length > 0 && allSelectableKeys.every((k) => selectedKeys.has(k));
  const somePageSelected =
    !allPageSelected && allSelectableKeys.some((k) => selectedKeys.has(k));

  const toggleSelectAll = useCallback(() => {
    const keys = preparedRowsRef.current.map((r) => r.key);
    setSelectedKeys((prev) => {
      const allSel = keys.length > 0 && keys.every((k) => prev.has(k));
      return allSel ? new Set() : new Set(keys);
    });
  }, []);

  const toggleRowSelect = useCallback((rowKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  }, []);

  const selectedPreparedRows = useMemo(
    () => preparedRows.filter((r) => selectedKeys.has(r.key)),
    [preparedRows, selectedKeys],
  );

  const handleCopySelectedJson = async () => {
    if (selectedPreparedRows.length === 0) return;
    const objs = selectedPreparedRows.map((item) => {
      const obj: Record<string, DBCellValue> = {};
      for (let i = 0; i < columns.length; i++) {
        const colName = columns[i].name;
        obj[colName] = getEffectiveExistingCell(item.key, colName, item.row[i] ?? null);
      }
      return obj;
    });
    await copyWithNotify(
      JSON.stringify(objs, null, 2),
      `已复制 ${objs.length} 行 JSON 数据`,
      onNotify,
    );
  };

  const handleCopySelectedInsert = async () => {
    if (selectedPreparedRows.length === 0) return;
    const lines = selectedPreparedRows.map((item) => {
      const vals = columns.map((c, idx) =>
        getEffectiveExistingCell(item.key, c.name, item.row[idx] ?? null),
      );
      return buildRowInsertSql(table, colNames, vals);
    });
    await copyWithNotify(
      lines.join('\n'),
      `已复制 ${lines.length} 条 INSERT 语句`,
      onNotify,
    );
  };

  const handleMarkSelectedDeleted = () => {
    if (!canEditExistingRows || selectedPreparedRows.length === 0) return;
    setDeletedRows((prev) => {
      const next = { ...prev };
      for (const item of selectedPreparedRows) {
        if (item.pk) {
          next[item.key] = item.pk;
        }
      }
      return next;
    });
    setSelectedKeys(new Set());
  };

  const handleExport = (format: DBExportFormat) => {
    setExportOpen(false);
    const url = api.dbExportUrl(serverId, conn.id, {
      database,
      table,
      format,
      where: effectiveQuery.appliedWhere || undefined,
    });
    const link = document.createElement('a');
    link.href = url;
    link.download = `${table}.${format}`;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    onNotify(true, `已开始导出 ${table}.${format}`);
  };

  const handleDrawerApplyEdit = (nextVal: DBCellValue) => {
    if (!drawerCell || !drawerCell.canEdit) return;
    if (drawerCell.mode === 'existing' && drawerCell.pk) {
      applyExistingCellValue(
        drawerCell.targetId,
        drawerCell.pk,
        drawerCell.columnName,
        drawerCell.columnType,
        drawerCell.originalValue,
        nextVal,
      );
    } else if (drawerCell.mode === 'draft') {
      applyDraftCellValue(drawerCell.targetId, drawerCell.columnName, nextVal);
    }
    setDrawerCell(null);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {/* 顶部查询条件与操作工具栏（40px 高度，统一 28px 控件对齐 SQL 与日志栏） */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <div className="relative flex min-w-0 max-w-[520px] flex-1 items-center">
            <span className="font-mono-code pointer-events-none absolute left-2.5 inline-flex items-center gap-1 text-xs font-semibold text-accent-fg">
              <Filter className="h-3 w-3" />
              WHERE
            </span>
            <input
              type="text"
              value={whereInput}
              onChange={(e) => setWhereInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleApplyWhere();
                }
              }}
              placeholder="status = 1 AND created_at > '2026-01-01'（回车筛选）"
              aria-label="WHERE 过滤条件"
              className="dv-input font-mono-code h-7 w-full pl-[66px] pr-7 text-xs"
            />
            {(whereInput || effectiveQuery.appliedWhere) && (
              <button
                type="button"
                onClick={() => void handleClearWhere()}
                title="清空 WHERE 条件"
                aria-label="清空 WHERE 条件"
                className="absolute right-1.5 inline-flex h-5 w-5 items-center justify-center rounded text-fg-3 transition hover:bg-sunken hover:text-fg-2"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => void handleApplyWhere()}
            disabled={loading}
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            筛选
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleAddDraftRow}
            disabled={!canMutate || columns.length === 0}
            title={
              conn.readOnly
                ? '只读保护中：解除顶部只读安全锁后可新增行'
                : tableType === 'VIEW'
                  ? '视图不支持直接新增行'
                  : '在表顶部插入新草稿行'
            }
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            <Plus className="h-3.5 w-3.5 text-accent-fg" />
            新增行
          </button>

          <div ref={exportRef} className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={exportOpen}
              onClick={() => setExportOpen((v) => !v)}
              className="dv-btn-secondary h-7 px-2.5 text-xs"
            >
              <Download className="h-3.5 w-3.5 text-accent-fg" />
              导出
              <ChevronDown
                className={`h-3 w-3 text-fg-3 transition-transform ${
                  exportOpen ? 'rotate-180 text-accent-fg' : ''
                }`}
              />
            </button>
            {exportOpen && (
              <div
                role="menu"
                aria-label="导出表数据格式"
                className="dv-rise-in absolute right-0 z-50 mt-1 w-48 rounded-lg border border-line bg-surface p-1 shadow-lg"
              >
                {effectiveQuery.appliedWhere && (
                  <div className="border-b border-line px-2.5 py-1 text-caption font-medium text-accent-fg">
                    按当前 WHERE 条件流式导出
                  </div>
                )}
                {(
                  [
                    ['csv', '导出 CSV (.csv)'],
                    ['json', '导出 JSON (.json)'],
                    ['sql', '导出 SQL INSERT (.sql)'],
                  ] as const
                ).map(([fmt, label]) => (
                  <button
                    key={fmt}
                    type="button"
                    role="menuitem"
                    onClick={() => handleExport(fmt)}
                    className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-fg-2 transition hover:bg-accent-soft hover:text-accent-fg"
                  >
                    <span>{label}</span>
                    <span className="font-mono-code text-caption uppercase text-fg-3">
                      {fmt}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => void handleManualReload()}
            disabled={loading}
            title="重新查询当前页数据"
            aria-label="刷新表数据"
            className="dv-btn-secondary h-7 w-7 px-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-accent-fg' : ''}`} />
          </button>
        </div>
      </div>

      {/* 多行勾选批量操作条 */}
      {selectedKeys.size > 0 && (
        <div className="dv-row-selected flex flex-wrap items-center justify-between gap-2 border-b border-accent-border px-3 py-1.5 text-xs">
          <div className="flex items-center gap-2">
            <span className="tabular-nums font-semibold text-accent-fg">
              已选 {selectedKeys.size} 行
            </span>
            <button
              type="button"
              onClick={() => setSelectedKeys(new Set())}
              className="text-xs font-medium text-fg-3 hover:text-fg hover:underline"
            >
              取消选择
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleCopySelectedJson()}
              className="dv-btn-secondary h-7 px-2.5 text-xs"
            >
              <Copy className="h-3 w-3 text-accent-fg" />
              复制 JSON
            </button>
            <button
              type="button"
              onClick={() => void handleCopySelectedInsert()}
              className="dv-btn-secondary h-7 px-2.5 text-xs"
            >
              <Code2 className="h-3 w-3 text-accent-fg" />
              复制 INSERT
            </button>
            {canEditExistingRows && (
              <button
                type="button"
                onClick={handleMarkSelectedDeleted}
                className="dv-btn-danger h-7 px-2.5 text-xs"
              >
                <Trash2 className="h-3 w-3" />
                删除选中行
              </button>
            )}
          </div>
        </div>
      )}

      {/* 待提交变更栏（先 dryRun 预览 SQL 再执行） */}
      {totalDirtyCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-warning-border bg-warning-soft px-3 py-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-2 text-warning-fg">
            <span className="inline-flex h-2 w-2 rounded-full bg-warning" />
            <span className="font-semibold">待提交变更：</span>
            {insertCount > 0 && (
              <span className="rounded-sm border border-success-border bg-success-soft px-1.5 py-0.5 text-xs font-semibold text-success-fg">
                新增 {insertCount} 行
              </span>
            )}
            {updateCount > 0 && (
              <span className="rounded-sm border border-accent-border bg-accent-soft px-1.5 py-0.5 text-xs font-semibold text-accent-fg">
                修改 {updateCount} 行
              </span>
            )}
            {deleteCount > 0 && (
              <span className="rounded-sm border border-danger-border bg-danger-soft px-1.5 py-0.5 text-xs font-semibold text-danger-fg">
                删除 {deleteCount} 行
              </span>
            )}
            {conn.readOnly && (
              <span className="text-xs font-medium text-danger-fg">
                （当前处于只读保护模式，解除顶部只读锁后可提交）
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={discardAllChanges}
              disabled={previewLoading || committing}
              className="dv-btn-secondary h-7 px-2.5 text-xs"
            >
              <RotateCcw className="h-3 w-3" />
              放弃修改
            </button>
            <button
              type="button"
              onClick={() => void handleOpenSqlPreview()}
              disabled={conn.readOnly || previewLoading || committing}
              className="dv-btn-primary h-7 px-3 text-xs"
            >
              {previewLoading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              预览并提交修改
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="border-b border-line px-3 py-2">
          <InlineAlert message={error} />
        </div>
      )}

      {!conn.readOnly && result && !hasPrimaryKey && tableType === 'BASE TABLE' && (
        <div className="flex items-center gap-2 border-b border-line bg-surface-2 px-3 py-1 text-xs text-fg-3">
          <KeyRound className="h-3 w-3 shrink-0 text-warning-fg" />
          <span>
            当前表未定义主键，为防止误改多行，已禁用已有行双击编辑与行删除（仍可新增行或使用 SQL 查询）。
          </span>
        </div>
      )}

      {/* 高密度数据网格主体（React.memo 隔离，输入 WHERE 零重渲染） */}
      <div className="min-h-0 flex-1 overflow-auto">
        {loading && !result ? (
          <div className="flex h-full items-center justify-center gap-2.5 text-xs text-fg-3">
            <LatticeLoader />
            <span>正在加载 {table} 数据…</span>
          </div>
        ) : !result || columns.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-fg-3">
            {error ? '查询未返回结果，请检查 WHERE 条件或重试' : '暂无列元数据'}
          </div>
        ) : (
          <TableDataGrid
            scopeKey={scopeKey}
            columns={columns}
            pkSet={pkSet}
            orderBy={effectiveQuery.orderBy}
            orderDir={effectiveQuery.orderDir}
            allPageSelected={allPageSelected}
            somePageSelected={somePageSelected}
            preparedRows={preparedRows}
            draftRows={draftRows}
            rowUpdates={rowUpdates}
            deletedRows={deletedRows}
            selectedKeys={selectedKeys}
            editingCell={editingCell}
            editInputRef={editInputRef}
            canMutate={canMutate}
            canEditExistingRows={canEditExistingRows}
            appliedWhere={effectiveQuery.appliedWhere}
            onToggleSelectAll={toggleSelectAll}
            onToggleSort={handleToggleSort}
            onToggleRowSelect={toggleRowSelect}
            onUndoDeleteRow={handleUndoDeleteRow}
            onRemoveDraftRow={handleRemoveDraftRow}
            onStartEditDraft={handleStartEditDraft}
            onStartEditExisting={handleStartEditExisting}
            onChangeEditText={handleChangeEditText}
            onCommitEdit={handleCommitEdit}
            onCancelEdit={handleCancelEdit}
            onTabMoveEdit={handleTabMoveEdit}
            onOpenDrawer={handleOpenDrawer}
          />
        )}
      </div>

      {/* 底部状态与分页控制栏（40px 高度，与侧边栏 SSH 终端底栏严格齐平） */}
      <div className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-3 text-xs text-fg-2">
        <div className="flex min-w-0 items-center gap-2.5">
          {result ? (
            <>
              <span className="font-mono-code whitespace-nowrap text-xs text-fg-2">
                约 <strong className="text-fg">{result.totalEstimate.toLocaleString()}</strong> 行
              </span>
              <span className="text-fg-3">·</span>
              <span className="font-mono-code whitespace-nowrap text-xs text-fg-3">
                本页 {result.rows.length} 行
              </span>
              <span className="text-fg-3">·</span>
              <span className="font-mono-code whitespace-nowrap text-xs text-fg-3">
                {result.durationMs} ms
              </span>
              {result.appliedSql && (
                <button
                  type="button"
                  title={`点击复制当前查询 SQL：${result.appliedSql}`}
                  onClick={() =>
                    void copyWithNotify(result.appliedSql, '已复制当前页查询 SQL', onNotify)
                  }
                  className="hidden min-w-0 items-center gap-1 truncate rounded-sm border border-line bg-surface px-1.5 py-0.5 font-mono-code text-caption text-fg-3 transition hover:border-accent hover:text-accent-fg lg:inline-flex"
                >
                  <Code2 className="h-3 w-3 shrink-0" />
                  <span className="max-w-[320px] truncate">{result.appliedSql}</span>
                </button>
              )}
            </>
          ) : (
            <span className="text-xs text-fg-3">—</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Select
            size="xs"
            align="right"
            mono
            ariaLabel="每页显示行数"
            value={String(effectiveQuery.pageSize)}
            onChange={handlePageSizeChange}
            options={[
              { value: '50', label: '50 / 页' },
              { value: '100', label: '100 / 页' },
              { value: '200', label: '200 / 页' },
            ]}
          />
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={loading || effectiveQuery.page <= 1}
              onClick={() => handlePageStep(-1)}
              title="上一页"
              aria-label="上一页"
              className="dv-btn-secondary h-7 w-7 px-0"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="font-mono-code min-w-[56px] text-center text-xs font-semibold text-fg-2">
              第 {effectiveQuery.page} 页
            </span>
            <button
              type="button"
              disabled={loading || !result?.hasMore}
              onClick={() => handlePageStep(1)}
              title="下一页"
              aria-label="下一页"
              className="dv-btn-secondary h-7 w-7 px-0"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* 单元格长文本 / JSON 详情抽屉 */}
      <DBCellDrawer
        open={drawerCell !== null}
        columnName={drawerCell?.columnName ?? ''}
        columnType={drawerCell?.columnType ?? ''}
        nullable={drawerCell?.nullable ?? true}
        value={drawerCell?.value ?? null}
        readOnly={drawerCell ? !drawerCell.canEdit : true}
        onClose={() => setDrawerCell(null)}
        onApplyEdit={drawerCell?.canEdit ? handleDrawerApplyEdit : undefined}
        onConfirm={onConfirm}
        onNotify={onNotify}
      />

      {/* SQL 变更预览确认弹窗（dryRun: true 预览 -> dryRun: false 事务提交） */}
      <Modal
        open={previewModal !== null}
        title={`预览待执行的 SQL 变更 (${previewModal?.previewSql.length ?? 0} 条)`}
        subtitle={`目标表 ${database}.${table} · 所有语句将在单次事务中原子提交`}
        icon={<Code2 className="h-4 w-4" />}
        maxWidthClass="max-w-2xl"
        closeLabel="关闭 SQL 预览弹窗"
        closeDisabled={committing}
        onClose={() => {
          if (!committing) setPreviewModal(null);
        }}
      >
        {previewModal && (
          <>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
              {previewModal.hasDeletes && (
                <div className="flex items-center gap-2 rounded-md border border-danger-border bg-danger-soft px-3 py-2 text-xs text-danger-fg">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-danger-fg" />
                  <span>
                    本次提交包含 <strong>DELETE</strong> 行删除语句，将在单次事务中执行，请核对主键条件。
                  </span>
                </div>
              )}

              <div className="flex items-center justify-between text-xs text-fg-3">
                <span>
                  目标表：
                  <code className="font-mono-code ml-1 font-semibold text-fg">
                    {database}.{table}
                  </code>
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void copyWithNotify(
                      previewModal.previewSql.join('\n'),
                      '已复制预览 SQL 语句',
                      onNotify,
                    )
                  }
                  className="dv-btn-tint-xs"
                >
                  <Copy className="h-3 w-3" />
                  复制 SQL
                </button>
              </div>

              <div className="dv-term-panel max-h-[360px] overflow-auto rounded-md border p-3 text-xs">
                <pre className="font-mono-code whitespace-pre-wrap break-all leading-relaxed">
                  {previewModal.previewSql.map((stmt, i) => `${i + 1}. ${stmt}`).join('\n')}
                </pre>
              </div>
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
              <button
                type="button"
                disabled={committing}
                onClick={() => setPreviewModal(null)}
                className="dv-btn-secondary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={committing}
                onClick={() => void handleConfirmMutate()}
                className={previewModal.hasDeletes ? 'dv-btn-danger-solid' : 'dv-btn-primary'}
              >
                {committing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                确认在事务中执行
              </button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
