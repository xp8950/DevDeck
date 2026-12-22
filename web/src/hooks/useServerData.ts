import { useCallback, useEffect, useRef, useState } from 'react';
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
  fetcher: (serverId: string) => Promise<T>,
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
  const currentServerRef = useRef(serverId);
  const prevScopeRef = useRef(`${serverId}::${resetKey}`);

  useEffect(() => {
    fetcherRef.current = fetcher;
    onErrorRef.current = onError;
    currentServerRef.current = serverId;
  });

  const reload = useCallback(async (expectedServerId?: string) => {
    if (!enabled) return;
    const targetServer = expectedServerId ?? serverId;
    if (targetServer !== currentServerRef.current) return;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const next = await fetcherRef.current(targetServer);
      if (reqId === reqIdRef.current && targetServer === currentServerRef.current) {
        setData(next);
        setHasLoaded(true);
      }
    } catch (e) {
      if (reqId !== reqIdRef.current || targetServer !== currentServerRef.current) return;
      const msg = errorMessage(e);
      setError(msg);
      onErrorRef.current?.(msg);
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, [serverId, enabled]);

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
      setLoading(false);
      setHasLoaded(false);
      return;
    }
    void reload();
    return () => {
      reqIdRef.current++;
    };
  }, [serverId, enabled, resetKey, refreshKey, keepPreviousData, reload]);

  return { data, loading, hasLoaded, error, reload };
}
