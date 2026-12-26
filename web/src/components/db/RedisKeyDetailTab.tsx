import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  Loader2,
  Maximize2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import { isAbortError } from '../../aiStream';
import { ApiError, api } from '../../api';
import { formatRedisTTL, redisTypeBadgeMeta, tryPrettyJson } from '../../redisHelpers';
import { formatCellPreview } from '../../sqlHelpers';
import type {
  ConfirmFn,
  DBCellValue,
  DBConnView,
  NotifyFn,
  RedisHashEntry,
  RedisKeyDetail,
  RedisListItem,
  RedisZSetItem,
} from '../../types';
import { copyWithNotify, errorMessage, formatBytes } from '../../utils';
import InlineAlert from '../InlineAlert';
import SearchInput from '../SearchInput';
import SegmentedControl from '../SegmentedControl';
import LatticeLoader from '../fx/LatticeLoader';
import DBCellDrawer from './DBCellDrawer';

export interface RedisKeyDetailTabProps {
  serverId: string;
  conn: DBConnView;
  db: number;
  keyName: string;
  refreshKey?: number;
  onKeyDeleted: (key: string) => void;
  onKeyRenamed: (oldKey: string, newKey: string) => void;
  onDataMutated?: () => void;
  onConfirm: ConfirmFn;
  onNotify: NotifyFn;
}

interface DrawerState {
  title: string;
  typeLabel: string;
  value: string;
  canEdit: boolean;
  target?:
    | { kind: 'hash'; field: string }
    | { kind: 'list'; index: number };
}

type InlineEditState =
  | { kind: 'hash'; oldField: string; field: string; value: string }
  | { kind: 'list'; index: number; value: string }
  | { kind: 'zset'; member: string; score: string };

const utf8Encoder = new TextEncoder();

function buildGlobPattern(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/[*?[\]]/.test(trimmed)) return trimmed;
  return `*${trimmed}*`;
}

