import { useCallback, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import SearchInput from './SearchInput';

export interface MultiSelectOption {
  id: string;
  label: string;
  hint?: string;
  badge?: string;
  badgeClass?: string;
}

interface QuickAction {
  label: string;
  onClick: () => void;
}

interface Props {
  label: string;
  options: MultiSelectOption[];
  selectedIds: string[];
  maxSelected?: number;
  searchPlaceholder?: string;
  quickActions?: QuickAction[];
  onToggle: (id: string) => void;
}

/** 可复用的可搜索多选下拉框，适用于日志、编排或后续 Git 筛选。 */
export default function MultiSelectPopover({
  label,
  options,
  selectedIds,
  maxSelected,
  searchPlaceholder = '搜索选项…',
  quickActions,
  onToggle,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpen(false), []);
  useEscapeKey(open, close);
  useClickOutside(rootRef, open, close);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) => o.label.toLowerCase().includes(q) || (o.hint ?? '').toLowerCase().includes(q),
    );
  }, [options, query]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const atLimit = maxSelected !== undefined && selectedIds.length >= maxSelected;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`dv-btn-secondary gap-1.5 px-3 font-semibold ${
          open ? 'border-[#2563EB] bg-[#EFF6FF] text-[#2563EB]' : 'text-slate-700'
        }`}
      >
        <span>{label}</span>
        <span className="font-mono-code rounded-[4px] bg-[#E8F0FC] px-1.5 py-0.5 text-[11px] font-semibold leading-none text-[#2563EB]">
          {selectedIds.length}
          {maxSelected !== undefined ? `/${maxSelected}` : ''}
        </span>
        <ChevronDown className={`h-3.5 w-3.5 text-slate-400 transition-transform ${open ? 'rotate-180 text-[#2563EB]' : ''}`} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={label}
          className="dv-rise-in absolute left-0 top-[calc(100%+6px)] z-50 w-[300px] overflow-hidden rounded-[8px] border border-[#D4E2F4] bg-white shadow-xl shadow-blue-500/12"
        >
          <div className="border-b border-[#E7EEF7] p-2">
            <SearchInput
              compact
              value={query}
              onChange={setQuery}
              placeholder={searchPlaceholder}
            />
            {quickActions && quickActions.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {quickActions.map((qa) => (
                  <button
                    key={qa.label}
                    type="button"
                    onClick={qa.onClick}
                    className="rounded-[4px] border border-[#DCE5F2] bg-[#F7FAFE] px-2 py-0.5 text-[11px] font-medium text-slate-600 transition hover:border-[#2563EB] hover:bg-[#EFF6FF] hover:text-[#2563EB]"
                  >
                    {qa.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div role="listbox" aria-multiselectable="true" className="max-h-[280px] overflow-y-auto p-1.5">
            {filtered.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500">无匹配项</div>
            ) : (
              filtered.map((opt) => {
                const checked = selectedSet.has(opt.id);
                const disabled = !checked && atLimit;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="option"
                    aria-selected={checked}
                    disabled={disabled}
                    onClick={() => onToggle(opt.id)}
                    className={`flex w-full items-center gap-2.5 rounded-[6px] px-2.5 py-1.5 text-left text-xs transition ${
                      checked
                        ? 'bg-blue-50/80 text-slate-900'
                        : disabled
                          ? 'cursor-not-allowed text-slate-300'
                          : 'text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border ${
                        checked
                          ? 'border-[#2563EB] bg-[#2563EB] text-white'
                          : 'border-[#CBD8E8] bg-white'
                      }`}
                    >
                      {checked && <Check className="h-3 w-3" />}
                    </span>
                    <span title={opt.label} className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{opt.label}</span>
                      {opt.hint && (
                        <span title={opt.hint} className="font-mono-code block truncate text-[11px] text-slate-500">
                          {opt.hint}
                        </span>
                      )}
                    </span>
                    {opt.badge && (
                      <span className={`shrink-0 rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium leading-none ${opt.badgeClass ?? 'bg-slate-100 text-slate-500'}`}>
                        {opt.badge}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
          {atLimit && (
            <div className="border-t border-[#E7EEF7] bg-[#F7FAFE] px-3 py-1.5 text-[11px] text-slate-500">
              已达同时订阅上限（{maxSelected} 个）
            </div>
          )}
        </div>
      )}
    </div>
  );
}
