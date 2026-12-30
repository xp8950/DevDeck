import { useMemo } from 'react';
import { Plus } from 'lucide-react';
import { useSlidingTabIndicator } from '../../hooks/useSlidingTabIndicator';
import type { WorkflowItem } from '../../types';
import { formatDateTime } from '../../utils';
import { formatAutoIntervalShort } from '../../workflowDef';
import Badge from '../Badge';
import SearchInput from '../SearchInput';
import { AnimatedList, AnimatedListItem } from '../fx/AnimatedList';
import LatticeLoader from '../fx/LatticeLoader';
import { useFxLevel } from '../fx/useFxLevel';
import { statusStyle, type ListFilter, type ResolvedHostInfo } from './workflowViewHelpers';

interface Props {
  workflows: WorkflowItem[];
  selectedId: string | null;
  activeServerId: string;
  loadingList: boolean;
  listQuery: string;
  listFilter: ListFilter;
  onlyCurrentHost: boolean;
  resolveHost: (serverId: string) => ResolvedHostInfo;
  onSelectWorkflow: (id: string) => void;
  onListQueryChange: (query: string) => void;
  onListFilterChange: (filter: ListFilter) => void;
  onToggleOnlyCurrentHost: () => void;
  onCreateWorkflow: () => void;
}

export default function WorkflowSidebar({
  workflows,
  selectedId,
  activeServerId,
  loadingList,
  listQuery,
  listFilter,
  onlyCurrentHost,
  resolveHost,
  onSelectWorkflow,
  onListQueryChange,
  onListFilterChange,
  onToggleOnlyCurrentHost,
  onCreateWorkflow,
}: Props) {
  const { enabled: fxEnabled } = useFxLevel();

  const scopedWorkflows = useMemo(
    () => (onlyCurrentHost ? workflows.filter((w) => w.serverId === activeServerId) : workflows),
    [workflows, onlyCurrentHost, activeServerId],
  );

  const listCounts = useMemo(() => {
    let unbound = 0;
    let write = 0;
    for (const w of scopedWorkflows) {
      if (!w.serverId) unbound++;
      if (w.hasWriteSteps) write++;
    }
    return { all: scopedWorkflows.length, unbound, write };
  }, [scopedWorkflows]);

  const showListSearch = workflows.length > 2 || listQuery.trim().length > 0;
  const filterTabs = useMemo(() => {
    const items: Array<readonly [ListFilter, string, number]> = [['all', '全部', listCounts.all]];
    if (listCounts.unbound > 0 || listFilter === 'unbound') {
      items.push(['unbound', '未绑定', listCounts.unbound]);
    }
    if (listCounts.write > 0 || listFilter === 'write') {
      items.push(['write', '写操作', listCounts.write]);
    }
    return items;
  }, [listCounts.all, listCounts.unbound, listCounts.write, listFilter]);
  const showListFilters = filterTabs.length > 1;

  const visibleWorkflows = useMemo(() => {
    const q = listQuery.trim().toLowerCase();
    return scopedWorkflows.filter((w) => {
      if (listFilter === 'unbound' && w.serverId) return false;
      if (listFilter === 'write' && !w.hasWriteSteps) return false;
      if (!q) return true;
      return (
        w.name.toLowerCase().includes(q) ||
        w.containerName.toLowerCase().includes(q) ||
        w.repoPath.toLowerCase().includes(q)
      );
    });
  }, [scopedWorkflows, listFilter, listQuery]);

  const selectedWfIdx = useMemo(
    () => visibleWorkflows.findIndex((w) => w.id === selectedId),
    [visibleWorkflows, selectedId],
  );

  const {
    containerRef: listTabsRef,
    setTabRef: setListTabRef,
    indicator: listTabIndicator,
    animate: animateListTabs,
  } = useSlidingTabIndicator<ListFilter>(listFilter, [
    showListFilters,
    listCounts.all,
    listCounts.unbound,
    listCounts.write,
  ]);

  return (
    /* 左侧工作流边栏（宽屏 292px，窄屏自适应缩宽防挤压） */
    <aside className="flex w-[244px] shrink-0 flex-col border-r border-line bg-surface-2 xl:w-[292px]">
      <div className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-line bg-surface px-3">
        {showListSearch ? (
          <SearchInput
            compact
            value={listQuery}
            onChange={onListQueryChange}
            placeholder="搜索工作流或容器…"
            ariaLabel="搜索工作流或容器"
            className="min-w-0 flex-1"
            inputClassName="bg-surface-2 focus:bg-surface"
          />
        ) : (
          <span className="min-w-0 truncate px-1 text-xs font-semibold text-fg-2">
            工作流 <span className="font-mono-code font-semibold text-fg-3">({scopedWorkflows.length})</span>
          </span>
        )}
        <button
          type="button"
          aria-pressed={onlyCurrentHost}
          onClick={onToggleOnlyCurrentHost}
          title={
            onlyCurrentHost
              ? `当前仅显示「${resolveHost(activeServerId).label}」的工作流，点击显示全部主机`
              : `仅显示当前主机「${resolveHost(activeServerId).label}」绑定的工作流`
          }
          className={`inline-flex h-7 shrink-0 items-center rounded-sm border px-2 text-xs font-medium transition ${
            onlyCurrentHost
              ? 'border-accent-border bg-accent-soft text-accent-fg dv-soft-accent-hover'
              : 'border-line bg-surface-2 text-fg-2 hover:border-accent-border hover:bg-surface hover:text-accent-fg'
          }`}
        >
          仅当前主机
        </button>
        <button
          type="button"
          onClick={onCreateWorkflow}
          title="新建工作流"
          aria-label="新建工作流"
          className="dv-btn-primary h-7 w-7 shrink-0 px-0"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      {showListFilters && (
        <div
          ref={listTabsRef}
          role="tablist"
          aria-label="工作流筛选"
          className="relative flex items-center gap-4 border-b border-line bg-surface px-3 pt-1.5 text-xs font-semibold"
        >
          {filterTabs.map(([key, label, n]) => {
            const active = listFilter === key;
            return (
              <button
                key={key}
                ref={setListTabRef(key)}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onListFilterChange(key)}
                className={`relative inline-flex items-center pb-2 transition ${
                  active ? 'text-accent-fg' : 'text-fg-3 hover:text-fg'
                }`}
              >
                <span>{label}</span>
                <span
                  className={`tabular-nums ml-1 inline-flex h-[18px] items-center rounded-sm px-1.5 text-caption leading-none ${
                    active ? 'bg-accent-soft text-accent-fg' : 'bg-sunken text-fg-3'
                  }`}
                >
                  {n}
                </span>
              </button>
            );
          })}
          {listTabIndicator.ready && (
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-accent ${
                animateListTabs ? 'transition-[transform,width] duration-200 ease-[var(--ease-out)]' : ''
              }`}
              style={{
                width: `${listTabIndicator.width}px`,
                transform: `translate3d(${listTabIndicator.left}px, 0, 0)`,
              }}
            />
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {loadingList && workflows.length === 0 ? (
          <div className="flex h-36 items-center justify-center gap-2 text-xs text-fg-3">
            <LatticeLoader />
            <span>加载中…</span>
          </div>
        ) : visibleWorkflows.length === 0 ? (
          <div className="p-6 text-center text-xs text-fg-3">
            {workflows.length === 0
              ? '暂无工作流'
              : onlyCurrentHost && scopedWorkflows.length === 0
                ? '当前主机暂无绑定工作流'
                : '无匹配工作流'}
          </div>
        ) : (
          <AnimatedList
            activeIndex={selectedWfIdx}
            indicatorClassName="rounded-md bg-surface shadow-xs ring-1 ring-inset ring-accent-border"
            className="space-y-1"
          >
            {visibleWorkflows.map((wf, wfIdx) => {
              const selected = wf.id === selectedId;
              const st = statusStyle(wf.lastRunStatus);
              const host = resolveHost(wf.serverId);
              const hasRun = Boolean(wf.lastRunAt);
              const errCnt = wf.lastRunErrCount ?? 0;
              const warnCnt = wf.lastRunWarnCount ?? 0;
              const clusterCnt = wf.lastRunClusterCount ?? 0;
              const autoShort = formatAutoIntervalShort(wf.autoIntervalMin ?? wf.definition.autoIntervalMin);
              return (
                <AnimatedListItem key={wf.id} index={wfIdx}>
                  <button
                    type="button"
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => onSelectWorkflow(wf.id)}
                    className={`relative block w-full rounded-md px-3 py-2.5 text-left transition ${
                      selected
                        ? fxEnabled
                          ? 'bg-transparent'
                          : 'bg-surface shadow-xs ring-1 ring-inset ring-accent-border'
                        : 'hover:bg-surface/75'
                    }`}
                  >
                    {selected && <span className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-r bg-accent" />}
                    <div className="flex items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${st.dot}`} />
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-fg">
                        {wf.name}
                      </span>
                      {autoShort && !wf.hasWriteSteps && (
                        <span title={`已开启后台自动巡检（每 ${autoShort}）`} className="shrink-0">
                          <Badge tone="accent" mono>
                            自动 {autoShort}
                          </Badge>
                        </span>
                      )}
                      {wf.hasWriteSteps && <Badge tone="danger">写</Badge>}
                    </div>
                    <div className="mt-1 truncate pl-4 text-xs text-fg-3">
                      <span className={host.tone === 'missing' ? 'text-danger-fg' : host.tone === 'unbound' ? 'text-warning-fg' : ''}>
                        {host.label}
                      </span>
                      {wf.containerName && (
                        <>
                          <span className="mx-1 text-fg-3">·</span>
                          <span className="font-mono-code">{wf.containerName}</span>
                        </>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-4 text-xs">
                      {!hasRun ? (
                        <span className="text-fg-3">尚未运行</span>
                      ) : (
                        <>
                          {errCnt > 0 && (
                            <Badge tone="danger" mono>
                              ERR {errCnt}
                            </Badge>
                          )}
                          {warnCnt > 0 && (
                            <Badge tone="warning" mono>
                              WARN {warnCnt}
                            </Badge>
                          )}
                          {errCnt === 0 && warnCnt === 0 && (
                            <Badge tone="neutral" mono>
                              {clusterCnt > 0 ? `簇 ${clusterCnt}` : '无聚类'}
                            </Badge>
                          )}
                          <span className="font-mono-code text-fg-3">
                            {formatDateTime(wf.lastRunAt!).slice(5, 16)}
                          </span>
                        </>
                      )}
                    </div>
                  </button>
                </AnimatedListItem>
              );
            })}
          </AnimatedList>
        )}
      </div>
    </aside>
  );
}
