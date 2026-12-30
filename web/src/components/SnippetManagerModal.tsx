import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bookmark, CornerDownLeft, Loader2, Plus, Terminal, Trash2 } from 'lucide-react';
import { api } from '../api';
import type {
  ConfirmFn,
  NotifyFn,
  TerminalSnippet,
  TerminalSnippetScope,
} from '../types';
import { errorMessage } from '../utils';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import SegmentedControl from './SegmentedControl';
import ToggleSwitch from './ToggleSwitch';

export const SNIPPETS_CHANGED_EVENT = 'devdeck:snippets-changed';

interface Props {
  open: boolean;
  defaultScope: TerminalSnippetScope;
  onClose: () => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

const SCOPE_LABELS: Record<TerminalSnippetScope, string> = {
  host: '宿主机',
  container: '容器',
  all: '通用',
};

export default function SnippetManagerModal({
  open,
  defaultScope,
  onClose,
  onNotify,
  onConfirm,
}: Props) {
  const [items, setItems] = useState<TerminalSnippet[]>([]);
  const [loading, setLoading] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [scope, setScope] = useState<TerminalSnippetScope>(defaultScope);
  const [autoRun, setAutoRun] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const busy = saving || deleting;

  const resetForm = useCallback(
    (item?: TerminalSnippet) => {
      setEditingId(item?.id ?? null);
      setName(item?.name ?? '');
      setCommand(item?.command ?? '');
      setScope(item?.scope ?? defaultScope);
      setAutoRun(item?.autoRun ?? true);
      setError('');
    },
    [defaultScope],
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.listTerminalSnippets();
      setItems(list);
    } catch (e) {
      setError(errorMessage(e, '加载快捷命令失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setItems([]);
      setError('');
      setLoading(false);
      return;
    }
    resetForm();
    void loadAll();
  }, [open, resetForm, loadAll]);

  const notifyGlobalChange = () => {
    window.dispatchEvent(new Event(SNIPPETS_CHANGED_EVENT));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trimmedName = name.trim();
    const cleanedCmd = command.replace(/^[ \t]+/, '');
    if (!trimmedName || !cleanedCmd.trim()) {
      setError('名称与命令内容均不能为空');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = {
        name: trimmedName,
        command: cleanedCmd,
        scope,
        autoRun,
      };
      if (editingId) {
        await api.updateTerminalSnippet(editingId, payload);
        onNotify(true, `已更新快捷命令「${trimmedName}」`);
      } else {
        await api.createTerminalSnippet(payload);
        onNotify(true, `已添加快捷命令「${trimmedName}」`);
      }
      resetForm();
      await loadAll();
      notifyGlobalChange();
    } catch (err) {
      setError(errorMessage(err, '保存快捷命令失败'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item: TerminalSnippet) => {
    if (busy) return;
    const ok = await onConfirm('删除快捷命令', `确定删除自定义快捷命令「${item.name}」吗？`, {
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;
    setDeleting(true);
    try {
      await api.deleteTerminalSnippet(item.id);
      if (editingId === item.id) resetForm();
      await loadAll();
      notifyGlobalChange();
      onNotify(true, `已删除「${item.name}」`);
    } catch (err) {
      onNotify(false, errorMessage(err, '删除快捷命令失败'));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Modal
      open={open}
      title="自定义快捷命令"
      subtitle="保存到本地数据库，宿主机终端与容器终端共用管理"
      icon={<Bookmark className="h-4 w-4" />}
      maxWidthClass="max-w-3xl"
      closeLabel="关闭快捷命令管理弹窗"
      closeDisabled={busy}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:grid md:grid-cols-[240px_1fr]">
        {/* 左侧已有列表 */}
        <div className="flex max-md:max-h-[34vh] min-h-0 flex-col border-b border-line bg-surface-2 md:border-b-0 md:border-r">
          <div className="flex items-center justify-between border-b border-line px-3.5 py-2.5">
            <span className="text-xs font-semibold text-fg-2">
              已保存（{items.length}）
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => resetForm()}
              className="dv-btn-tint-xs"
            >
              <Plus className="h-3 w-3" />
              新建
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2.5">
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-10 text-xs text-fg-3">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                加载中…
              </div>
            ) : items.length === 0 ? (
              <div className="rounded-md border border-dashed border-line bg-surface px-3.5 py-7 text-center text-xs text-fg-3">
                暂无自定义快捷命令，可在右侧添加高频排障片段。
              </div>
            ) : (
              items.map((item) => {
                const active = editingId === item.id;
                return (
                  <div
                    key={item.id}
                    className={`group relative rounded-md border bg-surface p-2.5 transition ${
                      active ? 'border-accent ring-1 ring-accent/20' : 'border-line hover:border-accent-border'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-1.5">
                      <button
                        type="button"
                        onClick={() => resetForm(item)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex items-center gap-1.5">
                          <Terminal className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
                          <span className="truncate text-xs font-semibold text-fg">
                            {item.name}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          <span className="shrink-0 rounded bg-sunken px-1.5 py-0.5 text-caption font-medium text-fg-2">
                            {SCOPE_LABELS[item.scope]}
                          </span>
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 text-caption font-medium ${
                              item.autoRun
                                ? 'bg-accent-soft text-accent-fg'
                                : 'bg-warning-soft text-warning-fg'
                            }`}
                          >
                            {item.autoRun ? '立即执行' : '仅填充'}
                          </span>
                        </div>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDelete(item)}
                        title="删除"
                        aria-label={`删除 ${item.name}`}
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg disabled:opacity-40"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                    <div
                      title={item.command}
                      className="font-mono-code mt-1.5 truncate rounded bg-bg px-2 py-1 text-xs text-fg-2"
                    >
                      {item.command}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* 右侧新增/编辑表单 */}
        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-col bg-surface">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
            <div className="border-b border-line pb-2 text-xs font-semibold text-fg-2">
              {editingId ? '编辑快捷命令' : '新增快捷命令'}
            </div>
            <div>
              <label htmlFor="snp-name" className="mb-1 block text-xs font-semibold text-fg-2">
                显示名称 *
              </label>
              <input
                id="snp-name"
                type="text"
                maxLength={40}
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：Nginx 重载"
                className="dv-input h-8 w-full px-2.5 text-xs"
              />
            </div>
            <div>
              <label htmlFor="snp-cmd" className="mb-1 block text-xs font-semibold text-fg-2">
                命令内容 *
              </label>
              <textarea
                id="snp-cmd"
                rows={3}
                maxLength={1024}
                required
                spellCheck={false}
                value={command}
                onChange={(e) => setCommand(e.target.value.replace(/[\r\n]/g, ' '))}
                placeholder="例如：nginx -t && nginx -s reload"
                className="dv-input font-mono-code h-auto w-full resize-none px-2.5 py-2 text-xs"
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-semibold text-fg-2">适用终端</span>
              <SegmentedControl
                ariaLabel="快捷命令作用域"
                value={scope}
                onChange={setScope}
                options={[
                  { value: 'host', label: '宿主机' },
                  { value: 'container', label: '容器' },
                  { value: 'all', label: '通用' },
                ]}
              />
            </div>
            <label className="flex items-center justify-between gap-2 rounded-md border border-line bg-surface-2 px-3 py-2">
              <div className="min-w-0">
                <div className="inline-flex items-center gap-1 text-xs font-semibold text-fg">
                  <CornerDownLeft className="h-3 w-3 text-accent-fg" />
                  点击立即执行
                </div>
                <p className="mt-0.5 text-xs text-fg-3">
                  关闭后仅填充到命令行，方便补充参数再回车
                </p>
              </div>
              <ToggleSwitch
                checked={autoRun}
                onChange={setAutoRun}
                ariaLabel="点击立即执行"
              />
            </label>
            {error && <InlineAlert message={error} />}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-line bg-surface-2 px-5 py-3">
            <div>
              {editingId && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => resetForm()}
                  className="dv-btn-secondary"
                >
                  取消编辑
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="dv-btn-secondary"
              >
                关闭
              </button>
              <button
                type="submit"
                disabled={busy || !name.trim() || !command.trim()}
                className="dv-btn-primary"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {editingId ? '保存修改' : '添加片段'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </Modal>
  );
}
