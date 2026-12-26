import { useCallback, useEffect, useRef, useState } from 'react';
import { isAbortError } from '../aiStream';
import { errorMessage } from '../utils';

interface Options<T> {
  initial: T;
  enabled?: boolean;
  resetKey?: string | number;
  refreshKey?: string | number;
  keepPreviousData?: boolean;
  onError?: (message: string) => void;
}

export function useServerData<T>(
  serverId: string,
  fetcher: (serverId: string, signal: AbortSignal) => Promise<T>,
  {
    initial,
    enabled = true,
    resetKey = '',
    refreshKey = 0,
    keepPreviousData = false,
    onError,
  }: Options<T>,
) {
  const [data, setData] = useState<T>(initial);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState('');

  const fetcherRef = useRef(fetcher);
  const onErrorRef = useRef(onError);
  const initialRef = useRef(initial);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const currentServerRef = useRef(serverId);
  const prevScopeRef = useRef(`${serverId}::${resetKey}`);

  // 在渲染期同步最新引用，避免子 Effect 读取到上一帧的 serverId 导致误丢弃或串台。
  fetcherRef.current = fetcher;
  onErrorRef.current = onError;
  currentServerRef.current = serverId;

  const reload = useCallback(
    async (expectedServerId?: string) => {
      if (!enabled) {
        abortRef.current?.abort();
        abortRef.current = null;
        setLoading(false);
        return;
      }
      const targetServer = expectedServerId ?? currentServerRef.current;
      if (targetServer !== currentServerRef.current) return;

      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setError('');
      try {
        const next = await fetcherRef.current(targetServer, ctrl.signal);
        if (
          !ctrl.signal.aborted &&
          reqId === reqIdRef.current &&
          targetServer === currentServerRef.current
        ) {
          setData(next);
          setHasLoaded(true);
        }
      } catch (e) {
        if (
          ctrl.signal.aborted ||
          isAbortError(e) ||
          reqId !== reqIdRef.current ||
          targetServer !== currentServerRef.current
        ) {
          return;
        }
        const msg = errorMessage(e);
        setError(msg);
        onErrorRef.current?.(msg);
      } finally {
        if (abortRef.current === ctrl) {
          abortRef.current = null;
        }
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [enabled],
  );

  useEffect(() => {
    const scope = `${serverId}::${resetKey}`;
    const scopeChanged = prevScopeRef.current !== scope;
    prevScopeRef.current = scope;
    if (scopeChanged || !keepPreviousData) {
      setData(initialRef.current);
      setHasLoaded(false);
    }
    setError('');
    if (!enabled) {
      reqIdRef.current++;
      abortRef.current?.abort();
      abortRef.current = null;
      setLoading(false);
      setHasLoaded(false);
      return;
    }
    void reload(serverId);
    return () => {
      reqIdRef.current++;
      abortRef.current?.abort();
      abortRef.current = null;
      setLoading(false);
    };
  }, [serverId, enabled, resetKey, refreshKey, keepPreviousData, reload]);

  return { data, loading, hasLoaded, error, reload };
}
