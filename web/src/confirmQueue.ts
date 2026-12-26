import type { ConfirmFn } from './types';

export type ConfirmOptions = Parameters<ConfirmFn>[2];

export interface ConfirmState {
  id?: number;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  holdToConfirm?: boolean;
  resolve: (ok: boolean) => void;
}

export interface ConfirmQueueController {
  enqueue: (title: string, message: string, opts?: ConfirmOptions) => Promise<boolean>;
  closeEntry: (closed: ConfirmState | null) => void;
  getActive: () => ConfirmState | null;
  dispose: () => void;
}

export function createConfirmQueue(
  onActiveChange: (next: ConfirmState | null) => void,
): ConfirmQueueController {
  let seq = 0;
  let active: ConfirmState | null = null;
  const queue: ConfirmState[] = [];

  const advanceFrom = (closed: ConfirmState | null) => {
    if (!closed || active !== closed) return;
    const next = queue.shift() ?? null;
    active = next;
    onActiveChange(next);
  };

  const enqueue = (title: string, message: string, opts?: ConfirmOptions): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      let settled = false;
      const entry: ConfirmState = {
        id: ++seq,
        title,
        message,
        confirmLabel: opts?.confirmLabel,
        danger: opts?.danger,
        holdToConfirm: opts?.holdToConfirm,
        resolve: (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
          advanceFrom(entry);
        },
      };
      if (active === null) {
        active = entry;
        onActiveChange(entry);
      } else {
        queue.push(entry);
      }
    });

  const closeEntry = (closed: ConfirmState | null) => {
    if (!closed) return;
    closed.resolve(false);
    advanceFrom(closed);
  };

  const dispose = () => {
    const cur = active;
    active = null;
    const pending = queue.splice(0, queue.length);
    if (cur) cur.resolve(false);
    for (const item of pending) {
      item.resolve(false);
    }
  };

  return {
    enqueue,
    closeEntry,
    getActive: () => active,
    dispose,
  };
}
