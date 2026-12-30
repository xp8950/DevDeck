import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Maximize2 } from 'lucide-react';
import { useVirtualRows } from '../../hooks/useVirtualRows';
import { formatCellPreview } from '../../sqlHelpers';
import type { DBCellValue } from '../../types';
import Badge from '../Badge';

/** 只读单元格详情抽屉的检视目标 */
export interface InspectingCell {
  columnName: string;
  columnType: string;
  value: DBCellValue;
}

export const EMPTY_STR_LIST: readonly string[] = [];
export const EMPTY_ROWS_LIST: readonly (readonly DBCellValue[])[] = [];

interface SqlResultGridProps {
  columns: readonly string[];
  columnTypes: readonly string[];
  rows: readonly (readonly DBCellValue[])[];
  onInspectCell: (cell: InspectingCell) => void;
}

interface SqlResultGridBodyProps extends SqlResultGridProps {
  startIndex: number;
  endIndex: number;
  topPad: number;
  bottomPad: number;
}

/** 估算单行文本的视觉字符数（ASCII/Latin-1 计 1，CJK 与全角字符计 1.75） */
function estimateVisualChars(s: string): number {
  let total = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    total += cp <= 0x00ff ? 1 : 1.75;
  }
  return total;
}

function estimateInitialColumnWidths(
  columns: readonly string[],
  columnTypes: readonly string[],
  rows: readonly (readonly DBCellValue[])[],
): number[] {
  const sampleLimit = Math.min(rows.length, 64);
  return columns.map((colName, cIdx) => {
    const colType = columnTypes[cIdx] ?? '';
    let maxChars = Math.max(
      estimateVisualChars(colName),
      Math.ceil(estimateVisualChars(colType) * 0.85),
    );
    for (let r = 0; r < sampleLimit; r++) {
      const row = rows[r];
      const val = cIdx < row.length ? row[cIdx] : null;
      if (val === null) {
        maxChars = Math.max(maxChars, 6);
        continue;
      }
      const preview = formatCellPreview(val, 48);
      maxChars = Math.max(
        maxChars,
        Math.min(44, estimateVisualChars(preview.text) + (preview.isJson ? 6 : 0)),
      );
    }
    return Math.max(116, Math.min(320, Math.round(maxChars * 7.8 + 54)));
  });
}

/**
 * SQL 查询结果表格主体：结合上下占位行实现行级虚拟滚动，避免列宽拖拽时重绘可视行。
 */
const SqlResultGridBody = memo(function SqlResultGridBody({
  columns,
  columnTypes,
  rows,
  onInspectCell,
  startIndex,
  endIndex,
  topPad,
  bottomPad,
}: SqlResultGridBodyProps) {
  if (rows.length === 0) {
    return (
      <tbody className="divide-y divide-line">
        <tr>
          <td colSpan={columns.length + 2} className="py-12 text-center text-xs text-fg-3">
            查询结果为空（0 行）
          </td>
        </tr>
      </tbody>
    );
  }

  return (
    <tbody className="divide-y divide-line">
      {topPad > 0 && (
        <tr aria-hidden="true" style={{ border: 0 }}>
          <td
            colSpan={columns.length + 2}
            style={{ height: `${topPad}px`, padding: 0, border: 0 }}
          />
        </tr>
      )}
      {rows.slice(startIndex, endIndex).map((row, offset) => {
        const rIdx = startIndex + offset;
        return (
          <tr key={rIdx} className="h-[33px] hover:bg-surface-2">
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
                  onDoubleClick={openDetail}
                  className="border-r border-line px-3 py-1.5"
                >
                  <div className="group/cell font-mono-code flex h-5 items-center justify-between gap-1.5 text-xs">
                    {preview.isNull ? (
                      <Badge tone="neutral" size="xs" mono className="text-fg-3 select-text">
                        NULL
                      </Badge>
                    ) : (
                      <span className="flex min-w-0 items-center gap-1.5 truncate select-text">
                        {preview.isJson && (
                          <Badge tone="accent" size="xs" mono>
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
            <td aria-hidden="true" className="p-0" />
          </tr>
        );
      })}
      {bottomPad > 0 && (
        <tr aria-hidden="true" style={{ border: 0 }}>
          <td
            colSpan={columns.length + 2}
            style={{ height: `${bottomPad}px`, padding: 0, border: 0 }}
          />
        </tr>
      )}
    </tbody>
  );
});

/**
 * SQL 查询结果虚拟滚动表格：预设确定性列宽配合 table-fixed 彻底消除滚动抖动，并支持手动拖拽列宽。
 */
const SqlResultGrid = memo(function SqlResultGrid({
  columns,
  columnTypes,
  rows,
  onInspectCell,
}: SqlResultGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [colWidths, setColWidths] = useState<Record<number, number>>({});
  const [prevColumns, setPrevColumns] = useState(columns);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  // 列集合切换时在渲染期同步重置手动列宽，消除新结果首帧闪烁旧列宽
  if (prevColumns !== columns) {
    setPrevColumns(columns);
    if (Object.keys(colWidths).length > 0) {
      setColWidths({});
    }
  }

  const defaultWidths = useMemo(
    () => estimateInitialColumnWidths(columns, columnTypes, rows),
    [columns, columnTypes, rows],
  );

  const { startIndex, endIndex, topPad, bottomPad } = useVirtualRows(scrollRef, {
    count: rows.length,
    rowHeight: 33,
    overscan: 14,
    threshold: 80,
    resetKey: rows,
  });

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

      const startWidth = colWidths[colIdx] ?? defaultWidths[colIdx] ?? 150;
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
    [colWidths, defaultWidths],
  );

  const tableStyle = useMemo<CSSProperties>(() => {
    let minTotal = 44;
    const vars: Record<string, string> = {};
    for (let i = 0; i < columns.length; i++) {
      const w = colWidths[i] ?? defaultWidths[i] ?? 150;
      vars[`--sql-col-${i}`] = `${w}px`;
      minTotal += w;
    }
    vars.minWidth = `${minTotal}px`;
    return vars as CSSProperties;
  }, [columns.length, colWidths, defaultWidths]);

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto bg-surface">
      <table style={tableStyle} className="w-full table-fixed border-collapse text-left text-xs">
        <colgroup>
          <col style={{ width: '44px' }} />
          {columns.map((_, cIdx) => (
            <col key={cIdx} style={{ width: `var(--sql-col-${cIdx})` }} />
          ))}
          <col />
        </colgroup>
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
                  className="relative whitespace-nowrap border-r border-line px-3 py-2"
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
            <th aria-hidden="true" className="p-0" />
          </tr>
        </thead>
        <SqlResultGridBody
          columns={columns}
          columnTypes={columnTypes}
          rows={rows}
          onInspectCell={onInspectCell}
          startIndex={startIndex}
          endIndex={endIndex}
          topPad={topPad}
          bottomPad={bottomPad}
        />
      </table>
    </div>
  );
});

export default SqlResultGrid;
