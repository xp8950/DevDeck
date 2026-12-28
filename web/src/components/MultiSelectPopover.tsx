import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useClickOutside } from '../hooks/useClickOutside';
import { useEscapeKey } from '../hooks/useEscapeKey';
import Badge from './Badge';
import SearchInput from './SearchInput';
import { useFxLevel } from './fx/useFxLevel';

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
  compact?: boolean;
  searchPlaceholder?: string;
  quickActions?: QuickAction[];
  onToggle: (id: string) => void;
}

/** 可复用的可搜索多选下拉框，适用于多容器日志订阅与列表筛选。 */
export default function MultiSelectPopover({
  label,
  options,
  selectedIds,
  maxSelected,
  compact = false,
  searchPlaceholder = '搜索选项…',
  quickActions,
  onToggle,
}: Props) {
  const { enabled } = useFxLevel();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [glide, setGlide] = useState<{
    top: number;
    height: number;
    visible: boolean;
    animate: boolean;
  }>({
    top: 0,
    height: 0,
    visible: false,
    animate: false,
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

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

  useEffect(() => {
    setHoverIdx(null);
  }, [open, query]);

  useLayoutEffect(() => {
    if (!open || !enabled || hoverIdx === null) {
      setGlide((prev) => (prev.visible ? { ...prev, visible: false, animate: false } : prev));
      return;
    }
    const el = optionRefs.current[hoverIdx];
    if (!el) {
      setGlide((prev) => (prev.visible ? { ...prev, visible: false, animate: false } : prev));
      return;
    }
    const top = el.offsetTop;
    const height = el.offsetHeight;
    setGlide((prev) =>
      prev.visible && prev.top === top && prev.height === height
        ? prev
        : { top, height, visible: true, animate: prev.visible },
    );
  }, [open, enabled, hoverIdx, filtered]);

  optionRefs.current.length = filtered.length;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`dv-btn-secondary gap-1.5 font-medium ${
          compact ? 'h-7 px-2.5 text-xs' : 'px-3'
        } ${
          open ? 'border-accent ring-[3px] ring-accent-ring' : ''
        }`}
      >
        <span>{label}</span>
        <Badge tone="accent" mono>
          {selectedIds.length}
          {maxSelected !== undefined ? `/${maxSelected}` : ''}
        </Badge>
        <ChevronDown
          className={`h-3.5 w-3.5 text-fg-3 transition-transform duration-150 ${
            open ? 'rotate-180 text-fg' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={label}
          className="dv-rise-in absolute left-0 top-[calc(100%+6px)] z-50 w-[304px] overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
        >
          <div className="border-b border-line p-2">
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
                    className="rounded-sm border border-line bg-surface-2 px-2 py-0.5 text-caption font-medium text-fg-2 transition hover:border-line-strong hover:bg-surface hover:text-fg"
                  >
                    {qa.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div role="listbox" aria-multiselectable="true" className="max-h-[280px] overflow-y-auto p-1">
            {filtered.length === 0 ? (
              <div className="py-6 text-center text-xs text-fg-3">无匹配项</div>
            ) : (
              <div className="relative" onMouseLeave={() => setHoverIdx(null)}>
                {/* Glide Select：丝滑滑移的选项悬停指示背景 */}
                {enabled && (
                  <span
                    aria-hidden="true"
                    style={{
                      height: `${glide.height}px`,
                      transform: `translate3d(0, ${glide.top}px, 0)`,
                      opacity: glide.visible ? 1 : 0,
                    }}
                    className={`pointer-events-none absolute inset-x-0 top-0 rounded-sm bg-surface-2 ring-1 ring-inset ring-line/60 motion-reduce:transition-none ${
                      glide.animate
                        ? 'transition-[transform,height,opacity] duration-150 ease-[var(--ease-out)]'
                        : 'transition-opacity duration-150 ease-[var(--ease-out)]'
                    }`}
                  />
                )}
                {filtered.map((opt, idx) => {
                  const checked = selectedSet.has(opt.id);
                  const disabled = !checked && atLimit;
                  return (
                    <button
                      key={opt.id}
                      ref={(el) => {
                        optionRefs.current[idx] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={checked}
                      disabled={disabled}
                      onMouseEnter={() => {
                        if (!disabled) setHoverIdx(idx);
                      }}
                      onFocus={() => {
                        if (!disabled) setHoverIdx(idx);
                      }}
                      onClick={() => onToggle(opt.id)}
                      className={`relative z-10 flex w-full items-center gap-2.5 rounded-sm px-2.5 py-1.5 text-left text-xs transition-colors ${
                        checked
                          ? 'bg-accent-soft text-fg'
                          : disabled
                            ? 'cursor-not-allowed text-fg-3 opacity-50'
                            : enabled
                              ? 'text-fg-2 hover:text-fg'
                              : 'text-fg-2 hover:bg-surface-2 hover:text-fg'
                      }`}
                    >
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border transition ${
                          checked
                            ? 'border-accent-solid bg-accent-solid text-white'
                            : 'border-line-strong bg-surface'
                        }`}
                      >
                        {checked && <Check className="h-3 w-3" />}
                      </span>
                      <span title={opt.label} className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-fg">{opt.label}</span>
                        {opt.hint && (
                          <span title={opt.hint} className="font-mono-code block truncate text-caption text-fg-3">
                            {opt.hint}
                          </span>
                        )}
                      </span>
                      {opt.badge && (
                        <span
                          className={`shrink-0 rounded-sm px-1.5 py-0.5 text-caption font-medium leading-none ${
                            opt.badgeClass ?? 'bg-sunken text-fg-2'
                          }`}
                        >
                          {opt.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          {atLimit && (
            <div className="border-t border-line bg-surface-2 px-3 py-1.5 text-caption text-fg-3">
              已达同时订阅上限（{maxSelected} 个）
            </div>
          )}
        </div>
      )}
    </div>
  );
}
