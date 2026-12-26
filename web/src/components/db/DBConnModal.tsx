import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Database, Loader2, Lock, LockOpen } from 'lucide-react';
import { api } from '../../api';
import { normalizeDBEngineType } from '../../redisHelpers';
import type { DBConnInput, DBConnView, DBEngineType, DBTLSMode, NotifyFn } from '../../types';
import { errorMessage } from '../../utils';
import InlineAlert from '../InlineAlert';
import Modal from '../Modal';
import SecretInput from '../SecretInput';
import SegmentedControl from '../SegmentedControl';
import Select, { type SelectOption } from '../Select';

export interface DBConnModalProps {
  open: boolean;
  serverId: string;
  isLocal: boolean;
  editingConn?: DBConnView | null;
  defaultType?: DBEngineType;
  onClose: () => void;
  onSaved: (conn: DBConnView) => void;
  onNotify: NotifyFn;
}

const MYSQL_TLS_OPTIONS: SelectOption[] = [
  { value: 'false', label: '关闭 TLS（默认 SSH 隧道 / 内网直连）' },
  { value: 'preferred', label: '优先 TLS（Preferred）' },
  { value: 'skip-verify', label: '强制 TLS（跳过证书主机校验）' },
];

const REDIS_TLS_OPTIONS: SelectOption[] = [
  { value: 'false', label: '关闭 TLS（默认，SSH 隧道已加密）' },
  { value: 'skip-verify', label: '启用 TLS（跳过证书校验）' },
];

function normalizeRedisTlsMode(mode?: DBTLSMode): DBTLSMode {
  if (mode === 'skip-verify' || mode === 'preferred') {
    return 'skip-verify';
  }
  return 'false';
}

const REDIS_DB_OPTIONS: SelectOption[] = Array.from({ length: 16 }, (_, idx) => ({
  value: String(idx),
  label: `db${idx}`,
}));

const ENGINE_OPTIONS: { value: DBEngineType; label: string }[] = [
  { value: 'mysql', label: 'MySQL' },
  { value: 'redis', label: 'Redis' },
];

function normalizeRedisDbValue(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (n >= 0 && n <= 15) return String(n);
  }
  return '0';
}

