import { useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound, Loader2, Lock, Plus, Server, ShieldAlert, Trash2 } from 'lucide-react';
import { api } from '../api';
import type { ConfirmFn, ServerInfo, ServerInput, ServerView } from '../types';
import { errorMessage, isHostKeyMismatchError, transportLabel } from '../utils';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import SecretInput from './SecretInput';
import SegmentedControl from './SegmentedControl';

interface Props {
  open: boolean;
  initialMode?: 'create' | 'manage';
  servers: ServerView[];
  onClose: () => void;
  onChanged: (selectServerId?: string) => void;
  onConfirm: ConfirmFn;
}

const DEFAULT_SOCKET = '/var/run/docker.sock';

const EMPTY_FORM: ServerInput = {
  name: '',
  host: '',
  port: 22,
  user: 'root',
  authType: 'password',
  password: '',
  privateKey: '',
  passphrase: '',
  socketPath: DEFAULT_SOCKET,
};

export default function ServerModal({
  open,
  initialMode = 'manage',
  servers,
  onClose,
  onChanged,
  onConfirm,
}: Props) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ServerInput>(EMPTY_FORM);
  const [portInput, setPortInput] = useState('22');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resettingKey, setResettingKey] = useState(false);
  const [error, setError] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const autoSelectedRef = useRef(false);
  const wasOpenRef = useRef(false);
  const formEpochRef = useRef(0);
  const testSeqRef = useRef(0);

  const resetForm = (srv?: ServerView) => {
    formEpochRef.current++;
    testSeqRef.current++;
    setEditingId(srv?.id ?? null);
    setPortInput(String(srv?.port ?? 22));
    setForm(
      srv
        ? {
            id: srv.id,
            name: srv.name,
            host: srv.host,
            port: srv.port,
            user: srv.user,
            authType: srv.authType,
            password: '',
            privateKey: '',
            passphrase: '',
            socketPath: srv.socketPath || DEFAULT_SOCKET,
          }
        : EMPTY_FORM,
    );
    setError('');
    setTestResult(null);
  };

  const buildPayload = (): ServerInput => {
    const rawPort = portInput.trim();
    const parsedPort = rawPort === '' ? 22 : Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error('SSH 端口须为 1–65535 之间的整数');
    }
    const base: ServerInput = {
      id: editingId ?? undefined,
      name: form.name,
      host: form.host,
      port: parsedPort,
      user: form.user,
      authType: form.authType,
      socketPath: form.socketPath.trim() || DEFAULT_SOCKET,
    };
    if (form.authType === 'password') {
      base.password = form.password ?? '';
    } else {
      base.privateKey = form.privateKey ?? '';
      base.passphrase = form.passphrase ?? '';
    }
    return base;
  };

  // 打开弹窗时初始化；若管理模式打开瞬间列表尚未加载完，则待到达后自动选中首项。
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      autoSelectedRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      const initial = initialMode === 'manage' ? servers[0] : undefined;
      autoSelectedRef.current = initialMode !== 'manage' || Boolean(initial);
      resetForm(initial);
      return;
    }
    if (initialMode === 'manage' && !autoSelectedRef.current && servers.length > 0) {
      autoSelectedRef.current = true;
      resetForm(servers[0]);
    }
  }, [open, initialMode, servers]);

  const handleTest = async () => {
    setError('');
    setTestResult(null);
    let payload: ServerInput;
    try {
      payload = buildPayload();
    } catch (e) {
      setError(errorMessage(e));
      return;
    }
    const seq = ++testSeqRef.current;
    const epoch = formEpochRef.current;
    setTesting(true);
    try {
      const info: ServerInfo = await api.testServer(payload);
      if (seq !== testSeqRef.current || epoch !== formEpochRef.current) return;
      setTestResult({
        ok: true,
        text: `已连接 · Docker ${info.serverVersion} · ${info.operatingSystem || info.name} · ${transportLabel(info.transport)} · ${info.running}/${info.containers} 运行中`,
      });
    } catch (e) {
      if (seq !== testSeqRef.current || epoch !== formEpochRef.current) return;
      setTestResult({ ok: false, text: errorMessage(e) });
    } finally {
      if (seq === testSeqRef.current) setTesting(false);
    }
  };

  const busy = testing || saving || deleting || resettingKey;

  const handleResetTestedHostKey = async () => {
    if (busy) return;
    let payload: ServerInput;
    try {
      payload = buildPayload();
    } catch (e) {
      setError(errorMessage(e));
      return;
    }
    const epoch = formEpochRef.current;
    const ok = await onConfirm(
      '重置 SSH 主机指纹',
      `将从本地 known_hosts 移除 ${payload.host}:${payload.port} 的旧指纹记录。请确认该服务器确实重装或更换过密钥（排除中间人攻击风险）后再继续。`,
      { confirmLabel: '确认重置并重试', danger: true },
    );
    if (!ok || epoch !== formEpochRef.current) return;
    setResettingKey(true);
    setError('');
    let resetOk = false;
    try {
      await api.resetHostKeyByAddr(payload.host, payload.port);
      resetOk = true;
    } catch (e) {
      if (epoch === formEpochRef.current) {
        setError(errorMessage(e, '重置主机指纹失败'));
      }
    } finally {
      setResettingKey(false);
    }
    if (resetOk && epoch === formEpochRef.current) {
      await handleTest();
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    let payload: ServerInput;
    try {
      payload = buildPayload();
    } catch (err) {
      setError(errorMessage(err));
      return;
    }
    const epoch = formEpochRef.current;
    setSaving(true);
    try {
      const saved = editingId
        ? await api.updateServer(editingId, payload)
        : await api.createServer(payload);
      onChanged(saved.id);
      if (epoch === formEpochRef.current) onClose();
    } catch (err) {
      if (epoch === formEpochRef.current) setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (srv: ServerView) => {
    if (deleting) return;
    const ok = await onConfirm('删除 SSH 主机', `确定删除主机「${srv.name} (${srv.host})」吗？`, {
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;
    setError('');
    setDeleting(true);
    try {
      await api.deleteServer(srv.id);
      if (editingId === srv.id) resetForm();
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDeleting(false);
    }
  };

  const editingServer = editingId ? servers.find((s) => s.id === editingId) : undefined;

  return (
    <Modal
      open={open}
      title="远程 SSH 主机管理"
      subtitle="管理远程 SSH Docker 主机"
      icon={<Server className="h-4 w-4" />}
      maxWidthClass="max-w-4xl"
      closeLabel="关闭主机管理弹窗"
      closeDisabled={busy}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:grid md:grid-cols-[248px_1fr]">
        {/* 左侧主机列表栏 */}
        <div className="max-md:max-h-[36vh] overflow-y-auto border-b border-[#DCE5F2] bg-[#F7FAFE] p-3 md:border-b-0 md:border-r">
          <button
            type="button"
            disabled={busy}
            onClick={() => resetForm()}
            className="mb-3 flex h-8 w-full items-center justify-center gap-1.5 rounded-[6px] border border-dashed border-blue-400 bg-white text-xs font-semibold text-blue-700 transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            新增 SSH 主机
          </button>

          <div className="space-y-1.5">
            {servers.length === 0 ? (
              <div className="rounded-[8px] border border-[#E7EEF7] bg-white p-4 text-center text-xs text-slate-500">
                暂无已保存的远程主机
              </div>
            ) : (
              servers.map((srv) => {
                const selected = editingId === srv.id;
                return (
                  <div
                    key={srv.id}
                    className={`relative rounded-[8px] border p-2.5 transition ${
                      selected
                        ? 'border-blue-300 bg-white shadow-2xs'
                        : 'border-[#E7EEF7] bg-white/70 hover:border-blue-200 hover:bg-white'
                    }`}
                  >
                    {selected && (
                      <span className="absolute bottom-1 left-0 top-1 w-[3px] rounded-r bg-[#2563EB]" />
                    )}
                    <div className="flex items-start justify-between gap-2 pl-1">
                      <button
                        type="button"
                        disabled={busy}
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => resetForm(srv)}
                        className="min-w-0 flex-1 text-left disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <div className="truncate text-xs font-semibold text-slate-900">
                          {srv.name}
                        </div>
                        <div className="font-mono-code mt-0.5 truncate text-[11px] text-slate-500">
                          {srv.user}@{srv.host}:{srv.port}
                        </div>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDelete(srv)}
                        title="删除"
                        aria-label={`删除主机 ${srv.name}`}
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-slate-500 transition hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="mt-1.5 flex items-center gap-1 pl-1 text-[11px] text-slate-500">
                      {srv.authType === 'key' ? (
                        <KeyRound className="h-3 w-3 text-blue-600" />
                      ) : (
                        <Lock className="h-3 w-3 text-blue-600" />
                      )}
                      <span>{srv.authType === 'key' ? '私钥登录' : '密码登录'}</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* 右侧表单编辑栏（顶部表单滚动，底部操作栏固定） */}
        <form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
          <div className="border-b border-slate-100 pb-2 text-xs font-bold text-slate-700">
            {editingId ? `编辑主机 · ${editingServer?.name ?? ''}` : '添加 SSH 主机'}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_116px]">
            <div className="sm:col-span-2">
              <label htmlFor="srv-name" className="mb-1 block text-xs font-semibold text-slate-700">备注名称 *</label>
              <input
                id="srv-name"
                type="text"
                required
                placeholder="例如：生产应用服"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                className="dv-input h-9 w-full px-3"
              />
            </div>

            <div>
              <label htmlFor="srv-host" className="mb-1 block text-xs font-semibold text-slate-700">主机 IP / 域名 *</label>
              <input
                id="srv-host"
                type="text"
                required
                placeholder="例如：192.168.1.10"
                value={form.host}
                onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>

            <div>
              <label htmlFor="srv-port" className="mb-1 block text-xs font-semibold text-slate-700">SSH 端口</label>
              <input
                id="srv-port"
                type="number"
                min={1}
                max={65535}
                value={portInput}
                onChange={(e) => setPortInput(e.target.value)}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div>
              <label htmlFor="srv-user" className="mb-1 block text-xs font-semibold text-slate-700">SSH 用户名 *</label>
              <input
                id="srv-user"
                type="text"
                required
                placeholder="root"
                value={form.user}
                onChange={(e) => setForm((f) => ({ ...f, user: e.target.value }))}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>

            <div>
              <label htmlFor="srv-socket" className="mb-1 block text-xs font-semibold text-slate-700">Docker 套接字路径</label>
              <input
                id="srv-socket"
                type="text"
                placeholder={DEFAULT_SOCKET}
                value={form.socketPath}
                onChange={(e) => setForm((f) => ({ ...f, socketPath: e.target.value }))}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
          </div>

          <fieldset>
            <legend className="mb-1.5 block text-xs font-semibold text-slate-700">认证方式</legend>
            <SegmentedControl
              ariaLabel="SSH 认证方式"
              value={form.authType}
              onChange={(t) => setForm((f) => ({ ...f, authType: t }))}
              options={[
                { value: 'password', label: '密码登录' },
                { value: 'key', label: '私钥登录' },
              ]}
            />
          </fieldset>

          {form.authType === 'password' ? (
            <div>
              <label htmlFor="srv-password" className="mb-1 block text-xs font-semibold text-slate-700">
                SSH 密码 {editingServer?.hasPassword ? '（留空保留原密码）' : '*'}
              </label>
              <SecretInput
                id="srv-password"
                key={`${editingId ?? 'new'}-pwd`}
                value={form.password ?? ''}
                required={!editingServer?.hasPassword}
                placeholder={editingServer?.hasPassword ? '••••••••' : '请输入 SSH 密码'}
                ariaLabel="SSH 密码"
                onChange={(password) => setForm((f) => ({ ...f, password }))}
              />
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label htmlFor="srv-private-key" className="mb-1 block text-xs font-semibold text-slate-700">
                  SSH 私钥（PEM / OpenSSH）{editingServer?.hasPrivateKey ? '（留空保留原私钥）' : '*'}
                </label>
                <textarea
                  id="srv-private-key"
                  rows={3}
                  required={!editingServer?.hasPrivateKey}
                  placeholder={
                    editingServer?.hasPrivateKey
                      ? '已保存私钥，留空不修改'
                      : '-----BEGIN OPENSSH PRIVATE KEY-----\n...'
                  }
                  value={form.privateKey ?? ''}
                  onChange={(e) => setForm((f) => ({ ...f, privateKey: e.target.value }))}
                  className="dv-input font-mono-code h-auto w-full resize-y px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label htmlFor="srv-passphrase" className="mb-1 block text-xs font-semibold text-slate-700">私钥口令（可选）</label>
                <SecretInput
                  id="srv-passphrase"
                  key={`${editingId ?? 'new'}-pass`}
                  value={form.passphrase ?? ''}
                  placeholder={editingServer?.hasPassphrase ? '••••••••' : '如私钥未加密可留空'}
                  ariaLabel="私钥口令"
                  onChange={(passphrase) => setForm((f) => ({ ...f, passphrase }))}
                />
              </div>
            </div>
          )}

          {error && <InlineAlert message={error} />}
          {testResult && (
            <div className="space-y-2">
              <InlineAlert tone={testResult.ok ? 'success' : 'error'} message={testResult.text} />
              {!testResult.ok && isHostKeyMismatchError(testResult.text) && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-rose-200 bg-rose-50/70 px-3 py-2 text-xs text-rose-800">
                  <span>服务器重装或更换 SSH 密钥后，可清除本地旧指纹记录并重新验证。</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResetTestedHostKey()}
                    className="dv-btn-danger h-7 shrink-0 px-2.5"
                  >
                    {resettingKey ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5" />
                    )}
                    重置指纹并重试
                  </button>
                </div>
              )}
            </div>
          )}
          </div>

          <div className="flex shrink-0 items-center justify-between border-t border-[#E7EEF7] bg-[#F7FAFE] px-5 py-3">
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={busy}
              className="dv-btn-tint"
            >
              {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              测试连接
            </button>

            <div className="flex items-center gap-2">
              <button type="button" disabled={busy} onClick={onClose} className="dv-btn-secondary">
                取消
              </button>
              <button type="submit" disabled={busy} className="dv-btn-primary">
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {editingId ? '保存修改' : '添加主机'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </Modal>
  );
}
