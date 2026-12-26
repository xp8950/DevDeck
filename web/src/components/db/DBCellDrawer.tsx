import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Braces, Check, Copy, Eraser, FileText, Loader2, PencilLine } from 'lucide-react';
import { coerceCellDraftValue, formatCellEditDraft, tryPrettyJson } from '../../sqlHelpers';
import type { ConfirmFn, DBCellValue, NotifyFn } from '../../types';
import { copyWithNotify, formatBytes } from '../../utils';
import InlineAlert from '../InlineAlert';
import Modal from '../Modal';

export interface DBCellDrawerProps {
  open: boolean;
  columnName: string;
  columnType: string;
  nullable?: boolean;
  immediateMode?: boolean;
  value: DBCellValue;
  readOnly: boolean;
  onClose: () => void;
  onApplyEdit?: (nextValue: DBCellValue) => void | Promise<void>;
  onConfirm?: ConfirmFn;
  onNotify: NotifyFn;
}

const utf8Encoder = new TextEncoder();
const JSON_COL_RE = /^json\b/i;

export default function DBCellDrawer({
  open,
  columnName,
  columnType,
  nullable = true,
  immediateMode = false,
  value,
  readOnly,
  onClose,
  onApplyEdit,
  onConfirm,
  onNotify,
}: DBCellDrawerProps) {
  const canEdit = !readOnly && typeof onApplyEdit === 'function';
  const allowNull = nullable !== false;
  const isInitialNull = value === null || value === undefined;
  const initialText = useMemo(
    () => (isInitialNull ? '' : formatCellEditDraft(value, columnType)),
    [isInitialNull, value, columnType],
  );

  const [isNullDraft, setIsNullDraft] = useState(isInitialNull);
  const [textDraft, setTextDraft] = useState(initialText);
  const [validationError, setValidationError] = useState('');
  const [saving, setSaving] = useState(false);
  const confirmingCloseRef = useRef(false);
  const openEpochRef = useRef(0);

  useEffect(() => {
    openEpochRef.current++;
    setSaving(false);
    if (!open) return;
    const nextNull = value === null || value === undefined;
    setIsNullDraft(nextNull);
    setTextDraft(nextNull ? '' : formatCellEditDraft(value, columnType));
    setValidationError('');
    confirmingCloseRef.current = false;
  }, [open, columnName, columnType, value]);

  const isDirty =
    canEdit &&
    (isNullDraft !== isInitialNull || (!isNullDraft && textDraft !== initialText));

  const prettyJson = useMemo(
    () => (isNullDraft ? null : tryPrettyJson(textDraft)),
    [isNullDraft, textDraft],
  );

  const byteSize = useMemo(
    () => (isNullDraft ? 0 : utf8Encoder.encode(textDraft).length),
    [isNullDraft, textDraft],
  );

  const handleRequestClose = useCallback(async () => {
    if (saving || confirmingCloseRef.current) return;
    if (isDirty && onConfirm) {
      confirmingCloseRef.current = true;
      let ok = false;
      try {
        ok = await onConfirm(
          '放弃单元格修改',
          `字段「${columnName || '未命名列'}」存在${immediateMode ? '未保存' : '未应用'}的编辑内容，确定关闭并放弃吗？`,
          { confirmLabel: '放弃并关闭', danger: true },
        );
      } finally {
        confirmingCloseRef.current = false;
      }
      if (!ok) return;
    }
    onClose();
  }, [saving, isDirty, onConfirm, columnName, immediateMode, onClose]);

  const handleFormatJson = () => {
    if (saving || isNullDraft) return;
    const formatted = tryPrettyJson(textDraft);
    if (formatted === null) {
      onNotify(false, '当前内容不是合法的 JSON 对象或数组');
      return;
    }
    setTextDraft(formatted);
    setValidationError('');
  };

  const handleCopy = () => {
    const payload = isNullDraft ? 'NULL' : textDraft;
    void copyWithNotify(
      payload,
      isNullDraft ? '已复制 NULL' : `已复制字段 ${columnName} 内容`,
      onNotify,
    );
  };

  const handleApply = async () => {
    if (!canEdit || !onApplyEdit || saving) return;
    if (isNullDraft) {
      if (!allowNull) {
        setValidationError('当前列定义为 NOT NULL，不允许设为 SQL NULL');
        return;
      }
      const epoch = openEpochRef.current;
      setSaving(true);
      try {
        await onApplyEdit(null);
        if (openEpochRef.current === epoch) {
          onClose();
        }
      } catch {
        // 保留弹窗与已编辑内容，避免写入失败时丢失用户输入
      } finally {
        if (openEpochRef.current === epoch) {
          setSaving(false);
        }
      }
      return;
    }
    if (JSON_COL_RE.test(columnType.trim())) {
      const trimmed = textDraft.trim();
      if (!trimmed) {
        setValidationError(
          allowNull
            ? 'JSON 列不能为空字符串，请输入合法 JSON 或点击「设为 NULL」'
            : 'JSON 列（NOT NULL）不能为空字符串，请输入合法 JSON',
        );
        return;
      }
      try {
        JSON.parse(trimmed);
      } catch {
        setValidationError('当前列类型为 JSON，输入内容存在语法错误，请修正后再应用');
        return;
      }
    }
    const nextVal = coerceCellDraftValue(textDraft, value, columnType);
    const epoch = openEpochRef.current;
    setSaving(true);
    try {
      await onApplyEdit(nextVal);
      if (openEpochRef.current === epoch) {
        onClose();
      }
    } catch {
      // 保留弹窗与已编辑内容，避免写入失败时丢失用户输入
    } finally {
      if (openEpochRef.current === epoch) {
        setSaving(false);
      }
    }
  };

  return (
    <Modal
      open={open}
      title={`单元格详情 · ${columnName || '未命名列'}`}
      subtitle={
        canEdit
          ? immediateMode
            ? '保存后将立即写入当前 Redis 键'
            : '可编辑长文本或 JSON 内容，应用后将写入当前行待提交草稿（Ctrl+Enter 应用）'
          : '完整查看单元格原始文本或一键美化 JSON 结构'
      }
      icon={<FileText className="h-4 w-4" />}
      maxWidthClass="max-w-3xl"
      closeLabel="关闭单元格详情弹窗"
      closeDisabled={saving}
      onClose={() => void handleRequestClose()}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
        {/* 顶部属性与快捷工具栏 */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2 px-5 py-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-fg-2">
            <span className="font-mono-code font-semibold text-fg">{columnName}</span>
            {columnType && (
              <span className="font-mono-code rounded-sm border border-accent-border bg-accent-soft px-1.5 py-0.5 font-semibold text-accent-fg">
                {columnType}
              </span>
            )}
            {!allowNull && !immediateMode && (
              <span
                title="该字段约束为 NOT NULL，不可设为 SQL 空值"
                className="font-mono-code rounded-sm border border-warning-border bg-warning-soft px-1.5 py-0.5 text-caption font-semibold text-warning-fg"
              >
                NOT NULL
              </span>
            )}
            {prettyJson !== null && (
              <span className="font-mono-code rounded-sm border border-success-border bg-success-soft px-1.5 py-0.5 font-semibold text-success-fg">
                JSON
              </span>
            )}
            {isDirty && (
              <span className="rounded-sm bg-warning-soft px-1.5 py-0.5 text-caption font-semibold text-warning-fg">
                {immediateMode ? '未保存' : '未应用'}
              </span>
            )}
            <span className="text-fg-3">·</span>
            {isNullDraft ? (
              <span className="font-mono-code italic text-fg-3">SQL NULL</span>
            ) : (
              <span className="tabular-nums">
                {formatBytes(byteSize)} · {textDraft.length} 字符
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={saving || isNullDraft || prettyJson === null}
              onClick={handleFormatJson}
              title={
                prettyJson === null
                  ? '当前内容不是 JSON 对象或数组'
                  : '美化为 2 空格缩进 JSON'
              }
              className="dv-btn-secondary dv-btn-sm h-7 px-2.5 text-xs"
            >
              <Braces className="h-3.5 w-3.5" />
              JSON 格式化
            </button>

            <button
              type="button"
              onClick={handleCopy}
              className="dv-btn-secondary dv-btn-sm h-7 px-2.5 text-xs"
            >
              <Copy className="h-3.5 w-3.5" />
              复制内容
            </button>

            {canEdit && !immediateMode && (
              <button
                type="button"
                disabled={saving || isNullDraft || !allowNull}
                title={!allowNull ? '该列定义为 NOT NULL，不可设为 NULL' : '将此单元格设为 SQL NULL'}
                onClick={() => {
                  if (!allowNull) return;
                  setIsNullDraft(true);
                  setValidationError('');
                }}
                className="dv-btn-secondary dv-btn-sm h-7 px-2.5 text-xs"
              >
                <Eraser className="h-3.5 w-3.5 text-warning-fg" />
                设为 NULL
              </button>
            )}
          </div>
        </div>

        {validationError && (
          <div className="shrink-0 border-b border-danger-border bg-surface px-5 py-2.5">
            <InlineAlert tone="error" mono={false} message={validationError} />
          </div>
        )}

        {/* 主体内容区 */}
        {isNullDraft ? (
          <div className="dv-grid-bg flex min-h-[260px] flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="dv-card max-w-sm px-6 py-5">
              <span className="font-mono-code inline-block rounded-sm border border-line bg-sunken px-2.5 py-1 text-xs font-semibold italic text-fg-3">
                NULL
              </span>
              <p className="mt-2.5 text-xs text-fg-3">
                当前单元格值为 SQL 空值（NULL），区别于空字符串 <code className="font-mono-code">''</code>。
              </p>
              {canEdit && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setIsNullDraft(false);
                    setValidationError('');
                  }}
                  className="dv-btn-tint mt-3.5 h-8"
                >
                  <PencilLine className="h-3.5 w-3.5" />
                  改为文本内容
                </button>
              )}
            </div>
          </div>
        ) : (
          <textarea
            aria-label={`单元格 ${columnName} 内容`}
            value={textDraft}
            readOnly={!canEdit || saving}
            spellCheck={false}
            onChange={(e) => {
              setTextDraft(e.target.value);
              if (validationError) setValidationError('');
            }}
            onKeyDown={(e) => {
              if (
                !e.nativeEvent.isComposing &&
                canEdit &&
                !saving &&
                (e.ctrlKey || e.metaKey) &&
                e.key === 'Enter'
              ) {
                e.preventDefault();
                void handleApply();
              }
            }}
            placeholder={canEdit ? '输入单元格文本内容…' : '（空字符串）'}
            className="dv-term-panel font-mono-code min-h-[280px] h-[46vh] w-full flex-1 resize-none border-0 px-5 py-3.5 text-xs leading-[1.6] caret-accent placeholder:text-term-muted outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/35"
          />
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between border-t border-line bg-surface-2 px-5 py-3">
        <span className="text-xs text-fg-3">
          {canEdit
            ? immediateMode
              ? '修改将直接写入当前 Redis 键，请确认内容无误后再保存'
              : !allowNull
                ? '提示：该字段为 NOT NULL；应用后需在表数据页点击「预览并提交修改」写入数据库'
                : '提示：应用后需在表数据页点击「预览并提交修改」才会真正写入数据库'
            : '只读查看模式'}
        </span>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleRequestClose()}
            className="dv-btn-secondary"
          >
            {canEdit ? '取消' : '关闭'}
          </button>
          {canEdit && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleApply()}
              className="dv-btn-primary"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {immediateMode ? (saving ? '保存中...' : '保存修改') : '应用到行草稿'}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
