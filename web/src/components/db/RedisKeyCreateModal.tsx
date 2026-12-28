import { useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound, Loader2, Plus } from 'lucide-react';
import { api } from '../../api';
import type { NotifyFn, RedisKeyDataType, RedisKeySetInput } from '../../types';
import { errorMessage } from '../../utils';
import InlineAlert from '../InlineAlert';
import Modal from '../Modal';
import SegmentedControl from '../SegmentedControl';

export interface RedisKeyCreateModalProps {
  open: boolean;
  serverId: string;
  connId: string;
  db: number;
  onClose: () => void;
  onCreated: (key: string) => void;
  onNotify: NotifyFn;
}

const KEY_TYPE_OPTIONS: { value: RedisKeyDataType; label: string }[] = [
  { value: 'string', label: 'String' },
  { value: 'hash', label: 'Hash' },
  { value: 'list', label: 'List' },
  { value: 'set', label: 'Set' },
  { value: 'zset', label: 'ZSet' },
];

export default function RedisKeyCreateModal({
  open,
  serverId,
  connId,
  db,
  onClose,
  onCreated,
  onNotify,
}: RedisKeyCreateModalProps) {
  const [keyName, setKeyName] = useState('');
  const [dataType, setDataType] = useState<RedisKeyDataType>('string');
  const [ttlInput, setTtlInput] = useState('');
  const [stringValue, setStringValue] = useState('');
  const [hashField, setHashField] = useState('');
  const [hashValue, setHashValue] = useState('');
  const [listValue, setListValue] = useState('');
  const [setMember, setSetMember] = useState('');
  const [zsetScore, setZsetScore] = useState('0');
  const [zsetMember, setZsetMember] = useState('');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const epochRef = useRef(0);

  useEffect(() => {
    epochRef.current++;
    setSaving(false);
    setError('');
    if (!open) return;
    setKeyName('');
    setDataType('string');
    setTtlInput('');
    setStringValue('');
    setHashField('');
    setHashValue('');
    setListValue('');
    setSetMember('');
    setZsetScore('0');
    setZsetMember('');
  }, [open, serverId, connId, db]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');

    const cleanKey = keyName.trim();
    if (!cleanKey) {
      setError('请填写键名（Key）');
      return;
    }

    let ttlSec: number | undefined;
    const rawTtl = ttlInput.trim();
    if (rawTtl !== '') {
      const parsedTtl = Number(rawTtl);
      if (!Number.isInteger(parsedTtl) || parsedTtl < 1) {
        setError('过期时间（TTL）须为正整数秒，留空表示永不过期');
        return;
      }
      ttlSec = parsedTtl;
    }

    let payload: RedisKeySetInput;
    if (dataType === 'string') {
      payload = {
        db,
        key: cleanKey,
        type: 'string',
        action: 'set',
        value: stringValue,
        ...(ttlSec !== undefined ? { ttlSec } : {}),
      };
    } else if (dataType === 'hash') {
      if (!hashField.trim()) {
        setError('请填写初始字段名（Field）');
        return;
      }
      payload = {
        db,
        key: cleanKey,
        type: 'hash',
        action: 'add',
        field: hashField,
        value: hashValue,
        ...(ttlSec !== undefined ? { ttlSec } : {}),
      };
    } else if (dataType === 'list') {
      if (!listValue) {
        setError('请填写初始列表元素值');
        return;
      }
      payload = {
        db,
        key: cleanKey,
        type: 'list',
        action: 'add',
        value: listValue,
        pushSide: 'right',
        ...(ttlSec !== undefined ? { ttlSec } : {}),
      };
    } else if (dataType === 'set') {
      if (!setMember) {
        setError('请填写初始集合成员值');
        return;
      }
      payload = {
        db,
        key: cleanKey,
        type: 'set',
        action: 'add',
        value: setMember,
        ...(ttlSec !== undefined ? { ttlSec } : {}),
      };
    } else {
      const score = Number(zsetScore.trim());
      if (!Number.isFinite(score)) {
        setError('请填写合法的数字分值（Score）');
        return;
      }
      if (!zsetMember) {
        setError('请填写初始有序集合成员（Member）');
        return;
      }
      payload = {
        db,
        key: cleanKey,
        type: 'zset',
        action: 'add',
        score,
        value: zsetMember,
        ...(ttlSec !== undefined ? { ttlSec } : {}),
      };
    }

    const epoch = epochRef.current;
    setSaving(true);
    try {
      await api.setRedisKey(serverId, connId, payload);
      if (epoch !== epochRef.current) return;
      onNotify(true, `已在 db${db} 创建键「${cleanKey}」`);
      onCreated(cleanKey);
      onClose();
    } catch (err) {
      if (epoch === epochRef.current) {
        setError(errorMessage(err, '创建 Redis 键失败'));
      }
    } finally {
      if (epoch === epochRef.current) {
        setSaving(false);
      }
    }
  };

  return (
    <Modal
      open={open}
      title="新建 Redis 键"
      subtitle={`写入目标：db${db} · 创建后将自动在键值详情中打开`}
      icon={<KeyRound className="h-4 w-4" />}
      maxWidthClass="max-w-lg"
      closeLabel="关闭新建 Redis 键弹窗"
      closeDisabled={saving}
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
          <div>
            <label
              htmlFor="redis-create-key"
              className="mb-1 block text-xs font-semibold text-fg-2"
            >
              键名 (Key) *
            </label>
            <input
              id="redis-create-key"
              type="text"
              required
              placeholder="例如：app:config:feature_flag"
              value={keyName}
              onChange={(e) => {
                setKeyName(e.target.value);
                if (error) setError('');
              }}
              className="dv-input font-mono-code h-9 w-full px-3"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_140px]">
            <div>
              <span className="mb-1 block text-xs font-semibold text-fg-2">数据类型</span>
              <SegmentedControl<RedisKeyDataType>
                ariaLabel="选择 Redis 数据类型"
                fullWidth
                value={dataType}
                options={KEY_TYPE_OPTIONS}
                onChange={(val) => {
                  setDataType(val);
                  if (error) setError('');
                }}
              />
            </div>

            <div>
              <label
                htmlFor="redis-create-ttl"
                className="mb-1 block text-xs font-semibold text-fg-2"
              >
                TTL（秒，可选）
              </label>
              <input
                id="redis-create-ttl"
                type="number"
                min={1}
                placeholder="留空永不过期"
                value={ttlInput}
                onChange={(e) => {
                  setTtlInput(e.target.value);
                  if (error) setError('');
                }}
                className="dv-input dv-no-spinner font-mono-code h-9 w-full px-3"
              />
            </div>
          </div>

          {dataType === 'string' && (
            <div>
              <label
                htmlFor="redis-create-string-val"
                className="mb-1 block text-xs font-semibold text-fg-2"
              >
                初始值 (Value)
              </label>
              <textarea
                id="redis-create-string-val"
                rows={5}
                spellCheck={false}
                placeholder="输入字符串或 JSON 内容…"
                value={stringValue}
                onChange={(e) => setStringValue(e.target.value)}
                className="dv-input font-mono-code h-auto min-h-[88px] w-full resize-y px-3 py-2 text-xs leading-relaxed"
              />
            </div>
          )}

          {dataType === 'hash' && (
            <div className="space-y-3">
              <div>
                <label
                  htmlFor="redis-create-hash-field"
                  className="mb-1 block text-xs font-semibold text-fg-2"
                >
                  初始字段名 (Field) *
                </label>
                <input
                  id="redis-create-hash-field"
                  type="text"
                  required
                  placeholder="例如：username"
                  value={hashField}
                  onChange={(e) => {
                    setHashField(e.target.value);
                    if (error) setError('');
                  }}
                  className="dv-input font-mono-code h-9 w-full px-3"
                />
              </div>
              <div>
                <label
                  htmlFor="redis-create-hash-val"
                  className="mb-1 block text-xs font-semibold text-fg-2"
                >
                  初始字段值 (Value)
                </label>
                <textarea
                  id="redis-create-hash-val"
                  rows={4}
                  spellCheck={false}
                  placeholder="输入该字段的值…"
                  value={hashValue}
                  onChange={(e) => setHashValue(e.target.value)}
                  className="dv-input font-mono-code h-auto min-h-[88px] w-full resize-y px-3 py-2 text-xs leading-relaxed"
                />
              </div>
            </div>
          )}

          {dataType === 'list' && (
            <div>
              <label
                htmlFor="redis-create-list-val"
                className="mb-1 block text-xs font-semibold text-fg-2"
              >
                初始列表元素 (RPUSH) *
              </label>
              <textarea
                id="redis-create-list-val"
                rows={4}
                required
                spellCheck={false}
                placeholder="输入首个写入列表的元素内容…"
                value={listValue}
                onChange={(e) => {
                  setListValue(e.target.value);
                  if (error) setError('');
                }}
                className="dv-input font-mono-code h-auto min-h-[88px] w-full resize-y px-3 py-2 text-xs leading-relaxed"
              />
            </div>
          )}

          {dataType === 'set' && (
            <div>
              <label
                htmlFor="redis-create-set-member"
                className="mb-1 block text-xs font-semibold text-fg-2"
              >
                初始集合成员 (Member) *
              </label>
              <textarea
                id="redis-create-set-member"
                rows={4}
                required
                spellCheck={false}
                placeholder="输入首个加入集合的成员…"
                value={setMember}
                onChange={(e) => {
                  setSetMember(e.target.value);
                  if (error) setError('');
                }}
                className="dv-input font-mono-code h-auto min-h-[88px] w-full resize-y px-3 py-2 text-xs leading-relaxed"
              />
            </div>
          )}

          {dataType === 'zset' && (
            <div className="space-y-3">
              <div>
                <label
                  htmlFor="redis-create-zset-score"
                  className="mb-1 block text-xs font-semibold text-fg-2"
                >
                  初始分值 (Score) *
                </label>
                <input
                  id="redis-create-zset-score"
                  type="number"
                  step="any"
                  required
                  value={zsetScore}
                  onChange={(e) => {
                    setZsetScore(e.target.value);
                    if (error) setError('');
                  }}
                  className="dv-input font-mono-code h-9 w-full px-3"
                />
              </div>
              <div>
                <label
                  htmlFor="redis-create-zset-member"
                  className="mb-1 block text-xs font-semibold text-fg-2"
                >
                  初始成员 (Member) *
                </label>
                <textarea
                  id="redis-create-zset-member"
                  rows={4}
                  required
                  spellCheck={false}
                  placeholder="输入有序集合成员值…"
                  value={zsetMember}
                  onChange={(e) => {
                    setZsetMember(e.target.value);
                    if (error) setError('');
                  }}
                  className="dv-input font-mono-code h-auto min-h-[88px] w-full resize-y px-3 py-2 text-xs leading-relaxed"
                />
              </div>
            </div>
          )}

          {error && <InlineAlert tone="error" mono={false} message={error} />}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">
          <button type="button" disabled={saving} onClick={onClose} className="dv-btn-secondary">
            取消
          </button>
          <button type="submit" disabled={saving} className="dv-btn-primary">
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            创建键
          </button>
        </div>
      </form>
    </Modal>
  );
}
