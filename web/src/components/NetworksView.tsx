import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Eraser, Loader2, Network, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useServerData } from '../hooks/useServerData';
import type { ConfirmFn, NetworkSummary, NotifyFn } from '../types';
import { errorMessage } from '../utils';
import DisconnectedState from './DisconnectedState';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import RefreshIconButton from './RefreshIconButton';
import Select from './Select';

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
  const [pruning, setPruning] = useState(false);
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
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('删除网络', `确定删除网络「${n.name}」吗？`, {
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok || activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
    try {
      await api.removeNetwork(targetServer, n.id);
      if (activeServerRef.current !== targetServer || serverSeqRef.current !== reqSeq) return;
      onNotify(true, `已删除网络 ${n.name}`);
      await reload(targetServer);
    } catch (err) {
      if (activeServerRef.current === targetServer && serverSeqRef.current === reqSeq) onNotify(false, errorMessage(err));
    }
  };

  const handlePrune = async () => {
    if (pruning) return;
    const targetServer = serverId;
    const reqSeq = serverSeqRef.current;
    const ok = await onConfirm('清理未用网络', '将删除所有未连接容器的自定义网络，确定继续？', {
      confirmLabel: '清理',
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

  return (
    <div className="flex h-full flex-col bg-[#F7FAFE]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE5F2] bg-white px-5 py-3">
        <h2 className="text-[15px] font-bold text-slate-900">网络管理</h2>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void handlePrune()} disabled={!connected || pruning} className="dv-btn-secondary">
            {pruning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eraser className="h-3.5 w-3.5 text-blue-600" />}
            清理未用
          </button>
          <RefreshIconButton loading={loading} disabled={!connected || loading} label="刷新网络列表" onClick={() => void reload(serverId)} />
          <button
            type="button"
            disabled={!connected}
            onClick={() => {
              setCreateErr('');
              setCreateOpen(true);
            }}
            className="dv-btn-primary"
          >
            <Plus className="h-3.5 w-3.5" />
            新建网络
          </button>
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
      <div className="min-h-0 flex-1 overflow-auto p-5">
        <div className="dv-card overflow-x-auto">
          <table className="w-full min-w-[740px] text-left text-xs">
            <thead className="border-b border-[#DCE5F2] bg-[#F7FAFE] text-xs text-slate-500">
              <tr>
                <th className="px-4 py-2.5 font-semibold">名称</th>
                <th className="w-[120px] whitespace-nowrap px-4 py-2.5 font-semibold">ID</th>
                <th className="w-[120px] whitespace-nowrap px-4 py-2.5 font-semibold">驱动 / 范围</th>
                <th className="w-[150px] whitespace-nowrap px-4 py-2.5 font-semibold">子网</th>
                <th className="w-[120px] whitespace-nowrap px-4 py-2.5 font-semibold">网关</th>
                <th className="w-[90px] whitespace-nowrap px-4 py-2.5 font-semibold">连接容器</th>
                <th className="w-[92px] whitespace-nowrap px-4 py-2.5 text-right font-semibold">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EFF3F9]">
              {networks.map((n) => {
                const builtin = BUILTIN_NETS.has(n.name);
                const disabled = builtin || n.containerCount > 0;
                return (
                  <tr key={n.id} className="hover:bg-blue-50/35">
                    <td className="px-4 py-2.5 font-semibold text-slate-900">
                      <span>{n.name}</span>
                      {builtin && (
                        <span className="ml-2 inline-flex h-5 items-center rounded-[4px] bg-slate-100 px-1.5 text-[11px] font-medium text-slate-600">
                          内置
                        </span>
                      )}
                      {n.internal && (
                        <span className="ml-1.5 inline-flex h-5 items-center rounded-[4px] bg-blue-50 px-1.5 text-[11px] font-medium text-[#2563EB]">
                          内网隔离
                        </span>
                      )}
                    </td>
                    <td className="font-mono-code whitespace-nowrap px-4 py-2.5 text-slate-500">
                      {n.shortId}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-slate-600">
                      {n.scope === 'local' ? n.driver : `${n.driver} / ${n.scope}`}
                    </td>
                    <td className="font-mono-code whitespace-nowrap px-4 py-2.5 text-slate-700">
                      {n.subnet || '-'}
                    </td>
                    <td className="font-mono-code whitespace-nowrap px-4 py-2.5 text-slate-700">
                      {n.gateway || '-'}
                    </td>
                    <td className="tabular-nums whitespace-nowrap px-4 py-2.5">
                      <span
                        className={`inline-flex h-5 items-center rounded-[4px] px-1.5 text-[11px] font-semibold ${
                          n.containerCount > 0
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {n.containerCount}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      <button
                        type="button"
                        disabled={disabled}
                        title={builtin ? 'Docker 内置网络不可删除' : n.containerCount > 0 ? '仍有容器连接该网络' : '删除网络'}
                        onClick={() => void handleDelete(n)}
                        className="dv-btn-row-danger"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        删除
                      </button>
                    </td>
                  </tr>
                );
              })}
              {networks.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-400">
                    {loading ? '加载中…' : '暂无网络'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div className="flex items-center justify-between border-t border-[#DCE5F2] bg-[#EFF5FC] px-4 py-2 text-[11px] text-slate-600">
            <span>共 {networks.length} 个网络</span>
            <span className="tabular-nums">自定义 {networks.filter((n) => !BUILTIN_NETS.has(n.name)).length} 个</span>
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
            <label htmlFor="net-name" className="mb-1 block text-xs font-semibold text-slate-700">网络名称 *</label>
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
            <label htmlFor="net-driver" className="mb-1 block text-xs font-semibold text-slate-700">驱动</label>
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
              <label htmlFor="net-subnet" className="mb-1 block text-xs font-semibold text-slate-700">子网（可选）</label>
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
              <label htmlFor="net-gateway" className="mb-1 block text-xs font-semibold text-slate-700">网关（可选）</label>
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
          <label className="inline-flex cursor-pointer items-center gap-2 text-slate-700">
            <input
              type="checkbox"
              checked={internal}
              onChange={(e) => setInternal(e.target.checked)}
              className="h-3.5 w-3.5 rounded accent-[#2563EB]"
            />
            <span>仅内部通信（隔离外网）</span>
          </label>

          {createErr && <InlineAlert message={createErr} />}
          </div>

          <div className="flex shrink-0 justify-end gap-2 border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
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
    </div>
  );
}
