import { useEffect, useRef, type UIEvent } from 'react';

export function useAutoScroll(
  tailKey: number,
  autoScroll: boolean,
  paused: boolean,
  setAutoScroll: (next: boolean) => void,
) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (autoScroll && !paused && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [tailKey, autoScroll, paused]);

  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (!nearBottom && autoScroll) {
      setAutoScroll(false);
    }
  };

  return { scrollRef, onScroll };
}
