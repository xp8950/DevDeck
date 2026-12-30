import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Copy, KeyRound, Loader2, Lock, Plus, Server, ShieldAlert, Trash2 } from 'lucide-react';
import { api } from '../api';
import type { ConfirmFn, ServerInfo, ServerInput, ServerView } from '../types';
import {
  buildProxyJumpOptions,
  cloneServerDraft,
  errorMessage,
  extractHostKeyMismatchAddr,
  findProxyDependents,
  isHostKeyMismatchError,
  transportLabel,
} from '../utils';
import InlineAlert from './InlineAlert';
import Modal from './Modal';
import SecretInput from './SecretInput';
import SegmentedControl from './SegmentedControl';
import Select from './Select';
import { AnimatedList, AnimatedListItem } from './fx/AnimatedList';
import { useFxLevel } from './fx/useFxLevel';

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
  proxyServerId: '',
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
  const { enabled: fxEnabled } = useFxLevel();
  const autoSelectedRef = useRef(false);
  const wasOpenRef = useRef(false);
  const formEpochRef = useRef(0);
  const testSeqRef = useRef(0);
  const hostInputRef = useRef<HTMLInputElement>(null);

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
            proxyServerId: srv.proxyServerId ?? '',
          }
        : EMPTY_FORM,
    );
    setError('');
    setTestResult(null);
  };

  const handleClone = (srv: ServerView) => {
    formEpochRef.current++;
    testSeqRef.current++;
    const draft = cloneServerDraft(srv);
    setEditingId(null);
    setPortInput(String(draft.port));
    setForm(draft);
    setError('');
    setTestResult(null);
    requestAnimationFrame(() => {
      hostInputRef.current?.focus();
    });
  };

  const patchConnForm = (patch: Partial<ServerInput>) => {
    testSeqRef.current++;
    setTestResult(null);
    setForm((f) => ({ ...f, ...patch }));
  };

  const updatePort = (val: string) => {
    testSeqRef.current++;
    setTestResult(null);
    setPortInput(val);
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
      proxyServerId: form.proxyServerId?.trim() || '',
    };
    if (form.authType === 'password') {
      base.password = form.password ?? '';
    } else {
      base.privateKey = form.privateKey ?? '';
      base.passphrase = form.passphrase ?? '';
    }
    return base;
  };

  // 打开弹窗时初始化；关闭时立即清空内存中的明文 SSH 密码与私钥草稿。
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      autoSelectedRef.current = false;
      resetForm();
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
    const target = extractHostKeyMismatchAddr(testResult?.text) ?? {
      host: payload.host,
      port: payload.port,
      scopedKey: undefined,
    };
    const displayAddr = target.scopedKey ?? `${target.host}:${target.port}`;
    const epoch = formEpochRef.current;
    const ok = await onConfirm(
      '重置 SSH 主机指纹',
      `将从本地 known_hosts 移除 ${displayAddr} 的旧指纹记录。请确认该服务器确实重装或更换过密钥（排除中间人攻击风险）后再继续。`,
      { confirmLabel: '确认重置并重试', danger: true },
    );
    if (!ok || epoch !== formEpochRef.current) return;
    setResettingKey(true);
    setError('');
    let resetOk = false;
    try {
      await api.resetHostKeyByAddr(target.host, target.port, target.scopedKey);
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
  const selectedServerIdx = useMemo(
    () => (editingId ? servers.findIndex((s) => s.id === editingId) : -1),
    [servers, editingId],
  );
  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);
  const usedAsProxyBy = useMemo(() => findProxyDependents(servers, editingId), [servers, editingId]);
  const proxyOptions = useMemo(
    () => buildProxyJumpOptions(servers, editingId, form.proxyServerId),
    [servers, editingId, form.proxyServerId],
  );
  const showProxyField = proxyOptions.length > 1 || Boolean(form.proxyServerId) || usedAsProxyBy.length > 0;

  return (
    <Modal
      open={open}
      title="远程 SSH 主机管理"
      subtitle="SSH 凭据与密钥口令均经 AES-256-GCM 加密存储于本机"
      icon={<Server className="h-4 w-4" />}
      maxWidthClass="max-w-4xl"
      closeLabel="关闭主机管理弹窗"
      closeDisabled={busy}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:grid md:grid-cols-[272px_1fr]">
        {/* 左侧主机列表栏 */}
        <div className="max-md:max-h-[36vh] overflow-y-auto border-b border-line bg-surface-2 p-3 md:border-b-0 md:border-r">
          <button
            type="button"
            disabled={busy}
            onClick={() => resetForm()}
            className="mb-3 flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-accent/60 bg-surface text-xs font-semibold text-accent-fg transition hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            新增 SSH 主机
          </button>

          {servers.length === 0 ? (
            <div className="rounded-md border border-line bg-surface p-4 text-center text-xs text-fg-3">
              暂无已保存的远程主机
            </div>
          ) : (
            <AnimatedList
              activeIndex={selectedServerIdx}
              indicatorClassName="rounded-md bg-surface shadow-xs ring-1 ring-inset ring-accent-border"
              className="space-y-1.5"
            >
              {servers.map((srv, idx) => {
                const selected = editingId === srv.id;
                const proxySrv = srv.proxyServerId ? serverById.get(srv.proxyServerId) : undefined;
                return (
                  <AnimatedListItem key={srv.id} index={idx}>
                    <div
                      className={`group relative rounded-md border p-2.5 transition ${
                        selected
                          ? fxEnabled
                            ? 'border-transparent bg-transparent'
                            : 'border-accent-border bg-surface shadow-xs'
                          : 'border-line bg-surface/70 hover:border-line-strong hover:bg-surface'
                      }`}
                    >
                      {selected && (
                        <span className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-r bg-accent" />
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => resetForm(srv)}
                        className="block w-full pl-1 text-left disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <div className={`truncate text-xs font-semibold text-fg ${selected ? 'pr-14' : ''}`}>
                          {srv.name}
                        </div>
                        <div
                          title={`${srv.user}@${srv.host}:${srv.port}`}
                          className={`font-mono-code mt-0.5 truncate text-xs text-fg-3 ${selected ? 'pr-14' : ''}`}
                        >
                          {srv.user}@{srv.host}:{srv.port}
                        </div>
                        <div className="mt-1.5 flex items-center gap-1 text-xs text-fg-3">
                          {srv.authType === 'key' ? (
                            <KeyRound className="h-3 w-3 shrink-0 text-accent-fg" />
                          ) : (
                            <Lock className="h-3 w-3 shrink-0 text-accent-fg" />
                          )}
                          <span className="shrink-0">{srv.authType === 'key' ? '私钥登录' : '密码登录'}</span>
                          {srv.proxyServerId && (
                            <span className="truncate text-accent-fg" title={`经由跳板机: ${proxySrv?.name ?? srv.proxyServerId}`}>
                              · 跳板: {proxySrv?.name ?? '已移除'}
                            </span>
                          )}
                        </div>
                      </button>
                      {/* 绝对定位浮层操作组：悬停显现时不改变标题宽度，避免列表重排抖动 */}
                      <div
                        className={`absolute right-2 top-2 z-10 flex items-center gap-0.5 rounded-md bg-surface/95 p-0.5 shadow-xs ring-1 ring-line/70 backdrop-blur-[2px] transition-opacity ${
                          selected
                            ? 'opacity-100'
                            : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleClone(srv)}
                          title="克隆连接配置"
                          aria-label={`克隆主机 ${srv.name} 配置`}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 transition hover:bg-accent-soft hover:text-accent-fg disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDelete(srv)}
                          title="删除"
                          aria-label={`删除主机 ${srv.name}`}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-sm text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </AnimatedListItem>
                );
              })}
            </AnimatedList>
          )}
        </div>

        {/* 右侧表单编辑栏（顶部表单滚动，底部操作栏固定） */}
        <form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
          <div className="border-b border-line pb-2 text-xs font-semibold text-fg-2">
            {editingId ? `编辑主机 · ${editingServer?.name ?? ''}` : '添加 SSH 主机'}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_116px]">
            <div className="sm:col-span-2">
              <label htmlFor="srv-name" className="mb-1 block text-xs font-semibold text-fg-2">备注名称 *</label>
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
              <label htmlFor="srv-host" className="mb-1 block text-xs font-semibold text-fg-2">主机 IP / 域名 *</label>
              <input
                ref={hostInputRef}
                id="srv-host"
                type="text"
                required
                placeholder="例如：192.168.1.10"
                value={form.host}
                onChange={(e) => patchConnForm({ host: e.target.value })}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>

            <div>
              <label htmlFor="srv-port" className="mb-1 block text-xs font-semibold text-fg-2">SSH 端口</label>
              <input
                id="srv-port"
                type="number"
                min={1}
                max={65535}
                value={portInput}
                onChange={(e) => updatePort(e.target.value)}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div>
              <label htmlFor="srv-user" className="mb-1 block text-xs font-semibold text-fg-2">SSH 用户名 *</label>
              <input
                id="srv-user"
                type="text"
                required
                placeholder="root"
                value={form.user}
                onChange={(e) => patchConnForm({ user: e.target.value })}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>

            <div>
              <label htmlFor="srv-socket" className="mb-1 block text-xs font-semibold text-fg-2">Docker 套接字路径</label>
              <input
                id="srv-socket"
                type="text"
                placeholder={DEFAULT_SOCKET}
                value={form.socketPath}
                onChange={(e) => patchConnForm({ socketPath: e.target.value })}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
          </div>

          {showProxyField && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label htmlFor="srv-proxy" className="block text-xs font-semibold text-fg-2">
                  SSH 跳板机（ProxyJump）
                </label>
                {usedAsProxyBy.length > 0 && (
                  <span className="truncate text-xs text-fg-3">
                    正作为「{usedAsProxyBy.map((s) => s.name).join('、')}」的跳板机
                  </span>
                )}
              </div>
              <Select
                id="srv-proxy"
                ariaLabel="SSH 跳板机"
                size="md"
                fullWidth
                disabled={busy || usedAsProxyBy.length > 0}
                value={form.proxyServerId ?? ''}
                options={proxyOptions}
                onChange={(proxyServerId) => patchConnForm({ proxyServerId })}
              />
            </div>
          )}

          <fieldset>
            <legend className="mb-1.5 block text-xs font-semibold text-fg-2">认证方式</legend>
            <SegmentedControl
              ariaLabel="SSH 认证方式"
              value={form.authType}
              onChange={(t) => patchConnForm({ authType: t })}
              options={[
                { value: 'password', label: '密码登录' },
                { value: 'key', label: '私钥登录' },
              ]}
            />
          </fieldset>

          {form.authType === 'password' ? (
            <div>
              <label htmlFor="srv-password" className="mb-1 block text-xs font-semibold text-fg-2">
                SSH 密码 {!editingServer?.hasPassword && '*'}
              </label>
              <SecretInput
                id="srv-password"
                key={`${editingId ?? 'new'}-pwd`}
                value={form.password ?? ''}
                required={!editingServer?.hasPassword}
                placeholder={editingServer?.hasPassword ? '••••••••' : '请输入 SSH 密码'}
                ariaLabel="SSH 密码"
                onChange={(password) => patchConnForm({ password })}
              />
              {editingServer?.hasPassword && (
                <p className="mt-1 text-xs text-fg-3">
                  留空保留原密码；修改连接地址、用户名或跳板机后测试连接需重新填写。
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label htmlFor="srv-private-key" className="mb-1 block text-xs font-semibold text-fg-2">
                  SSH 私钥（PEM / OpenSSH）{!editingServer?.hasPrivateKey && '*'}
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
                  onChange={(e) => patchConnForm({ privateKey: e.target.value })}
                  className="dv-input font-mono-code h-auto w-full resize-y px-3 py-2 text-xs"
                />
                {editingServer?.hasPrivateKey && (
                  <p className="mt-1 text-xs text-fg-3">
                    留空保留原私钥；修改连接地址、用户名或跳板机后测试连接需重新粘贴。
                  </p>
                )}
              </div>
              <div>
                <label htmlFor="srv-passphrase" className="mb-1 block text-xs font-semibold text-fg-2">私钥口令（可选）</label>
                <SecretInput
                  id="srv-passphrase"
                  key={`${editingId ?? 'new'}-pass`}
                  value={form.passphrase ?? ''}
                  placeholder={editingServer?.hasPassphrase ? '••••••••' : '如私钥未加密可留空'}
                  ariaLabel="私钥口令"
                  onChange={(passphrase) => patchConnForm({ passphrase })}
                />
              </div>
            </div>
          )}

          {error && <InlineAlert message={error} />}
          {testResult &&
            (!testResult.ok && isHostKeyMismatchError(testResult.text) ? (
              <div
                role="alert"
                className="rounded-lg border border-danger-border bg-danger-soft px-3.5 py-2.5 text-xs text-danger-fg"
              >
                <div className="flex items-start gap-2">
                  <ShieldAlert className="mt-[3px] h-4 w-4 shrink-0" />
                  <span className="min-w-0 break-words leading-5">{testResult.text}</span>
                </div>
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-danger-border/50 pt-2">
                  <span className="text-danger-fg/90">
                    服务器重装或更换 SSH 密钥后，可清除本地旧指纹记录并重新验证。
                  </span>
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
                    <span>重置指纹并重试</span>
                  </button>
                </div>
              </div>
            ) : (
              <InlineAlert tone={testResult.ok ? 'success' : 'error'} message={testResult.text} />
            ))}
          </div>

          <div className="flex shrink-0 items-center justify-between border-t border-line bg-surface-2 px-5 py-3">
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