export default function DBConnModal({
  open,
  serverId,
  isLocal,
  editingConn,
  defaultType = 'mysql',
  onClose,
  onSaved,
  onNotify,
}: DBConnModalProps) {
  const [dbType, setDbType] = useState<DBEngineType>(defaultType);
  const [name, setName] = useState('');
  const [host, setHost] = useState('127.0.0.1');
  const [portInput, setPortInput] = useState('3306');
  const [user, setUser] = useState('root');
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [defaultDatabase, setDefaultDatabase] = useState('');
  const [charset, setCharset] = useState('utf8mb4');
  const [tlsMode, setTlsMode] = useState<DBTLSMode>('false');
  const [readOnly, setReadOnly] = useState(true);

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const epochRef = useRef(0);
  const testSeqRef = useRef(0);

  useEffect(() => {
    epochRef.current++;
    testSeqRef.current++;
    setTesting(false);
    setSaving(false);
    setError('');
    setTestResult(null);

    if (!open) return;

    if (editingConn) {
      const resolvedType = normalizeDBEngineType(editingConn.type);
      const fallbackPort = resolvedType === 'redis' ? 6379 : 3306;
      setDbType(resolvedType);
      setName(editingConn.name);
      setHost(editingConn.host || '127.0.0.1');
      setPortInput(String(editingConn.port || fallbackPort));
      setUser(resolvedType === 'redis' ? editingConn.user || '' : editingConn.user || 'root');
      setPassword('');
      setClearPassword(false);
      setDefaultDatabase(
        resolvedType === 'redis'
          ? normalizeRedisDbValue(editingConn.defaultDatabase)
          : editingConn.defaultDatabase || '',
      );
      setCharset(editingConn.charset || 'utf8mb4');
      setTlsMode(
        resolvedType === 'redis'
          ? normalizeRedisTlsMode(editingConn.tlsMode)
          : editingConn.tlsMode || 'false',
      );
      setReadOnly(editingConn.readOnly);
    } else {
      const initType = normalizeDBEngineType(defaultType);
      setDbType(initType);
      setName('');
      setHost('127.0.0.1');
      setPortInput(initType === 'redis' ? '6379' : '3306');
      setUser(initType === 'redis' ? '' : 'root');
      setPassword('');
      setClearPassword(false);
      setDefaultDatabase(initType === 'redis' ? '0' : '');
      setCharset('utf8mb4');
      setTlsMode('false');
      setReadOnly(true);
    }
  }, [open, serverId, editingConn, defaultType]);

  const invalidateTest = () => {
    testSeqRef.current++;
    if (testResult) setTestResult(null);
    if (error) setError('');
  };

  const handleEngineSwitch = (nextType: DBEngineType) => {
    if (editingConn || nextType === dbType) return;
    invalidateTest();
    const curPort = portInput.trim();
    if (curPort === '' || curPort === '3306' || curPort === '6379') {
      setPortInput(nextType === 'redis' ? '6379' : '3306');
    }
    const curUser = user.trim();
    if (nextType === 'redis') {
      if (curUser === 'root' || curUser === '') {
        setUser('');
      }
      setDefaultDatabase((prev) => normalizeRedisDbValue(prev));
      setTlsMode((prev) => normalizeRedisTlsMode(prev));
    } else {
      if (curUser === '') {
        setUser('root');
      }
      setDefaultDatabase((prev) => (/^\d+$/.test(prev.trim()) ? '' : prev));
    }
    setDbType(nextType);
  };

  const isRedis = dbType === 'redis';
  const defaultPort = isRedis ? 6379 : 3306;
  const parsedPortNum = Number(portInput.trim() || String(defaultPort));
  const endpointChanged = Boolean(
    editingConn &&
      editingConn.hasPassword &&
      (host.trim().toLowerCase() !== editingConn.host.trim().toLowerCase() ||
        parsedPortNum !== editingConn.port ||
        user.trim() !== (editingConn.user ?? '').trim()),
  );

  const buildPayload = (): DBConnInput => {
    const cleanName = name.trim();
    const cleanHost = host.trim();
    const cleanUser = user.trim();
    if (!cleanName) {
      throw new Error('请填写数据库连接名称');
    }
    if (!cleanHost) {
      throw new Error('请填写目标地址（Host）');
    }
    const rawPort = portInput.trim();
    const port = rawPort === '' ? defaultPort : Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('端口须为 1–65535 之间的整数');
    }
    if (!isRedis && !cleanUser) {
      throw new Error('请填写 MySQL 登录用户名');
    }
    const payload: DBConnInput = {
      id: editingConn?.id,
      name: cleanName,
      type: dbType,
      host: cleanHost,
      port,
      user: cleanUser,
      defaultDatabase: isRedis ? normalizeRedisDbValue(defaultDatabase) : defaultDatabase.trim(),
      ...(isRedis ? {} : { charset: charset.trim() || 'utf8mb4' }),
      tlsMode: isRedis ? normalizeRedisTlsMode(tlsMode) : tlsMode,
      readOnly,
      containerId: editingConn?.containerId,
      containerName: editingConn?.containerName,
    };
    if (password.length > 0) {
      payload.password = password;
    } else if (clearPassword) {
      payload.clearPassword = true;
    }
    return payload;
  };

  const handleTest = async () => {
    setError('');
    setTestResult(null);
    let payload: DBConnInput;
    try {
      payload = buildPayload();
    } catch (e) {
      setError(errorMessage(e));
      return;
    }

    const epoch = epochRef.current;
    const seq = ++testSeqRef.current;
    setTesting(true);
    try {
      const res = await api.testDBConnection(serverId, payload);
      if (epoch !== epochRef.current || seq !== testSeqRef.current) return;
      const isRedisRes = isRedis || res.dbType === 'redis';
      if (isRedisRes) {
        const dbPart = res.currentDatabase ? ` · ${res.currentDatabase}` : '';
        const memPart = res.usedMemoryHuman ? ` · 内存 ${res.usedMemoryHuman}` : '';
        setTestResult({
          ok: true,
          text: `连接成功 · Redis ${res.serverVersion}${dbPart}${memPart} · 延迟 ${res.latencyMs} ms`,
        });
      } else {
        const dbPart = res.currentDatabase ? ` · 当前库 ${res.currentDatabase}` : '';
        setTestResult({
          ok: true,
          text: `连接成功 · MySQL ${res.serverVersion}${dbPart} · 延迟 ${res.latencyMs} ms`,
        });
      }
    } catch (e) {
      if (epoch !== epochRef.current || seq !== testSeqRef.current) return;
      setTestResult({
        ok: false,
        text: errorMessage(e, '测试数据库连接失败'),
      });
    } finally {
      if (epoch === epochRef.current && seq === testSeqRef.current) {
        setTesting(false);
      }
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    let payload: DBConnInput;
    try {
      payload = buildPayload();
    } catch (err) {
      setError(errorMessage(err));
      return;
    }

    const epoch = epochRef.current;
    setSaving(true);
    try {
      const saved = editingConn
        ? await api.updateDBConnection(serverId, editingConn.id, payload)
        : await api.createDBConnection(serverId, payload);
      if (epoch !== epochRef.current) return;
      onNotify(true, editingConn ? `已更新连接「${saved.name}」` : `已保存连接「${saved.name}」`);
      onSaved(saved);
      onClose();
    } catch (err) {
      if (epoch === epochRef.current) {
        setError(errorMessage(err, '保存数据库连接失败'));
      }
    } finally {
      if (epoch === epochRef.current) {
        setSaving(false);
      }
    }
  };

  const busy = testing || saving;

  return (
    <Modal
      open={open}
      title={editingConn ? `编辑数据库连接 · ${editingConn.name}` : '新建 MySQL / Redis 连接'}
      subtitle={
        isLocal
          ? '本机模式直连目标地址；密码采用 AES-256-GCM 本地加密保存'
          : '远程模式自动经由当前 SSH 主机（含跳板机）内网拨号，无需开放数据库公网端口'
      }
      icon={<Database className="h-4 w-4" />}
      maxWidthClass="max-w-xl"
      closeLabel="关闭数据库连接弹窗"
      closeDisabled={busy}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form onSubmit={(e) => void handleSave(e)} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
          {/* 数据库引擎切换（新建）或只读锁定标签（编辑） */}
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="block text-xs font-semibold text-fg-2">数据库引擎</span>
              {editingConn && (
                <span className="text-xs text-fg-3">编辑已有连接时不可切换引擎</span>
              )}
            </div>
            {editingConn ? (
              <div className="flex h-9 items-center gap-2 rounded-md border border-line bg-surface-2 px-3">
                <span
                  className={`font-mono-code rounded-sm border px-2 py-0.5 text-xs font-semibold ${
                    isRedis
                      ? 'border-danger-border bg-danger-soft text-danger-fg'
                      : 'border-accent-border bg-accent-soft text-accent-fg'
                  }`}
                >
                  {isRedis ? 'Redis' : 'MySQL'}
                </span>
                <span className="text-xs text-fg-3">
                  {isRedis ? '键值与命令控制台引擎' : '关系型 SQL 数据引擎'}
                </span>
              </div>
            ) : (
              <SegmentedControl<DBEngineType>
                ariaLabel="选择数据库引擎"
                fullWidth
                value={dbType}
                options={ENGINE_OPTIONS}
                onChange={handleEngineSwitch}
              />
            )}
          </div>

          <div>
            <label htmlFor="db-conn-name" className="mb-1 block text-xs font-semibold text-fg-2">
              连接名称 *
            </label>
            <input
              id="db-conn-name"
              type="text"
              required
              placeholder={isRedis ? '例如：业务缓存 / redis-prod' : '例如：订单主库 / mysql-prod'}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="dv-input h-9 w-full px-3"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_124px]">
            <div>
              <label htmlFor="db-conn-host" className="mb-1 block text-xs font-semibold text-fg-2">
                目标地址 (Host) *
              </label>
              <input
                id="db-conn-host"
                type="text"
                required
                placeholder={isLocal ? '127.0.0.1' : '127.0.0.1 或远端容器内网 IP'}
                value={host}
                onChange={(e) => {
                  invalidateTest();
                  setHost(e.target.value);
                }}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>

            <div>
              <label htmlFor="db-conn-port" className="mb-1 block text-xs font-semibold text-fg-2">
                端口
              </label>
              <input
                id="db-conn-port"
                type="number"
                min={1}
                max={65535}
                value={portInput}
                onChange={(e) => {
                  invalidateTest();
                  setPortInput(e.target.value);
                }}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="db-conn-user" className="mb-1 block text-xs font-semibold text-fg-2">
                {isRedis ? '用户名（可选，Redis 6+ ACL）' : '用户名 *'}
              </label>
              <input
                id="db-conn-user"
                type="text"
                required={!isRedis}
                placeholder={isRedis ? '留空使用默认账号' : 'root'}
                value={user}
                onChange={(e) => {
                  invalidateTest();
                  setUser(e.target.value);
                }}
                className="dv-input font-mono-code h-9 w-full px-3"
              />
            </div>

            <div>
              <label
                htmlFor="db-conn-default-db"
                className="mb-1 block text-xs font-semibold text-fg-2"
              >
                {isRedis ? '默认逻辑库 (0–15)' : '默认数据库（可选）'}
              </label>
              {isRedis ? (
                <Select
                  id="db-conn-default-db"
                  ariaLabel="默认逻辑库"
                  size="md"
                  mono
                  fullWidth
                  disabled={busy}
                  value={normalizeRedisDbValue(defaultDatabase)}
                  options={REDIS_DB_OPTIONS}
                  onChange={(val) => {
                    invalidateTest();
                    setDefaultDatabase(val);
                  }}
                />
              ) : (
                <input
                  id="db-conn-default-db"
                  type="text"
                  placeholder="留空则连接后自由切换"
                  value={defaultDatabase}
                  onChange={(e) => {
                    invalidateTest();
                    setDefaultDatabase(e.target.value);
                  }}
                  className="dv-input font-mono-code h-9 w-full px-3"
                />
              )}
            </div>
          </div>

          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="db-conn-password"
                className="block text-xs font-semibold text-fg-2"
              >
                {isRedis ? '密码（requirepass，可选）' : '登录密码'}
                {editingConn?.hasPassword && !clearPassword && (
                  <span className="ml-1 font-normal text-fg-3">
                    {endpointChanged
                      ? '（已改动地址/端口/用户名，测试连接需重新填写密码）'
                      : '（留空保留原密码）'}
                  </span>
                )}
              </label>
              {editingConn?.hasPassword && password.length === 0 && (
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-3 select-none">
                  <input
                    type="checkbox"
                    checked={clearPassword}
                    onChange={(e) => {
                      invalidateTest();
                      setClearPassword(e.target.checked);
                    }}
                    className="h-3.5 w-3.5 rounded accent-accent"
                  />
                  清空已保存密码
                </label>
              )}
            </div>
            <SecretInput
              id="db-conn-password"
              key={`${editingConn?.id ?? 'new'}-${serverId}-${dbType}`}
              value={password}
              allowClear
              ariaLabel={isRedis ? 'Redis 认证密码' : '数据库登录密码'}
              placeholder={
                editingConn?.hasPassword && !clearPassword
                  ? '••••••••（留空不修改）'
                  : isRedis
                    ? '未开启 requirepass 可留空'
                    : '请输入数据库密码（无密码可留空）'
              }
              onChange={(val) => {
                invalidateTest();
                setPassword(val);
                if (val.length > 0 && clearPassword) {
                  setClearPassword(false);
                }
              }}
            />
          </div>

          <div
            className={
              isRedis ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 gap-3 sm:grid-cols-[150px_1fr]'
            }
          >
            {!isRedis && (
              <div>
                <label
                  htmlFor="db-conn-charset"
                  className="mb-1 block text-xs font-semibold text-fg-2"
                >
                  字符集 (Charset)
                </label>
                <input
                  id="db-conn-charset"
                  type="text"
                  placeholder="utf8mb4"
                  value={charset}
                  onChange={(e) => {
                    invalidateTest();
                    setCharset(e.target.value);
                  }}
                  className="dv-input font-mono-code h-9 w-full px-3"
                />
              </div>
            )}

            <div>
              <label htmlFor="db-conn-tls" className="mb-1 block text-xs font-semibold text-fg-2">
                TLS 传输模式
              </label>
              <Select
                id="db-conn-tls"
                ariaLabel="TLS 传输模式"
                size="md"
                fullWidth
                disabled={busy}
                value={isRedis ? normalizeRedisTlsMode(tlsMode) : tlsMode}
                options={isRedis ? REDIS_TLS_OPTIONS : MYSQL_TLS_OPTIONS}
                onChange={(val) => {
                  invalidateTest();
                  setTlsMode(val as DBTLSMode);
                }}
              />
            </div>
          </div>

          <label
            className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-3 transition select-none ${
              readOnly
                ? 'border-success-border bg-success-soft'
                : 'border-warning-border bg-warning-soft'
            }`}
          >
            <input
              type="checkbox"
              checked={readOnly}
              onChange={(e) => setReadOnly(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-accent"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                {readOnly ? (
                  <Lock className="h-3.5 w-3.5 shrink-0 text-success-fg" />
                ) : (
                  <LockOpen className="h-3.5 w-3.5 shrink-0 text-warning-fg" />
                )}
                <span>默认开启只读安全锁</span>
              </div>
              <p className="mt-0.5 text-xs leading-relaxed text-fg-2">
                {isRedis
                  ? '开启后后端强制拦截所有键值写入、TTL 修改、删除及写命令，防止误改生产缓存；连接建立后也可在顶部工具栏临时解锁。'
                  : '开启后后端强制拦截一切表数据修改与非只读 SQL 语句，防止误改生产库；连接建立后也可在顶部工具栏临时解锁。'}
              </p>
            </div>
          </label>

          {error && <InlineAlert tone="error" mono={false} message={error} />}
          {testResult && (
            <InlineAlert
              tone={testResult.ok ? 'success' : 'error'}
              mono={false}
              message={testResult.text}
            />
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between border-t border-line bg-surface-2 px-5 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleTest()}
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
              {editingConn ? '保存修改' : '保存连接'}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
