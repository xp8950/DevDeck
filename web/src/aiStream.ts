import type { AIAnalysis, AIToolStep } from './types.ts';

export interface AISSEEvent {
  type: 'meta' | 'delta' | 'tool_call' | 'tool_result' | 'done' | 'error' | string;
  analysisId?: string;
  callId?: string;
  tool?: string;
  label?: string;
  summary?: string;
  ok?: boolean;
  durationMs?: number;
  steps?: AIToolStep[];
  text?: string;
  reply?: string;
  model?: string;
  promptSummary?: string;
  lineCount?: number;
  errCount?: number;
  warnCount?: number;
  analysis?: AIAnalysis;
  error?: string;
}

/**
 * 将流式 tool_call（running=true）与 tool_result（running=false）按 callId 原地合并，避免重复追加。
 */
export function upsertToolStep(prev: readonly AIToolStep[], next: AIToolStep): AIToolStep[] {
  const idx = prev.findIndex((item) =>
    next.callId && item.callId
      ? item.callId === next.callId
      : item.tool === next.tool && Boolean(item.running),
  );
  if (idx < 0) {
    return [...prev, next];
  }
  const copy = [...prev];
  copy[idx] = { ...copy[idx], ...next };
  return copy;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown };
  return e.name === 'AbortError' || e.code === 'aborted';
}

/**
 * 增量消费后端 text/event-stream 字节流，安全处理跨分片的多字节 UTF-8 中文、\r\n 换行与空格/换行 Token。
 */
export async function consumeSSEStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (ev: AISSEEvent) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let pending = '';
  let dataLines: string[] = [];
  let streamDone = false;

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;
    let parsed: AISSEEvent | null = null;
    try {
      parsed = JSON.parse(raw) as AISSEEvent;
    } catch {
      return;
    }
    if (parsed && typeof parsed === 'object') {
      onEvent(parsed);
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    const colonIdx = line.indexOf(':');
    const field = colonIdx >= 0 ? line.slice(0, colonIdx) : line;
    let val = colonIdx >= 0 ? line.slice(colonIdx + 1) : '';
    if (val.startsWith(' ')) val = val.slice(1);
    if (field === 'data') {
      dataLines.push(val);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      if (value && value.byteLength > 0) {
        pending += decoder.decode(value, { stream: true });
        let nlIdx = pending.indexOf('\n');
        while (nlIdx >= 0) {
          const line = pending.slice(0, nlIdx);
          pending = pending.slice(nlIdx + 1);
          processLine(line);
          nlIdx = pending.indexOf('\n');
        }
      }
    }
    pending += decoder.decode();
    if (pending.length > 0) {
      const lines = pending.split('\n');
      for (const l of lines) processLine(l);
    }
    flushEvent();
  } finally {
    if (!streamDone) {
      try {
        await reader.cancel();
      } catch {
        // 忽略底层流已关闭或中断时的取消异常
      }
    }
    reader.releaseLock();
  }
}
