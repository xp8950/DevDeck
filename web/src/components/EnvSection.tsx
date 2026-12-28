import { useEffect, useMemo, useRef, useState } from 'react';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import type { NotifyFn } from '../types';
import { copyToClipboard, isSensitiveEnv } from '../utils';
import SearchInput from './SearchInput';

interface Props {
  containerId: string;
  env: string[] | null;
  onNotify: NotifyFn;
}

export default function EnvSection({ containerId, env, onNotify }: Props) {
  const [showSecrets, setShowSecrets] = useState(false);
  const [envQuery, setEnvQuery] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number>(0);

  useEffect(() => {
    setEnvQuery('');
    setShowSecrets(false);
  }, [containerId]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const envPairs = useMemo(() => {
    const q = envQuery.trim().toLowerCase();
    return (env ?? [])
      .map((item, idx) => {
        const eq = item.indexOf('=');
        return eq === -1
          ? { id: `${idx}-${item}`, key: item, value: '' }
          : { id: `${idx}-${item.slice(0, eq)}`, key: item.slice(0, eq), value: item.slice(eq + 1) };
      })
      .filter((ev) => !q || ev.key.toLowerCase().includes(q));
  }, [env, envQuery]);

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (!ok) {
      onNotify(false, '复制失败，请手动选中复制');
      return;
    }
    setCopiedKey(id);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopiedKey((c) => (c === id ? null : c)), 1200);
  };

  return (
    <section className="px-5 py-4">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-fg">
          <KeyRound className="h-3.5 w-3.5 text-fg-3" />
          环境变量 ({envPairs.length}/{(env ?? []).length})
        </h3>
        <div className="flex items-center gap-2">
          <SearchInput
            compact
            value={envQuery}
            onChange={setEnvQuery}
            placeholder="过滤变量名…"
            inputClassName="w-40"
          />
          <button
            type="button"
            aria-pressed={showSecrets}
            onClick={() => setShowSecrets((v) => !v)}
            className="dv-btn-secondary h-7 px-2.5 text-xs"
          >
            {showSecrets ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            {showSecrets ? '掩码敏感值' : '显示敏感值'}
          </button>
        </div>
      </div>

      {envPairs.length === 0 ? (
        <p className="rounded border border-line py-6 text-center text-xs text-fg-3">
          {(env ?? []).length === 0 ? '无环境变量' : '无匹配变量'}
        </p>
      ) : (
        <div className="divide-y divide-line rounded border border-line">
          {envPairs.map((ev) => {
            const masked = isSensitiveEnv(ev.key, ev.value) && !showSecrets;
            return (
              <div
                key={ev.id}
                className="grid grid-cols-1 items-center gap-2 px-3 py-1.5 text-xs hover:bg-surface-2 sm:grid-cols-[240px_1fr_auto]"
              >
                <span className="font-mono-code break-all font-medium text-fg">{ev.key}</span>
                <span className="font-mono-code break-all text-fg-2">
                  {masked ? '••••••••••••' : ev.value}
                </span>
                <button
                  type="button"
                  disabled={masked}
                  title={masked ? '请先点击「显示敏感值」再复制' : '复制键值对'}
                  onClick={() => void handleCopy(ev.id, `${ev.key}=${ev.value}`)}
                  className="hidden rounded-sm px-1.5 py-0.5 text-xs font-medium text-accent-fg transition hover:bg-accent-soft disabled:text-fg-3 disabled:hover:bg-transparent sm:inline-flex"
                >
                  {copiedKey === ev.id ? '已复制' : masked ? '已掩码' : '复制'}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