export default function RedisKeyDetailTab({
  serverId,
  conn,
  db,
  keyName,
  refreshKey = 0,
  onKeyDeleted,
  onKeyRenamed,
  onDataMutated,
  onConfirm,
  onNotify,
}: RedisKeyDetailTabProps) {
  const [detail, setDetail] = useState<RedisKeyDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState('');

  // String 编辑与视图模式
  const [stringDraft, setStringDraft] = useState('');
  const [stringViewMode, setStringViewMode] = useState<'raw' | 'json'>('raw');

  // 顶部内联 TTL & Rename 编辑状态
  const [editingTtl, setEditingTtl] = useState(false);
  const [ttlDraft, setTtlDraft] = useState('');
  const [editingRename, setEditingRename] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');

  // 集合过滤与新增 / 内联编辑状态
  const [filterInput, setFilterInput] = useState('');
  const [appliedServerPattern, setAppliedServerPattern] = useState('');

  const [addFormOpen, setAddFormOpen] = useState(false);
  const [listPushSide, setListPushSide] = useState<'left' | 'right'>('right');
  const [addField, setAddField] = useState('');
  const [addValue, setAddValue] = useState('');
  const [addScore, setAddScore] = useState('0');

  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const [drawerState, setDrawerState] = useState<DrawerState | null>(null);

  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const targetSwitchEpochRef = useRef(0);
  const targetKey = `${serverId}\0${conn.id}\0${db}\0${keyName}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const lastLoadedTargetRef = useRef('');
  const onKeyDeletedRef = useRef(onKeyDeleted);
  onKeyDeletedRef.current = onKeyDeleted;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const fetchDetail = useCallback(
    async (opts?: {
      sameTarget?: boolean;
      memberPattern?: string;
      silentNotFound?: boolean;
    }): Promise<'ok' | 'not_found' | 'error' | 'aborted'> => {
      if (!serverId || !conn.id || !keyName) return 'aborted';
      if (abortRef.current) {
        abortRef.current.abort();
      }
      if (loadMoreAbortRef.current) {
        loadMoreAbortRef.current.abort();
        loadMoreAbortRef.current = null;
        setLoadingMore(false);
      }
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const seq = ++reqSeqRef.current;
      const capturedTarget = `${serverId}\0${conn.id}\0${db}\0${keyName}`;
      const capturedEpoch = targetSwitchEpochRef.current;

      if (!opts?.sameTarget) {
        setDetail(null);
      }
      setError('');
      setLoading(true);

      try {
        const res = await api.getRedisKeyDetail(
          serverId,
          conn.id,
          {
            db,
            key: keyName,
            ...(opts?.memberPattern ? { memberPattern: opts.memberPattern } : {}),
          },
          ctrl.signal,
        );
        if (seq !== reqSeqRef.current) return 'aborted';
        setDetail(res);
        setStringDraft(res.stringValue ?? '');
        return 'ok';
      } catch (err) {
        if (seq !== reqSeqRef.current || isAbortError(err)) return 'aborted';
        if (err instanceof ApiError && err.status === 404) {
          if (
            targetKeyRef.current !== capturedTarget ||
            targetSwitchEpochRef.current !== capturedEpoch
          ) {
            return 'aborted';
          }
          setDetail(null);
          setError('');
          if (!opts?.silentNotFound) {
            onNotifyRef.current(true, '该 Key 已清空或过期，已从列表移除');
          }
          onKeyDeletedRef.current(keyName);
          return 'not_found';
        }
        setError(errorMessage(err, '读取 Redis 键值详情失败'));
        return 'error';
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [serverId, conn.id, db, keyName],
  );

  // 组件卸载时中止在途分页加载请求
  useEffect(() => {
    return () => {
      if (loadMoreAbortRef.current) {
        loadMoreAbortRef.current.abort();
        loadMoreAbortRef.current = null;
      }
    };
  }, []);

  // 切换键或外部刷新时重置瞬态编辑面板并加载详情
  useEffect(() => {
    const sameTarget = lastLoadedTargetRef.current === targetKey;
    lastLoadedTargetRef.current = targetKey;

    if (!sameTarget) {
      targetSwitchEpochRef.current++;
      if (loadMoreAbortRef.current) {
        loadMoreAbortRef.current.abort();
        loadMoreAbortRef.current = null;
      }
      setMutating(false);
      setLoadingMore(false);
      setEditingTtl(false);
      setEditingRename(false);
      setFilterInput('');
      setAppliedServerPattern('');
      setAddFormOpen(false);
      setAddField('');
      setAddValue('');
      setAddScore('0');
      setInlineEdit(null);
      setDrawerState(null);
      setStringViewMode('raw');
    }

    void fetchDetail({
      sameTarget,
      memberPattern: sameTarget && appliedServerPattern ? appliedServerPattern : undefined,
    });

    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, refreshKey]);

  const handleLoadMore = async () => {
    if (!detail || !detail.hasMore || loadingMore || loading) return;
    if (loadMoreAbortRef.current) {
      loadMoreAbortRef.current.abort();
    }
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;
    const seq = reqSeqRef.current;
    setLoadingMore(true);
    try {
      const res = await api.getRedisKeyDetail(
        serverId,
        conn.id,
        {
          db,
          key: keyName,
          ...(appliedServerPattern ? { memberPattern: appliedServerPattern } : {}),
          memberCursor: detail.nextCursor ?? 0,
        },
        controller.signal,
      );
      if (
        targetKeyRef.current !== capturedTarget ||
        targetSwitchEpochRef.current !== capturedEpoch ||
        seq !== reqSeqRef.current
      ) {
        return;
      }

      setDetail((prev) => {
        if (!prev) return res;
        const typeLower = (prev.type || '').toLowerCase();
        if (typeLower === 'hash') {
          const seen = new Set((prev.hashEntries ?? []).map((e) => e.field));
          const merged: RedisHashEntry[] = [...(prev.hashEntries ?? [])];
          for (const item of res.hashEntries ?? []) {
            if (!seen.has(item.field)) {
              seen.add(item.field);
              merged.push(item);
            }
          }
          return {
            ...prev,
            ttlSec: res.ttlSec,
            length: res.length,
            hashEntries: merged,
            nextCursor: res.nextCursor,
            hasMore: res.hasMore,
            durationMs: res.durationMs,
          };
        }
        if (typeLower === 'list') {
          const seen = new Set((prev.listItems ?? []).map((e) => e.index));
          const merged: RedisListItem[] = [...(prev.listItems ?? [])];
          for (const item of res.listItems ?? []) {
            if (!seen.has(item.index)) {
              seen.add(item.index);
              merged.push(item);
            }
          }
          return {
            ...prev,
            ttlSec: res.ttlSec,
            length: res.length,
            listItems: merged,
            nextCursor: res.nextCursor,
            hasMore: res.hasMore,
            durationMs: res.durationMs,
          };
        }
        if (typeLower === 'set') {
          const seen = new Set(prev.setMembers ?? []);
          const merged = [...(prev.setMembers ?? [])];
          for (const item of res.setMembers ?? []) {
            if (!seen.has(item)) {
              seen.add(item);
              merged.push(item);
            }
          }
          return {
            ...prev,
            ttlSec: res.ttlSec,
            length: res.length,
            setMembers: merged,
            nextCursor: res.nextCursor,
            hasMore: res.hasMore,
            durationMs: res.durationMs,
          };
        }
        if (typeLower === 'zset') {
          const seen = new Set((prev.zsetItems ?? []).map((e) => e.member));
          const merged: RedisZSetItem[] = [...(prev.zsetItems ?? [])];
          for (const item of res.zsetItems ?? []) {
            if (!seen.has(item.member)) {
              seen.add(item.member);
              merged.push(item);
            }
          }
          return {
            ...prev,
            ttlSec: res.ttlSec,
            length: res.length,
            zsetItems: merged,
            nextCursor: res.nextCursor,
            hasMore: res.hasMore,
            durationMs: res.durationMs,
          };
        }
        return res;
      });
    } catch (err) {
      if (isAbortError(err)) return;
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch &&
        seq === reqSeqRef.current
      ) {
        onNotify(false, errorMessage(err, '加载更多成员失败'));
      }
    } finally {
      if (loadMoreAbortRef.current === controller) {
        loadMoreAbortRef.current = null;
      }
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch &&
        seq === reqSeqRef.current
      ) {
        setLoadingMore(false);
      }
    }
  };

  const handleApplyServerFilter = (rawPattern: string) => {
    const glob = buildGlobPattern(rawPattern) ?? '';
    setAppliedServerPattern(glob);
    void fetchDetail({ sameTarget: true, memberPattern: glob || undefined });
  };

  const handleSaveTtl = async () => {
    if (conn.readOnly || mutating) return;
    const trimmed = ttlDraft.trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isInteger(parsed) || (parsed !== -1 && parsed < 1)) {
      onNotify(false, 'TTL 须为正整数秒，或填 -1 设为永不过期');
      return;
    }
    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;
    setMutating(true);
    try {
      await api.updateRedisKeyTTL(serverId, conn.id, {
        db,
        key: keyName,
        ttlSec: parsed,
      });
      if (
        targetKeyRef.current !== capturedTarget ||
        targetSwitchEpochRef.current !== capturedEpoch
      ) {
        return;
      }
      setEditingTtl(false);
      onNotify(true, parsed === -1 ? '已移除过期时间（永不过期）' : `已更新 TTL 为 ${parsed} 秒`);
      onDataMutated?.();
      await fetchDetail({
        sameTarget: true,
        memberPattern: appliedServerPattern || undefined,
      });
    } catch (err) {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        onNotify(false, errorMessage(err, '修改 TTL 失败'));
      }
    } finally {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        setMutating(false);
      }
    }
  };

  const handleSaveRename = async () => {
    if (conn.readOnly || mutating) return;
    const nextKey = renameDraft.trim();
    if (!nextKey) {
      onNotify(false, '新键名不能为空');
      return;
    }
    if (nextKey === keyName) {
      setEditingRename(false);
      return;
    }
    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;
    setMutating(true);
    try {
      await api.renameRedisKey(serverId, conn.id, {
        db,
        oldKey: keyName,
        newKey: nextKey,
      });
      if (
        targetKeyRef.current !== capturedTarget ||
        targetSwitchEpochRef.current !== capturedEpoch
      ) {
        return;
      }
      setEditingRename(false);
      onNotify(true, `已重命名为「${nextKey}」`);
      onKeyRenamed(keyName, nextKey);
      onDataMutated?.();
    } catch (err) {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        onNotify(false, errorMessage(err, '重命名键失败'));
      }
    } finally {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        setMutating(false);
      }
    }
  };

  const handleDeleteKey = async () => {
    if (conn.readOnly || mutating) return;
    const ok = await onConfirm(
      '删除 Redis 键',
      `确定删除 db${db} 中的键「${keyName}」吗？此操作不可恢复。`,
      { confirmLabel: '确认删除', danger: true },
    );
    if (!ok) return;
    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;
    setMutating(true);
    try {
      await api.deleteRedisKeys(serverId, conn.id, { db, keys: [keyName] });
      if (
        targetKeyRef.current !== capturedTarget ||
        targetSwitchEpochRef.current !== capturedEpoch
      ) {
        return;
      }
      onNotify(true, `已删除键「${keyName}」`);
      onKeyDeleted(keyName);
      onDataMutated?.();
    } catch (err) {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        onNotify(false, errorMessage(err, '删除键失败'));
      }
    } finally {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        setMutating(false);
      }
    }
  };

  const handleSaveString = useCallback(async () => {
    if (conn.readOnly || mutating || !detail || detail.truncated) return;
    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;
    setMutating(true);
    try {
      await api.setRedisKey(serverId, conn.id, {
        db,
        key: keyName,
        type: 'string',
        action: 'set',
        value: stringDraft,
        keepTTL: true,
      });
      if (
        targetKeyRef.current !== capturedTarget ||
        targetSwitchEpochRef.current !== capturedEpoch
      ) {
        return;
      }
      onNotify(true, `已保存键「${keyName}」的值`);
      onDataMutated?.();
      await fetchDetail({ sameTarget: true });
    } catch (err) {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        onNotify(false, errorMessage(err, '保存 String 值失败'));
      }
    } finally {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        setMutating(false);
      }
    }
  }, [
    conn.readOnly,
    conn.id,
    mutating,
    detail,
    targetKey,
    serverId,
    db,
    keyName,
    stringDraft,
    onNotify,
    onDataMutated,
    fetchDetail,
  ]);

  const handleAddCollectionItem = async () => {
    if (conn.readOnly || mutating || !detail) return;
    const typeLower = detail.type.toLowerCase();
    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;

    if (typeLower === 'hash') {
      if (!addField.trim()) {
        onNotify(false, '请填写字段名 (Field)');
        return;
      }
      setMutating(true);
      try {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'hash',
          action: 'add',
          field: addField,
          value: addValue,
        });
        if (
          targetKeyRef.current !== capturedTarget ||
          targetSwitchEpochRef.current !== capturedEpoch
        ) {
          return;
        }
        setAddField('');
        setAddValue('');
        setAddFormOpen(false);
        onNotify(true, `已添加字段「${addField}」`);
        onDataMutated?.();
        await fetchDetail({
          sameTarget: true,
          memberPattern: appliedServerPattern || undefined,
        });
      } catch (err) {
        if (
          targetKeyRef.current === capturedTarget &&
          targetSwitchEpochRef.current === capturedEpoch
        ) {
          onNotify(false, errorMessage(err, '新增 Hash 字段失败'));
        }
      } finally {
        if (
          targetKeyRef.current === capturedTarget &&
          targetSwitchEpochRef.current === capturedEpoch
        ) {
          setMutating(false);
        }
      }
      return;
    }

    if (typeLower === 'list') {
      if (!addValue) {
        onNotify(false, '请填写要写入的列表元素');
        return;
      }
      setMutating(true);
      try {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'list',
          action: 'add',
          value: addValue,
          pushSide: listPushSide,
        });
        if (
          targetKeyRef.current !== capturedTarget ||
          targetSwitchEpochRef.current !== capturedEpoch
        ) {
          return;
        }
        setAddValue('');
        setAddFormOpen(false);
        onNotify(
          true,
          listPushSide === 'left' ? '已从头部插入列表元素 (LPUSH)' : '已从尾部追加列表元素 (RPUSH)',
        );
        onDataMutated?.();
        await fetchDetail({ sameTarget: true });
      } catch (err) {
        if (
          targetKeyRef.current === capturedTarget &&
          targetSwitchEpochRef.current === capturedEpoch
        ) {
          onNotify(false, errorMessage(err, '写入列表元素失败'));
        }
      } finally {
        if (
          targetKeyRef.current === capturedTarget &&
          targetSwitchEpochRef.current === capturedEpoch
        ) {
          setMutating(false);
        }
      }
      return;
    }

    if (typeLower === 'set') {
      if (!addValue) {
        onNotify(false, '请填写要添加的集合成员');
        return;
      }
      setMutating(true);
      try {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'set',
          action: 'add',
          value: addValue,
        });
        if (
          targetKeyRef.current !== capturedTarget ||
          targetSwitchEpochRef.current !== capturedEpoch
        ) {
          return;
        }
        setAddValue('');
        setAddFormOpen(false);
        onNotify(true, '已添加集合成员');
        onDataMutated?.();
        await fetchDetail({
          sameTarget: true,
          memberPattern: appliedServerPattern || undefined,
        });
      } catch (err) {
        if (
          targetKeyRef.current === capturedTarget &&
          targetSwitchEpochRef.current === capturedEpoch
        ) {
          onNotify(false, errorMessage(err, '添加集合成员失败'));
        }
      } finally {
        if (
          targetKeyRef.current === capturedTarget &&
          targetSwitchEpochRef.current === capturedEpoch
        ) {
          setMutating(false);
        }
      }
      return;
    }

    if (typeLower === 'zset') {
      const score = Number(addScore.trim());
      if (!Number.isFinite(score)) {
        onNotify(false, '请填写合法的数字分值 (Score)');
        return;
      }
      if (!addValue) {
        onNotify(false, '请填写要添加的成员 (Member)');
        return;
      }
      setMutating(true);
      try {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'zset',
          action: 'add',
          score,
          value: addValue,
        });
        if (
          targetKeyRef.current !== capturedTarget ||
          targetSwitchEpochRef.current !== capturedEpoch
        ) {
          return;
        }
        setAddValue('');
        setAddScore('0');
        setAddFormOpen(false);
        onNotify(true, '已添加有序集合成员');
        onDataMutated?.();
        await fetchDetail({
          sameTarget: true,
          memberPattern: appliedServerPattern || undefined,
        });
      } catch (err) {
        if (
          targetKeyRef.current === capturedTarget &&
          targetSwitchEpochRef.current === capturedEpoch
        ) {
          onNotify(false, errorMessage(err, '添加有序集合成员失败'));
        }
      } finally {
        if (
          targetKeyRef.current === capturedTarget &&
          targetSwitchEpochRef.current === capturedEpoch
        ) {
          setMutating(false);
        }
      }
    }
  };

  const handleSaveInlineEdit = async () => {
    if (conn.readOnly || mutating || !inlineEdit) return;
    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;
    setMutating(true);
    try {
      if (inlineEdit.kind === 'hash') {
        if (!inlineEdit.field.trim()) {
          onNotify(false, '字段名不能为空');
          setMutating(false);
          return;
        }
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'hash',
          action: 'update',
          field: inlineEdit.field,
          ...(inlineEdit.field !== inlineEdit.oldField ? { oldField: inlineEdit.oldField } : {}),
          value: inlineEdit.value,
        });
        if (
          targetKeyRef.current !== capturedTarget ||
          targetSwitchEpochRef.current !== capturedEpoch
        ) {
          return;
        }
        onNotify(true, `已更新字段「${inlineEdit.field}」`);
      } else if (inlineEdit.kind === 'list') {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'list',
          action: 'update',
          index: inlineEdit.index,
          value: inlineEdit.value,
        });
        if (
          targetKeyRef.current !== capturedTarget ||
          targetSwitchEpochRef.current !== capturedEpoch
        ) {
          return;
        }
        onNotify(true, `已更新索引 #${inlineEdit.index} 的元素`);
      } else {
        const nextScore = Number(inlineEdit.score.trim());
        if (!Number.isFinite(nextScore)) {
          onNotify(false, '请填写合法的数字分值 (Score)');
          setMutating(false);
          return;
        }
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'zset',
          action: 'update',
          value: inlineEdit.member,
          score: nextScore,
        });
        if (
          targetKeyRef.current !== capturedTarget ||
          targetSwitchEpochRef.current !== capturedEpoch
        ) {
          return;
        }
        onNotify(true, '已更新成员分值');
      }
      setInlineEdit(null);
      onDataMutated?.();
      await fetchDetail({
        sameTarget: true,
        memberPattern: appliedServerPattern || undefined,
      });
    } catch (err) {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        onNotify(false, errorMessage(err, '保存修改失败'));
      }
    } finally {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        setMutating(false);
      }
    }
  };

  const handleRemoveCollectionItem = async (
    item:
      | { kind: 'hash'; field: string }
      | { kind: 'list'; index: number; value: string }
      | { kind: 'set'; value: string }
      | { kind: 'zset'; member: string },
  ) => {
    if (conn.readOnly || mutating) return;
    const desc =
      item.kind === 'hash'
        ? `字段「${item.field}」`
        : item.kind === 'list'
          ? `索引 #${item.index} 的列表元素`
          : item.kind === 'set'
            ? `集合成员「${item.value.slice(0, 60)}」`
            : `有序集合成员「${item.member.slice(0, 60)}」`;
    const ok = await onConfirm('移除成员确认', `确定从键「${keyName}」中移除${desc}吗？`, {
      confirmLabel: '确认移除',
      danger: true,
    });
    if (!ok) return;

    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;
    setMutating(true);
    try {
      if (item.kind === 'hash') {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'hash',
          action: 'remove',
          field: item.field,
        });
      } else if (item.kind === 'list') {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'list',
          action: 'remove',
          index: item.index,
          value: item.value,
        });
      } else if (item.kind === 'set') {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'set',
          action: 'remove',
          value: item.value,
        });
      } else {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'zset',
          action: 'remove',
          value: item.member,
        });
      }
      if (
        targetKeyRef.current !== capturedTarget ||
        targetSwitchEpochRef.current !== capturedEpoch
      ) {
        return;
      }
      onDataMutated?.();
      const status = await fetchDetail({
        sameTarget: true,
        memberPattern: appliedServerPattern || undefined,
        silentNotFound: true,
      });
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        if (status === 'not_found') {
          onNotify(true, `已移除${desc}，该 Key 已清空并从列表移除`);
        } else if (status !== 'aborted') {
          onNotify(true, `已移除${desc}`);
        }
      }
    } catch (err) {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        onNotify(false, errorMessage(err, '移除成员失败'));
      }
    } finally {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        setMutating(false);
      }
    }
  };

  const handleDrawerApply = async (nextVal: DBCellValue) => {
    if (!drawerState || !drawerState.canEdit || !drawerState.target || conn.readOnly) return;
    if (mutating) {
      onNotify(false, '当前有操作正在执行，请稍候重试');
      throw new Error('mutation_in_progress');
    }
    const strVal = nextVal === null || nextVal === undefined ? '' : String(nextVal);
    const capturedTarget = targetKey;
    const capturedEpoch = targetSwitchEpochRef.current;
    const target = drawerState.target;
    setMutating(true);
    try {
      if (target.kind === 'hash') {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'hash',
          action: 'update',
          field: target.field,
          value: strVal,
        });
      } else {
        await api.setRedisKey(serverId, conn.id, {
          db,
          key: keyName,
          type: 'list',
          action: 'update',
          index: target.index,
          value: strVal,
        });
      }
      if (
        targetKeyRef.current !== capturedTarget ||
        targetSwitchEpochRef.current !== capturedEpoch
      ) {
        return;
      }
      onNotify(
        true,
        target.kind === 'hash'
          ? `已更新字段「${target.field}」`
          : `已更新索引 #${target.index} 的元素`,
      );
      onDataMutated?.();
      await fetchDetail({
        sameTarget: true,
        memberPattern: appliedServerPattern || undefined,
      });
    } catch (err) {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        onNotify(false, errorMessage(err, '更新值失败'));
        throw err;
      }
    } finally {
      if (
        targetKeyRef.current === capturedTarget &&
        targetSwitchEpochRef.current === capturedEpoch
      ) {
        setMutating(false);
      }
    }
  };

  const keyType = (detail?.type ?? '').toLowerCase();
  const badge = redisTypeBadgeMeta(detail?.type ?? '');

  const stringOriginal = detail?.stringValue ?? '';
  const stringDirty = keyType === 'string' && !detail?.truncated && stringDraft !== stringOriginal;
  const prettyJson = useMemo(
    () => (keyType === 'string' ? tryPrettyJson(stringDraft) : null),
    [keyType, stringDraft],
  );
  const effectiveStringMode: 'raw' | 'json' =
    prettyJson !== null ? stringViewMode : 'raw';
  const stringByteLen = useMemo(
    () => (keyType === 'string' ? utf8Encoder.encode(stringDraft).length : 0),
    [keyType, stringDraft],
  );

  // 客户端即时过滤（无通配符时按大小写不敏感子串实时过滤已加载项）
  const localFilterLower = filterInput.trim().toLowerCase();
  const hasWildcard = /[*?[\]]/.test(localFilterLower);

  const visibleHashEntries = useMemo<RedisHashEntry[]>(() => {
    const list = detail?.hashEntries ?? [];
    if (!localFilterLower || hasWildcard) return list;
    return list.filter(
      (e) =>
        e.field.toLowerCase().includes(localFilterLower) ||
        e.value.toLowerCase().includes(localFilterLower),
    );
  }, [detail?.hashEntries, localFilterLower, hasWildcard]);

  const visibleSetMembers = useMemo<string[]>(() => {
    const list = detail?.setMembers ?? [];
    if (!localFilterLower || hasWildcard) return list;
    return list.filter((m) => m.toLowerCase().includes(localFilterLower));
  }, [detail?.setMembers, localFilterLower, hasWildcard]);

  const visibleZSetItems = useMemo<RedisZSetItem[]>(() => {
    const list = detail?.zsetItems ?? [];
    if (!localFilterLower || hasWildcard) return list;
    return list.filter(
      (item) =>
        item.member.toLowerCase().includes(localFilterLower) ||
        String(item.score).includes(localFilterLower),
    );
  }, [detail?.zsetItems, localFilterLower, hasWildcard]);

  const loadedCount =
    keyType === 'hash'
      ? (detail?.hashEntries?.length ?? 0)
      : keyType === 'list'
        ? (detail?.listItems?.length ?? 0)
        : keyType === 'set'
          ? (detail?.setMembers?.length ?? 0)
          : keyType === 'zset'
            ? (detail?.zsetItems?.length ?? 0)
            : 0;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {/* 1. 顶部键元信息与操作工具栏（严格 40px 高度，内部控件统一 28px / h-7） */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={`font-mono-code shrink-0 rounded-sm border px-1.5 py-0.5 text-caption font-semibold uppercase ${badge.badgeClass}`}
          >
            {badge.label}
          </span>
          <span
            title={keyName}
            className="font-mono-code min-w-0 truncate text-xs font-semibold text-fg select-text"
          >
            {keyName}
          </span>
          <button
            type="button"
            aria-label="复制键名"
            title="复制完整键名"
            onClick={() => void copyWithNotify(keyName, '已复制键名', onNotify)}
            className="dv-btn-secondary h-7 w-7 shrink-0 px-0"
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {editingTtl && !conn.readOnly ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                aria-label="新 TTL 秒数"
                value={ttlDraft}
                disabled={mutating}
                onChange={(e) => setTtlDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSaveTtl();
                  } else if (e.key === 'Escape') {
                    setEditingTtl(false);
                  }
                }}
                placeholder="-1 永不过期"
                className="dv-input font-mono-code h-7 w-28 px-2 text-xs"
              />
              <button
                type="button"
                disabled={mutating}
                onClick={() => void handleSaveTtl()}
                className="dv-btn-tint h-7 px-2 text-xs"
              >
                <Check className="h-3.5 w-3.5" />
                应用
              </button>
              <button
                type="button"
                disabled={mutating}
                aria-label="取消修改 TTL"
                onClick={() => setEditingTtl(false)}
                className="dv-btn-secondary h-7 w-7 px-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={conn.readOnly || !detail || mutating}
              title={
                conn.readOnly
                  ? '只读保护中，解锁后可修改 TTL'
                  : '点击修改过期时间（TTL 秒数，-1 为永不过期）'
              }
              onClick={() => {
                if (!detail || conn.readOnly) return;
                setTtlDraft(String(detail.ttlSec));
                setEditingTtl(true);
              }}
              className="dv-btn-secondary h-7 gap-1 px-2.5 text-xs"
            >
              <Clock className="h-3 w-3 text-accent-fg" />
              <span className="text-fg-3">TTL</span>
              <span
                className={
                  detail && detail.ttlSec >= 0
                    ? 'font-mono-code font-semibold text-fg'
                    : 'font-medium text-fg-2'
                }
              >
                {detail ? formatRedisTTL(detail.ttlSec) : '—'}
              </span>
            </button>
          )}

          {!conn.readOnly && (
            <button
              type="button"
              disabled={!detail || mutating}
              aria-label="重命名键"
              title="重命名该键 (RENAMENX)"
              onClick={() => {
                setRenameDraft(keyName);
                setEditingRename((v) => !v);
              }}
              className={
                editingRename
                  ? 'dv-btn-tint h-7 w-7 px-0'
                  : 'dv-btn-secondary h-7 w-7 px-0'
              }
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}

          {!conn.readOnly && (
            <button
              type="button"
              disabled={!detail || mutating}
              aria-label="删除键"
              title="删除该键"
              onClick={() => void handleDeleteKey()}
              className="dv-btn-danger h-7 w-7 px-0"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            type="button"
            disabled={loading}
            aria-label="刷新键值详情"
            title="重新读取该键值"
            onClick={() =>
              void fetchDetail({
                sameTarget: true,
                memberPattern: appliedServerPattern || undefined,
              })
            }
            className="dv-btn-secondary h-7 w-7 px-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-accent-fg ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* 可展开内联重命名栏（不撑破顶部 40px 工具栏） */}
      {editingRename && !conn.readOnly && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-bg px-3.5 py-2">
          <span className="shrink-0 text-xs font-semibold text-fg-2">重命名为</span>
          <input
            type="text"
            aria-label="新的 Redis 键名"
            value={renameDraft}
            disabled={mutating}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSaveRename();
              } else if (e.key === 'Escape') {
                setEditingRename(false);
              }
            }}
            className="dv-input font-mono-code h-7 flex-1 px-2.5 text-xs"
          />
          <button
            type="button"
            disabled={mutating || !renameDraft.trim()}
            onClick={() => void handleSaveRename()}
            className="dv-btn-tint h-7 px-2.5 text-xs"
          >
            {mutating && <Loader2 className="h-3 w-3 animate-spin" />}
            确认重命名
          </button>
          <button
            type="button"
            disabled={mutating}
            onClick={() => setEditingRename(false)}
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            取消
          </button>
        </div>
      )}

      {/* 2. 主体内容区 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {error && (
          <div className="shrink-0 border-b border-danger-border bg-surface px-4 py-2.5">
            <InlineAlert tone="error" mono={false} message={error} />
          </div>
        )}

        {loading && !detail ? (
          <div className="flex flex-1 items-center justify-center gap-2.5 text-xs text-fg-3">
            <LatticeLoader />
            <span>正在读取键值内容…</span>
          </div>
        ) : !detail ? (
          <div className="flex flex-1 items-center justify-center bg-surface-2 text-xs text-fg-3">
            未获取到键详情，请点击右上角刷新重试
          </div>
        ) : keyType === 'string' ? (
          /* ================= STRING ================= */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-3.5">
              <div className="flex min-w-0 items-center gap-2 text-xs">
                {prettyJson !== null ? (
                  <SegmentedControl<'raw' | 'json'>
                    ariaLabel="String 展示模式"
                    size="xs"
                    value={effectiveStringMode}
                    options={[
                      { value: 'raw', label: '原文' },
                      { value: 'json', label: 'JSON' },
                    ]}
                    onChange={setStringViewMode}
                  />
                ) : (
                  <span className="font-semibold text-fg-2">字符串内容</span>
                )}
                <span className="text-xs text-fg-3">
                  <span className="font-mono-code">{formatBytes(stringByteLen)}</span>
                  {' · '}
                  <span className="font-mono-code">{stringDraft.length.toLocaleString()}</span> 字符
                </span>
                {stringDirty && (
                  <span className="rounded bg-warning-soft px-1.5 py-0.5 text-caption font-semibold text-warning-fg">
                    未保存
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    void copyWithNotify(
                      effectiveStringMode === 'json' && prettyJson !== null
                        ? prettyJson
                        : stringDraft,
                      '已复制键值内容',
                      onNotify,
                    )
                  }
                  className="dv-btn-secondary h-7 px-2.5 text-xs"
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制
                </button>

                {!conn.readOnly && stringDirty && !detail.truncated && (
                  <>
                    <button
                      type="button"
                      disabled={mutating}
                      onClick={() => setStringDraft(stringOriginal)}
                      className="dv-btn-secondary h-7 px-2.5 text-xs"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      还原
                    </button>
                    <button
                      type="button"
                      disabled={mutating}
                      onClick={() => void handleSaveString()}
                      className="dv-btn-primary h-7 px-3 text-xs"
                    >
                      {mutating ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Save className="h-3.5 w-3.5" />
                      )}
                      保存修改
                    </button>
                  </>
                )}
              </div>
            </div>

            {detail.truncated && (
              <div className="flex shrink-0 items-center gap-2 border-b border-warning-border bg-warning-soft px-4 py-2 text-xs text-warning-fg">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning-fg" />
                <span>
                  该键值体积超过安全预览上限（已截断展示），为防止误覆盖数据已自动锁定为只读预览。
                </span>
              </div>
            )}

            <textarea
              aria-label="Redis String 值编辑器"
              spellCheck={false}
              readOnly={conn.readOnly || Boolean(detail.truncated) || effectiveStringMode === 'json'}
              value={
                effectiveStringMode === 'json' && prettyJson !== null ? prettyJson : stringDraft
              }
              onChange={(e) => {
                if (effectiveStringMode === 'raw') {
                  setStringDraft(e.target.value);
                }
              }}
              onKeyDown={(e) => {
                if (
                  !conn.readOnly &&
                  !detail.truncated &&
                  effectiveStringMode === 'raw' &&
                  (e.ctrlKey || e.metaKey) &&
                  e.key.toLowerCase() === 's'
                ) {
                  e.preventDefault();
                  if (stringDirty) void handleSaveString();
                }
              }}
              placeholder={conn.readOnly ? '（空字符串）' : '输入字符串内容（Ctrl+S 保存修改）…'}
              className="font-mono-code min-h-0 flex-1 w-full resize-none border-0 bg-surface px-4 py-3 text-xs leading-relaxed text-fg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/25"
            />
          </div>
        ) : keyType === 'hash' ? (
          /* ================= HASH ================= */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-3.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-xs font-semibold text-fg">
                  字段 ({detail.length})
                </span>
                <div
                  className="w-56"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      handleApplyServerFilter(filterInput);
                    }
                  }}
                >
                  <SearchInput
                    compact
                    value={filterInput}
                    onChange={(v) => {
                      setFilterInput(v);
                      if (v === '' && appliedServerPattern) {
                        handleApplyServerFilter('');
                      }
                    }}
                    placeholder="过滤字段或值（回车远端匹配）"
                    ariaLabel="过滤 Hash 字段"
                  />
                </div>
                {(detail.hasMore || appliedServerPattern) && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => handleApplyServerFilter(filterInput)}
                    className="dv-btn-secondary h-7 px-2 text-xs"
                  >
                    匹配
                  </button>
                )}
              </div>

              {!conn.readOnly && (
                <button
                  type="button"
                  onClick={() => {
                    setInlineEdit(null);
                    setAddFormOpen((v) => !v);
                  }}
                  className={
                    addFormOpen ? 'dv-btn-tint h-7 px-2.5 text-xs' : 'dv-btn-primary h-7 px-2.5 text-xs'
                  }
                >
                  <Plus className="h-3.5 w-3.5" />
                  新增字段
                </button>
              )}
            </div>

            {addFormOpen && !conn.readOnly && (
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-bg px-3.5 py-2">
                <input
                  type="text"
                  aria-label="新字段名"
                  placeholder="Field 字段名"
                  value={addField}
                  disabled={mutating}
                  onChange={(e) => setAddField(e.target.value)}
                  className="dv-input font-mono-code h-7 w-44 px-2.5 text-xs"
                />
                <input
                  type="text"
                  aria-label="新字段值"
                  placeholder="Value 字段值"
                  value={addValue}
                  disabled={mutating}
                  onChange={(e) => setAddValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAddCollectionItem();
                    }
                  }}
                  className="dv-input font-mono-code h-7 min-w-[200px] flex-1 px-2.5 text-xs"
                />
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => void handleAddCollectionItem()}
                  className="dv-btn-primary h-7 px-2.5 text-xs"
                >
                  {mutating && <Loader2 className="h-3 w-3 animate-spin" />}
                  保存
                </button>
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => setAddFormOpen(false)}
                  className="dv-btn-secondary h-7 px-2.5 text-xs"
                >
                  取消
                </button>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-auto bg-surface">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-line bg-surface-2 text-xs font-semibold text-fg-3">
                  <tr>
                    <th className="w-[28%] border-r border-line px-3.5 py-2">Field</th>
                    <th className="border-r border-line px-3.5 py-2">Value</th>
                    <th className="w-28 px-3 py-2 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {visibleHashEntries.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-12 text-center text-xs text-fg-3">
                        暂无匹配的字段
                      </td>
                    </tr>
                  ) : (
                    visibleHashEntries.map((entry) => {
                      const isEditing =
                        inlineEdit?.kind === 'hash' && inlineEdit.oldField === entry.field;
                      const preview = formatCellPreview(entry.value, 120);
                      const openDrawer = () =>
                        setDrawerState({
                          title: entry.field,
                          typeLabel: 'HASH FIELD',
                          value: entry.value,
                          canEdit: !conn.readOnly,
                          target: { kind: 'hash', field: entry.field },
                        });

                      return (
                        <tr key={entry.field} className="hover:bg-surface-2">
                          <td className="border-r border-line px-3.5 py-1.5 align-middle">
                            {isEditing ? (
                              <input
                                type="text"
                                value={inlineEdit.field}
                                disabled={mutating}
                                onChange={(e) =>
                                  setInlineEdit({ ...inlineEdit, field: e.target.value })
                                }
                                className="dv-input font-mono-code h-7 w-full px-2 text-xs"
                              />
                            ) : (
                              <span
                                title={entry.field}
                                className="font-mono-code block truncate font-semibold text-fg select-text"
                              >
                                {entry.field}
                              </span>
                            )}
                          </td>
                          <td
                            onDoubleClick={isEditing ? undefined : openDrawer}
                            className="border-r border-line px-3.5 py-1.5 align-middle"
                          >
                            {isEditing ? (
                              <input
                                type="text"
                                value={inlineEdit.value}
                                disabled={mutating}
                                onChange={(e) =>
                                  setInlineEdit({ ...inlineEdit, value: e.target.value })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    void handleSaveInlineEdit();
                                  } else if (e.key === 'Escape') {
                                    setInlineEdit(null);
                                  }
                                }}
                                className="dv-input font-mono-code h-7 w-full px-2 text-xs"
                              />
                            ) : (
                              <div className="group/cell flex items-center justify-between gap-2">
                                <span className="font-mono-code flex min-w-0 items-center gap-1.5 truncate text-fg select-text">
                                  {preview.isJson && (
                                    <span className="shrink-0 rounded bg-accent-soft px-1 py-0.5 text-caption font-semibold text-accent-fg">
                                      JSON
                                    </span>
                                  )}
                                  <span title={entry.value} className="truncate">
                                    {preview.text || '（空字符串）'}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  aria-label={`展开查看 ${entry.field} 完整值`}
                                  title="查看完整内容 / JSON 格式化"
                                  onClick={openDrawer}
                                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-3 opacity-0 transition group-hover/cell:opacity-100 focus-visible:opacity-100 hover:bg-surface hover:text-accent-fg"
                                >
                                  <Maximize2 className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-1.5 text-right align-middle">
                            {isEditing ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={mutating}
                                  onClick={() => void handleSaveInlineEdit()}
                                  className="dv-btn-tint h-6 px-2 text-xs"
                                >
                                  保存
                                </button>
                                <button
                                  type="button"
                                  disabled={mutating}
                                  onClick={() => setInlineEdit(null)}
                                  className="dv-btn-secondary h-6 px-2 text-xs"
                                >
                                  取消
                                </button>
                              </div>
                            ) : (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  aria-label={`复制字段 ${entry.field} 值`}
                                  title="复制值"
                                  onClick={() =>
                                    void copyWithNotify(
                                      entry.value,
                                      `已复制字段「${entry.field}」的值`,
                                      onNotify,
                                    )
                                  }
                                  className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-sunken hover:text-accent-fg"
                                >
                                  <Copy className="h-3.5 w-3.5" />
                                </button>
                                {!conn.readOnly && (
                                  <>
                                    <button
                                      type="button"
                                      aria-label={`编辑字段 ${entry.field}`}
                                      title="编辑"
                                      onClick={() =>
                                        setInlineEdit({
                                          kind: 'hash',
                                          oldField: entry.field,
                                          field: entry.field,
                                          value: entry.value,
                                        })
                                      }
                                      className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-sunken hover:text-accent-fg"
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={`删除字段 ${entry.field}`}
                                      title="删除"
                                      onClick={() =>
                                        void handleRemoveCollectionItem({
                                          kind: 'hash',
                                          field: entry.field,
                                        })
                                      }
                                      className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>

              {detail.hasMore && (
                <div className="flex justify-center border-t border-line bg-surface-2 py-2.5">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                    className="dv-btn-secondary h-7 px-3 text-xs"
                  >
                    {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    加载更多
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : keyType === 'list' ? (
          /* ================= LIST ================= */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-3.5">
              <span className="text-xs font-semibold text-fg">
                列表元素 ({detail.length})
              </span>

              {!conn.readOnly && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setInlineEdit(null);
                      setListPushSide('left');
                      setAddFormOpen((v) => !(v && listPushSide === 'left'));
                    }}
                    className={
                      addFormOpen && listPushSide === 'left'
                        ? 'dv-btn-tint h-7 px-2.5 text-xs'
                        : 'dv-btn-secondary h-7 px-2.5 text-xs'
                    }
                  >
                    <Plus className="h-3.5 w-3.5" />
                    头部插入 (LPUSH)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setInlineEdit(null);
                      setListPushSide('right');
                      setAddFormOpen((v) => !(v && listPushSide === 'right'));
                    }}
                    className={
                      addFormOpen && listPushSide === 'right'
                        ? 'dv-btn-tint h-7 px-2.5 text-xs'
                        : addFormOpen
                          ? 'dv-btn-secondary h-7 px-2.5 text-xs'
                          : 'dv-btn-primary h-7 px-2.5 text-xs'
                    }
                  >
                    <Plus className="h-3.5 w-3.5" />
                    追加元素 (RPUSH)
                  </button>
                </div>
              )}
            </div>

            {addFormOpen && !conn.readOnly && (
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-bg px-3.5 py-2">
                <span className="font-mono-code shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-xs font-semibold text-accent-fg">
                  {listPushSide === 'left' ? 'LPUSH' : 'RPUSH'}
                </span>
                <input
                  type="text"
                  aria-label="新增列表元素值"
                  placeholder="输入要写入的列表元素内容"
                  value={addValue}
                  disabled={mutating}
                  onChange={(e) => setAddValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAddCollectionItem();
                    }
                  }}
                  className="dv-input font-mono-code h-7 min-w-[220px] flex-1 px-2.5 text-xs"
                />
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => void handleAddCollectionItem()}
                  className="dv-btn-primary h-7 px-2.5 text-xs"
                >
                  {mutating && <Loader2 className="h-3 w-3 animate-spin" />}
                  写入
                </button>
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => setAddFormOpen(false)}
                  className="dv-btn-secondary h-7 px-2.5 text-xs"
                >
                  取消
                </button>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-auto bg-surface">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-line bg-surface-2 text-xs font-semibold text-fg-3">
                  <tr>
                    <th className="w-16 border-r border-line px-3 py-2 text-center">#</th>
                    <th className="border-r border-line px-3.5 py-2">Value</th>
                    <th className="w-28 px-3 py-2 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {(detail.listItems ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-12 text-center text-xs text-fg-3">
                        列表为空
                      </td>
                    </tr>
                  ) : (
                    (detail.listItems ?? []).map((item) => {
                      const isEditing =
                        inlineEdit?.kind === 'list' && inlineEdit.index === item.index;
                      const preview = formatCellPreview(item.value, 140);
                      const openDrawer = () =>
                        setDrawerState({
                          title: `索引 #${item.index}`,
                          typeLabel: 'LIST ITEM',
                          value: item.value,
                          canEdit: !conn.readOnly,
                          target: { kind: 'list', index: item.index },
                        });

                      return (
                        <tr key={item.index} className="hover:bg-surface-2">
                          <td className="font-mono-code tabular-nums border-r border-line bg-surface-2 px-3 py-1.5 text-center text-xs text-fg-3">
                            {item.index}
                          </td>
                          <td
                            onDoubleClick={isEditing ? undefined : openDrawer}
                            className="border-r border-line px-3.5 py-1.5 align-middle"
                          >
                            {isEditing ? (
                              <input
                                type="text"
                                value={inlineEdit.value}
                                disabled={mutating}
                                onChange={(e) =>
                                  setInlineEdit({ ...inlineEdit, value: e.target.value })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    void handleSaveInlineEdit();
                                  } else if (e.key === 'Escape') {
                                    setInlineEdit(null);
                                  }
                                }}
                                className="dv-input font-mono-code h-7 w-full px-2 text-xs"
                              />
                            ) : (
                              <div className="group/cell flex items-center justify-between gap-2">
                                <span className="font-mono-code flex min-w-0 items-center gap-1.5 truncate text-fg select-text">
                                  {preview.isJson && (
                                    <span className="shrink-0 rounded bg-accent-soft px-1 py-0.5 text-caption font-semibold text-accent-fg">
                                      JSON
                                    </span>
                                  )}
                                  <span title={item.value} className="truncate">
                                    {preview.text || '（空字符串）'}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  aria-label={`展开查看索引 ${item.index} 完整内容`}
                                  title="查看完整内容 / JSON 格式化"
                                  onClick={openDrawer}
                                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-3 opacity-0 transition group-hover/cell:opacity-100 focus-visible:opacity-100 hover:bg-surface hover:text-accent-fg"
                                >
                                  <Maximize2 className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-1.5 text-right align-middle">
                            {isEditing ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={mutating}
                                  onClick={() => void handleSaveInlineEdit()}
                                  className="dv-btn-tint h-6 px-2 text-xs"
                                >
                                  保存
                                </button>
                                <button
                                  type="button"
                                  disabled={mutating}
                                  onClick={() => setInlineEdit(null)}
                                  className="dv-btn-secondary h-6 px-2 text-xs"
                                >
                                  取消
                                </button>
                              </div>
                            ) : (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  aria-label={`复制索引 ${item.index} 值`}
                                  title="复制值"
                                  onClick={() =>
                                    void copyWithNotify(item.value, '已复制元素内容', onNotify)
                                  }
                                  className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-sunken hover:text-accent-fg"
                                >
                                  <Copy className="h-3.5 w-3.5" />
                                </button>
                                {!conn.readOnly && (
                                  <>
                                    <button
                                      type="button"
                                      aria-label={`编辑索引 ${item.index} 值`}
                                      title="编辑 (LSET)"
                                      onClick={() =>
                                        setInlineEdit({
                                          kind: 'list',
                                          index: item.index,
                                          value: item.value,
                                        })
                                      }
                                      className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-sunken hover:text-accent-fg"
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={`移除索引 ${item.index} 元素`}
                                      title="移除"
                                      onClick={() =>
                                        void handleRemoveCollectionItem({
                                          kind: 'list',
                                          index: item.index,
                                          value: item.value,
                                        })
                                      }
                                      className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>

              {detail.hasMore && (
                <div className="flex justify-center border-t border-line bg-surface-2 py-2.5">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                    className="dv-btn-secondary h-7 px-3 text-xs"
                  >
                    {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    加载更多
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : keyType === 'set' ? (
          /* ================= SET ================= */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-3.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-xs font-semibold text-fg">
                  集合成员 ({detail.length})
                </span>
                <div
                  className="w-56"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      handleApplyServerFilter(filterInput);
                    }
                  }}
                >
                  <SearchInput
                    compact
                    value={filterInput}
                    onChange={(v) => {
                      setFilterInput(v);
                      if (v === '' && appliedServerPattern) {
                        handleApplyServerFilter('');
                      }
                    }}
                    placeholder="过滤成员（回车远端匹配）"
                    ariaLabel="过滤 Set 成员"
                  />
                </div>
                {(detail.hasMore || appliedServerPattern) && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => handleApplyServerFilter(filterInput)}
                    className="dv-btn-secondary h-7 px-2 text-xs"
                  >
                    匹配
                  </button>
                )}
              </div>

              {!conn.readOnly && (
                <button
                  type="button"
                  onClick={() => setAddFormOpen((v) => !v)}
                  className={
                    addFormOpen ? 'dv-btn-tint h-7 px-2.5 text-xs' : 'dv-btn-primary h-7 px-2.5 text-xs'
                  }
                >
                  <Plus className="h-3.5 w-3.5" />
                  添加成员
                </button>
              )}
            </div>

            {addFormOpen && !conn.readOnly && (
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-bg px-3.5 py-2">
                <input
                  type="text"
                  aria-label="新增集合成员"
                  placeholder="输入集合成员值 (SADD)"
                  value={addValue}
                  disabled={mutating}
                  onChange={(e) => setAddValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAddCollectionItem();
                    }
                  }}
                  className="dv-input font-mono-code h-7 min-w-[220px] flex-1 px-2.5 text-xs"
                />
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => void handleAddCollectionItem()}
                  className="dv-btn-primary h-7 px-2.5 text-xs"
                >
                  {mutating && <Loader2 className="h-3 w-3 animate-spin" />}
                  添加
                </button>
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => setAddFormOpen(false)}
                  className="dv-btn-secondary h-7 px-2.5 text-xs"
                >
                  取消
                </button>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-auto bg-surface">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-line bg-surface-2 text-xs font-semibold text-fg-3">
                  <tr>
                    <th className="w-14 border-r border-line px-3 py-2 text-center">#</th>
                    <th className="border-r border-line px-3.5 py-2">Member</th>
                    <th className="w-24 px-3 py-2 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {visibleSetMembers.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-12 text-center text-xs text-fg-3">
                        暂无匹配的集合成员
                      </td>
                    </tr>
                  ) : (
                    visibleSetMembers.map((member, idx) => {
                      const preview = formatCellPreview(member, 140);
                      const openDrawer = () =>
                        setDrawerState({
                          title: `集合成员 #${idx + 1}`,
                          typeLabel: 'SET MEMBER',
                          value: member,
                          canEdit: false,
                        });
                      return (
                        <tr key={`${member}-${idx}`} className="hover:bg-surface-2">
                          <td className="font-mono-code tabular-nums border-r border-line bg-surface-2 px-3 py-1.5 text-center text-xs text-fg-3">
                            {idx + 1}
                          </td>
                          <td
                            onDoubleClick={openDrawer}
                            className="border-r border-line px-3.5 py-1.5 align-middle"
                          >
                            <div className="group/cell flex items-center justify-between gap-2">
                              <span className="font-mono-code flex min-w-0 items-center gap-1.5 truncate text-fg select-text">
                                {preview.isJson && (
                                  <span className="shrink-0 rounded bg-accent-soft px-1 py-0.5 text-caption font-semibold text-accent-fg">
                                    JSON
                                  </span>
                                )}
                                <span title={member} className="truncate">
                                  {preview.text || '（空字符串）'}
                                </span>
                              </span>
                              <button
                                type="button"
                                aria-label="展开查看成员完整内容"
                                title="查看完整内容 / JSON 格式化"
                                onClick={openDrawer}
                                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-3 opacity-0 transition group-hover/cell:opacity-100 focus-visible:opacity-100 hover:bg-surface hover:text-accent-fg"
                              >
                                <Maximize2 className="h-3 w-3" />
                              </button>
                            </div>
                          </td>
                          <td className="px-3 py-1.5 text-right align-middle">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                aria-label="复制成员值"
                                title="复制"
                                onClick={() =>
                                  void copyWithNotify(member, '已复制集合成员', onNotify)
                                }
                                className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-sunken hover:text-accent-fg"
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </button>
                              {!conn.readOnly && (
                                <button
                                  type="button"
                                  aria-label="移除成员"
                                  title="移除 (SREM)"
                                  onClick={() =>
                                    void handleRemoveCollectionItem({ kind: 'set', value: member })
                                  }
                                  className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>

              {detail.hasMore && (
                <div className="flex justify-center border-t border-line bg-surface-2 py-2.5">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                    className="dv-btn-secondary h-7 px-3 text-xs"
                  >
                    {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    加载更多
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : keyType === 'zset' ? (
          /* ================= ZSET ================= */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-2 px-3.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-xs font-semibold text-fg">
                  有序集合成员 ({detail.length})
                </span>
                <div
                  className="w-56"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      handleApplyServerFilter(filterInput);
                    }
                  }}
                >
                  <SearchInput
                    compact
                    value={filterInput}
                    onChange={(v) => {
                      setFilterInput(v);
                      if (v === '' && appliedServerPattern) {
                        handleApplyServerFilter('');
                      }
                    }}
                    placeholder="过滤成员或分值（回车远端匹配）"
                    ariaLabel="过滤 ZSet 成员"
                  />
                </div>
                {(detail.hasMore || appliedServerPattern) && (
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => handleApplyServerFilter(filterInput)}
                    className="dv-btn-secondary h-7 px-2 text-xs"
                  >
                    匹配
                  </button>
                )}
              </div>

              {!conn.readOnly && (
                <button
                  type="button"
                  onClick={() => {
                    setInlineEdit(null);
                    setAddFormOpen((v) => !v);
                  }}
                  className={
                    addFormOpen ? 'dv-btn-tint h-7 px-2.5 text-xs' : 'dv-btn-primary h-7 px-2.5 text-xs'
                  }
                >
                  <Plus className="h-3.5 w-3.5" />
                  添加成员
                </button>
              )}
            </div>

            {addFormOpen && !conn.readOnly && (
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-bg px-3.5 py-2">
                <input
                  type="number"
                  step="any"
                  aria-label="分值 Score"
                  placeholder="Score 分值"
                  value={addScore}
                  disabled={mutating}
                  onChange={(e) => setAddScore(e.target.value)}
                  className="dv-input font-mono-code h-7 w-28 px-2.5 text-xs"
                />
                <input
                  type="text"
                  aria-label="成员 Member"
                  placeholder="Member 成员值 (ZADD)"
                  value={addValue}
                  disabled={mutating}
                  onChange={(e) => setAddValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAddCollectionItem();
                    }
                  }}
                  className="dv-input font-mono-code h-7 min-w-[200px] flex-1 px-2.5 text-xs"
                />
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => void handleAddCollectionItem()}
                  className="dv-btn-primary h-7 px-2.5 text-xs"
                >
                  {mutating && <Loader2 className="h-3 w-3 animate-spin" />}
                  添加
                </button>
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => setAddFormOpen(false)}
                  className="dv-btn-secondary h-7 px-2.5 text-xs"
                >
                  取消
                </button>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-auto bg-surface">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="sticky top-0 z-10 border-b border-line bg-surface-2 text-xs font-semibold text-fg-3">
                  <tr>
                    <th className="w-32 border-r border-line px-3.5 py-2">Score</th>
                    <th className="border-r border-line px-3.5 py-2">Member</th>
                    <th className="w-28 px-3 py-2 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {visibleZSetItems.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-12 text-center text-xs text-fg-3">
                        暂无匹配的有序集合成员
                      </td>
                    </tr>
                  ) : (
                    visibleZSetItems.map((item) => {
                      const isEditing =
                        inlineEdit?.kind === 'zset' && inlineEdit.member === item.member;
                      const preview = formatCellPreview(item.member, 140);
                      const openDrawer = () =>
                        setDrawerState({
                          title: `Score: ${item.score}`,
                          typeLabel: 'ZSET MEMBER',
                          value: item.member,
                          canEdit: false,
                        });
                      return (
                        <tr key={item.member} className="hover:bg-surface-2">
                          <td className="border-r border-line px-3.5 py-1.5 align-middle">
                            {isEditing ? (
                              <input
                                type="number"
                                step="any"
                                value={inlineEdit.score}
                                disabled={mutating}
                                onChange={(e) =>
                                  setInlineEdit({ ...inlineEdit, score: e.target.value })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    void handleSaveInlineEdit();
                                  } else if (e.key === 'Escape') {
                                    setInlineEdit(null);
                                  }
                                }}
                                className="dv-input font-mono-code h-7 w-full px-2 text-xs"
                              />
                            ) : (
                              <span className="font-mono-code tabular-nums font-semibold text-accent-fg select-text">
                                {item.score}
                              </span>
                            )}
                          </td>
                          <td
                            onDoubleClick={openDrawer}
                            className="border-r border-line px-3.5 py-1.5 align-middle"
                          >
                            <div className="group/cell flex items-center justify-between gap-2">
                              <span className="font-mono-code flex min-w-0 items-center gap-1.5 truncate text-fg select-text">
                                {preview.isJson && (
                                  <span className="shrink-0 rounded bg-accent-soft px-1 py-0.5 text-caption font-semibold text-accent-fg">
                                    JSON
                                  </span>
                                )}
                                <span title={item.member} className="truncate">
                                  {preview.text || '（空字符串）'}
                                </span>
                              </span>
                              <button
                                type="button"
                                aria-label="展开查看成员完整内容"
                                title="查看完整内容 / JSON 格式化"
                                onClick={openDrawer}
                                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-3 opacity-0 transition group-hover/cell:opacity-100 focus-visible:opacity-100 hover:bg-surface hover:text-accent-fg"
                              >
                                <Maximize2 className="h-3 w-3" />
                              </button>
                            </div>
                          </td>
                          <td className="px-3 py-1.5 text-right align-middle">
                            {isEditing ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={mutating}
                                  onClick={() => void handleSaveInlineEdit()}
                                  className="dv-btn-tint h-6 px-2 text-xs"
                                >
                                  保存
                                </button>
                                <button
                                  type="button"
                                  disabled={mutating}
                                  onClick={() => setInlineEdit(null)}
                                  className="dv-btn-secondary h-6 px-2 text-xs"
                                >
                                  取消
                                </button>
                              </div>
                            ) : (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  aria-label="复制成员值"
                                  title="复制成员"
                                  onClick={() =>
                                    void copyWithNotify(item.member, '已复制成员内容', onNotify)
                                  }
                                  className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-sunken hover:text-accent-fg"
                                >
                                  <Copy className="h-3.5 w-3.5" />
                                </button>
                                {!conn.readOnly && (
                                  <>
                                    <button
                                      type="button"
                                      aria-label="修改成员分值"
                                      title="修改分值 (Score)"
                                      onClick={() =>
                                        setInlineEdit({
                                          kind: 'zset',
                                          member: item.member,
                                          score: String(item.score),
                                        })
                                      }
                                      className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-sunken hover:text-accent-fg"
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      aria-label="移除成员"
                                      title="移除 (ZREM)"
                                      onClick={() =>
                                        void handleRemoveCollectionItem({
                                          kind: 'zset',
                                          member: item.member,
                                        })
                                      }
                                      className="inline-flex h-6 w-6 items-center justify-center rounded text-fg-3 transition hover:bg-danger-soft hover:text-danger-fg"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>

              {detail.hasMore && (
                <div className="flex justify-center border-t border-line bg-surface-2 py-2.5">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                    className="dv-btn-secondary h-7 px-3 text-xs"
                  >
                    {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    加载更多
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : (
          /* ================= STREAM / OTHER ================= */
          <div className="flex flex-1 items-center justify-center bg-surface-2 p-6">
            <div className="dv-card max-w-md space-y-2 p-5 text-center">
              <div className="text-xs font-semibold text-fg">
                数据类型 <span className="font-mono-code text-accent-fg">{detail.type}</span>
              </div>
              <p className="text-xs leading-relaxed text-fg-3">
                当前键值暂不支持可视化表格编辑，可切换至「命令控制台」使用原生 Redis 命令（如{' '}
                <code className="font-mono-code text-fg-2">XRANGE</code> /{' '}
                <code className="font-mono-code text-fg-2">XINFO</code>）查看与操作。
              </p>
            </div>
          </div>
        )}
      </div>

      {/* 3. 底部状态栏（严格 40px / --dv-footer-h，与侧边栏 SSH 终端底栏齐平） */}
      <div className="flex h-[var(--dv-footer-h)] shrink-0 items-center justify-between gap-3 border-t border-line bg-surface-2 px-3 text-xs text-fg-2">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span className="font-mono-code font-semibold text-fg">db{db}</span>
          {detail ? (
            <>
              <span className="text-fg-3">·</span>
              <span className="text-fg-3">
                编码{' '}
                <strong className="font-mono-code font-semibold text-fg-2">
                  {detail.encoding || '—'}
                </strong>
              </span>
              <span className="text-fg-3">·</span>
              {keyType === 'string' ? (
                <span className="font-mono-code text-fg-2">
                  {formatBytes(detail.length)}
                </span>
              ) : (
                <span className="text-fg-2">
                  共 <strong className="font-mono-code text-fg">{detail.length.toLocaleString()}</strong> 项
                  {loadedCount > 0 && loadedCount < detail.length && (
                    <span className="ml-1 text-fg-3">
                      (已载 <span className="font-mono-code">{loadedCount}</span>)
                    </span>
                  )}
                </span>
              )}
              <span className="text-fg-3">·</span>
              <span className="text-fg-3">
                TTL{' '}
                <strong
                  className={
                    detail.ttlSec >= 0
                      ? 'font-mono-code font-semibold text-fg'
                      : 'font-semibold text-fg-2'
                  }
                >
                  {formatRedisTTL(detail.ttlSec)}
                </strong>
              </span>
            </>
          ) : (
            <span className="text-fg-3">—</span>
          )}
        </div>

        <span className="font-mono-code shrink-0 text-xs text-fg-3">
          {detail ? `${detail.durationMs} ms` : '—'}
        </span>
      </div>

      {/* 长文本 / JSON 详情与编辑抽屉 */}
      <DBCellDrawer
        open={drawerState !== null}
        columnName={drawerState?.title ?? ''}
        columnType={drawerState?.typeLabel ?? ''}
        nullable={false}
        immediateMode
        value={drawerState?.value ?? ''}
        readOnly={conn.readOnly || (drawerState ? !drawerState.canEdit : true)}
        onClose={() => setDrawerState(null)}
        onApplyEdit={!conn.readOnly && drawerState?.canEdit ? handleDrawerApply : undefined}
        onConfirm={onConfirm}
        onNotify={onNotify}
      />
    </div>
  );
}
