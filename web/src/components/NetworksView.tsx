import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Eraser, Loader2, Network, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, NetworkSummary, NotifyFn } from '../types';
import { errorMessage } from '../utils';
import Badge from './Badge';
import DisconnectedState from './DisconnectedState';
import EmptyState from './EmptyState';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import SearchInput from './SearchInput';
import Select from './Select';
import { TableSkeleton } from './Skeleton';
import ToggleSwitch from './ToggleSwitch';
import { Counter } from './fx/AnimatedText';
import TopProgressBar from './fx/TopProgressBar';

interface Props {
  serverId: string;
  isLocal: boolean;
  connecting?: boolean;
  retrying?: boolean;
  connected: boolean;
  connError: string;
  refreshTick: number;
  onAddServer: () => void;
  onRetry: () => void;
  onResetHostKey?: () => void;
  onNotify: NotifyFn;
  onConfirm: ConfirmFn;
}

const BUILTIN_NETS = new Set(['bridge', 'host', 'none']);

export default function NetworksView({
  serverId,
  isLocal,
  connecting = false,
  retrying = false,
  connected,
  connError,
  refreshTick,
  onAddServer,
  onRetry,
  onResetHostKey,
  onNotify,
  onConfirm,
}: Props) {
  const [query, setQuery] = useState('');
  const [pruning, setPruning] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [driver, setDriver] = useState('bridge');
  const [subnet, setSubnet] = useState('');
  const [gateway, setGateway] = useState('');
  const [internal, setInternal] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState('');
  const activeServerRef = useRef(serverId);
  const serverSeqRef = useRef(0);

  useEffect(() => {
    activeServerRef.current = serverId;
    serverSeqRef.current++;
    setPruning(false);
    setDeletingId(null);
    setCreating(false);
    setCreateErr('');
    setName('');
    setDriver('bridge');
    setSubnet('');
    setGateway('');
    setInternal(false);
  }, [serverId]);

  const { data: networks, loading, reload } = useServerData<NetworkSummary[]>(
    serverId,
    api.listNetworks,
    { initial: [], enabled: connected, refreshKey: refreshTick, keepPreviousData: true, onError: (msg) => onNotify(false, msg) },
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return networks;
    return networks.filter(
      (n) =>
        n.name.toLowerCase().includes(q) ||
        n.driver.toLowerCase().includes(q) ||
        (n.subnet ?? '').toLowerCase().includes(q) ||
        (n.gateway ?? '').toLowerCase().includes(q) ||
        n.shortId.toLowerCase().includes(q),
    );
  }, [networks, query]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (creating) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setCreateErr('请填写网络名称');
      return;
    }
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    setCreateErr('');
    setCreating(true);
    try {
      await api.createNetwork(targetServer, {
        name: trimmed,
        driver,
        subnet: subnet.trim() || undefined,
        gateway: gateway.trim() || undefined,
        internal,
      });
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已创建网络 ${trimmed}`);
      setName('');
      setSubnet('');
      setGateway('');
      setInternal(false);
      setCreateOpen(false);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setCreateErr(errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setCreating(false);
    }
  };

  const handleDelete = async (n: NetworkSummary) => {
    if (deletingId) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('删除网络', `确定删除网络「${n.name}」吗？`, {
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    setDeletingId(n.id);
    try {
      await api.removeNetwork(targetServer, n.id);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已删除网络 ${n.name}`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) {
        setDeletingId(null);
      }
    }
  };

  const handlePrune = async () => {
    if (pruning) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('清理未用网络', '将删除所有未连接容器的自定义网络，确定继续？', {
      confirmLabel: '清理',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    setPruning(true);
    try {
      const res = await api.pruneNetworks(targetServer);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已清理 ${res.count} 个未使用网络`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    } finally {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) setPruning(false);
    }
  };

  const customCount = networks.filter((n) => !BUILTIN_NETS.has(n.name)).length;
  const builtinCount = networks.length - customCount;

  return (
    <main className="flex h-full flex-col bg-bg">
      <div className="dv-module-header shrink-0 px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold leading-tight tracking-tight text-fg">网络管理</h2>
            <div className="mt-1 flex items-center gap-3 text-caption leading-none tabular-nums text-fg-3">
              <span>总计 <strong className="font-semibold text-fg"><Counter value={networks.length} /></strong></span>
              <span aria-hidden="true">·</span>
              <span>自定义 <strong className="font-semibold text-fg-2"><Counter value={customCount} /></strong></span>
              <span aria-hidden="true">·</span>
              <span>内置 <strong className="font-semibold text-fg-2"><Counter value={builtinCount} /></strong></span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              value={query}
              onChange={setQuery}
              placeholder="过滤网络名、驱动或子网…"
              inputClassName="w-52 bg-surface-2 focus:bg-surface"
            />
            <button type="button" onClick={() => void handlePrune()} disabled={!connected || pruning} className="dv-btn-secondary h-8 px-3 text-xs">
              {pruning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5 text-fg-3" />}
              <span>清理未用</span>
            </button>
            <button
              type="button"
              disabled={!connected}
              onClick={() => {
                setCreateErr('');
                setCreateOpen(true);
              }}
              className="dv-btn-primary h-8 px-3 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建网络</span>
            </button>
          </div>
        </div>
      </div>

      {!connected ? (
        <div className="min-h-0 flex-1">
          <DisconnectedState
            isLocal={isLocal}
            connecting={connecting}
            retrying={retrying}
            connError={connError}
            onAddServer={onAddServer}
            onRetry={onRetry}
            onResetHostKey={onResetHostKey}
          />
        </div>
      ) : (
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden p-5">
        <TopProgressBar visible={loading && networks.length > 0} ariaLabel="正在刷新网络列表" />
        <div className="dv-panel flex max-h-full min-h-0 flex-col">
          {loading && networks.length === 0 ? (
            <TableSkeleton rows={6} cols={6} />
          ) : (
          <div className="min-h-0 flex-initial overflow-auto">
          <table className="w-full table-fixed text-left">
            <thead className="dv-thead-sticky sticky top-0 z-10 bg-surface-2/95 text-xs text-fg-3 backdrop-blur-sm">
              <tr className="h-9">
                <th className="px-3 font-medium xl:px-4">名称</th>
                <th className="hidden w-[104px] whitespace-nowrap px-2.5 font-medium xl:table-cell">ID</th>
                <th className="w-[62px] whitespace-nowrap px-2 font-medium xl:w-[82px] xl:px-3">驱动</th>
                <th className="w-[138px] whitespace-nowrap px-2 font-medium xl:w-[156px] xl:px-3">子网</th>
                <th className="w-[112px] whitespace-nowrap px-2 font-medium xl:w-[126px] xl:px-3">网关</th>
                <th className="w-[54px] whitespace-nowrap px-1.5 text-center font-medium xl:w-[68px] xl:px-3">容器</th>
                <th className="w-[74px] whitespace-nowrap px-2.5 text-right font-medium xl:w-[82px] xl:px-4">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line text-sm">
              {filtered.map((n) => {
                const builtin = BUILTIN_NETS.has(n.name);
                const disabled = builtin || n.containerCount > 0 || deletingId !== null;
                const deleteReason = builtin
                  ? 'Docker 内置网络不可删除'
                  : n.containerCount > 0
                    ? `仍有 ${n.containerCount} 个容器连接该网络，请先断开容器`
                    : '删除网络';
                return (
                  <tr key={n.id} className="group h-11 transition-colors hover:bg-surface-2/70">
                    <td className="px-3 py-2 xl:px-4">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-fg" title={n.name}>
                          {n.name}
                        </span>
                        {builtin && <Badge tone="neutral">内置</Badge>}
                        {n.internal && <Badge tone="info">隔离</Badge>}
                      </div>
                    </td>
                    <td className="font-mono-code hidden whitespace-nowrap px-2.5 py-2 text-xs text-fg-3 xl:table-cell">
                      {n.shortId}
                    </td>
                    <td className="truncate whitespace-nowrap px-2 py-2 text-xs text-fg-2 xl:px-3">
                      {n.scope === 'local' ? n.driver : `${n.driver} / ${n.scope}`}
                    </td>
                    <td className="font-mono-code truncate whitespace-nowrap px-2 py-2 text-xs text-fg-2 xl:px-3" title={n.subnet || undefined}>
                      {n.subnet || '-'}
                    </td>
                    <td className="font-mono-code truncate whitespace-nowrap px-2 py-2 text-xs text-fg-2 xl:px-3" title={n.gateway || undefined}>
                      {n.gateway || '-'}
                    </td>
                    <td className="whitespace-nowrap px-1.5 py-2 text-center xl:px-3">
                      <Badge tone={n.containerCount > 0 ? 'success' : 'neutral'} mono>
                        {n.containerCount}
                      </Badge>
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-right xl:px-4">
                      <button
                        type="button"
                        disabled={disabled}
                        title={deleteReason}
                        onClick={() => void handleDelete(n)}
                        className="dv-btn-row-danger opacity-80 transition-opacity hover:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 disabled:border-transparent disabled:bg-transparent disabled:text-fg-3 disabled:opacity-40"
                      >
                        {deletingId === n.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                        <span>删除</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={7} className="p-4">
                    <EmptyState
                      variant="embedded"
                      icon={<Network className="h-5 w-5" />}
                      title={networks.length === 0 ? '暂无网络' : '无匹配网络'}
                      description="点击右上角「新建网络」创建隔离的自定义桥接网络。"
                    />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
          )}
          <div className="flex shrink-0 items-center justify-between border-t border-line bg-surface-2/60 px-4 py-2 text-xs text-fg-3">
            <span>共 {filtered.length} 个网络</span>
            <span className="font-mono-code tabular-nums">自定义 {customCount} 个</span>
          </div>
        </div>
      </div>
      )}

      <Modal
        open={createOpen}
        title="新建网络"
        icon={<Network className="h-4 w-4" />}
        maxWidthClass="max-w-md"
        closeLabel="关闭新建网络弹窗"
        closeDisabled={creating}
        onClose={() => {
          if (!creating) setCreateOpen(false);
        }}
      >
        <form onSubmit={handleCreate} className="flex min-h-0 flex-1 flex-col text-xs">
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
          <div>
            <label htmlFor="net-name" className="mb-1 block text-xs font-semibold text-fg-2">网络名称 *</label>
            <input
              id="net-name"
              type="text"
              required
              placeholder="app-net"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>
          <div>
            <label htmlFor="net-driver" className="mb-1 block text-xs font-semibold text-fg-2">驱动</label>
            <Select
              id="net-driver"
              size="md"
              mono
              fullWidth
              value={driver}
              onChange={setDriver}
              options={[
                { value: 'bridge', label: 'bridge' },
                { value: 'overlay', label: 'overlay' },
                { value: 'macvlan', label: 'macvlan' },
              ]}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="net-subnet" className="mb-1 block text-xs font-semibold text-fg-2">子网（可选）</label>
              <input
                id="net-subnet"
                type="text"
                placeholder="172.25.0.0/16"
                value={subnet}
                onChange={(e) => setSubnet(e.target.value)}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
            <div>
              <label htmlFor="net-gateway" className="mb-1 block text-xs font-semibold text-fg-2">网关（可选）</label>
              <input
                id="net-gateway"
                type="text"
                placeholder="172.25.0.1"
                value={gateway}
                onChange={(e) => setGateway(e.target.value)}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
          </div>
          <label className="flex cursor-pointer items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2 text-fg-2">
            <span className="text-xs font-medium">仅内部通信（隔离外网）</span>
            <ToggleSwitch
              checked={internal}
              onChange={setInternal}
              ariaLabel="仅内部通信（隔离外网）"
            />
          </label>

          {createErr && <InlineAlert message={createErr} />}
          </div>

          <div className="flex shrink-0 justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
            <button type="button" disabled={creating} onClick={() => setCreateOpen(false)} className="dv-btn-secondary">
              取消
            </button>
            <button type="submit" disabled={creating} className="dv-btn-primary">
              {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              创建
            </button>
          </div>
        </form>
      </Modal>
    </main>
  );
}
