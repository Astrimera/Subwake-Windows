/** Only the newest request for each resource may publish its result. */
export function createRefreshGuard() {
  const pending = new Map<string, symbol>();
  const begin = (resource: string) => {
    const token = Symbol();
    pending.set(resource, token);
    return () => pending.get(resource) === token;
  };
  const load = async <T>(resource: string, fetch: () => Promise<T>, apply: (data: T) => void) => {
    const current = begin(resource);
    try {
      const value = await fetch();
      if (current()) apply(value);
    } catch {
      // These requests populate optional panels. Keep the previous value offline.
    }
  };
  return { begin, load };
}

/** Once listening, only received events can advance the stream. A state
 * snapshot does not contain every side effect (notices, history edits, etc.). */
export function streamCursorAfterSnapshot(started: boolean, lastReceived: number, snapshot: number) {
  return started ? lastReceived : snapshot;
}

/** Collapse event bursts into one fetch per resource plus a trailing fetch when
 * a newer event arrives in flight. Separate conversations never block each other. */
export function createChatRefreshQueue(delayMs = 80, onError?: (error: unknown) => void) {
  type Fetch = () => Promise<void>;
  type Job = { pending?: Fetch; timer?: ReturnType<typeof setTimeout> };
  const jobs = new Map<string, Job>();

  const schedule = (key: string, job: Job) => {
    job.timer = setTimeout(async () => {
      job.timer = undefined;
      const fetch = job.pending;
      job.pending = undefined;
      try {
        await fetch?.();
      } catch (error) {
        if (jobs.get(key) === job) onError?.(error);
      } finally {
        if (jobs.get(key) === job) {
          if (job.pending) schedule(key, job);
          else jobs.delete(key);
        }
      }
    }, delayMs);
  };

  return {
    add(key: string, fetch: Fetch) {
      const current = jobs.get(key);
      if (current) {
        current.pending = fetch;
        return;
      }
      const job = { pending: fetch };
      jobs.set(key, job);
      schedule(key, job);
    },
    clear() {
      for (const job of jobs.values()) clearTimeout(job.timer);
      jobs.clear();
    },
  };
}

// A receipt describes content that was already visible. Switching chats or
// re-rendering while the PATCH is in flight must not cancel its retry.
export function createReadReceiptQueue<T>(
  patch: (chat: string, through: number) => Promise<T>,
  accept: (chat: string, updated: T) => void,
  retryMs = 1200,
) {
  type Job = { through: number; timer?: ReturnType<typeof setTimeout> };
  const jobs = new Map<string, Job>();
  const cancel = (chat: string) => {
    clearTimeout(jobs.get(chat)?.timer);
    jobs.delete(chat);
  };
  return {
    add(chat: string, through: number) {
      if ((jobs.get(chat)?.through ?? 0) >= through) return;
      cancel(chat);
      const job: Job = { through };
      jobs.set(chat, job);
      const send = async (attempt: number) => {
        if (jobs.get(chat) !== job) return;
        try {
          const updated = await patch(chat, through);
          if (jobs.get(chat) === job) accept(chat, updated);
        } catch {
          if (jobs.get(chat) !== job) return;
          if (attempt < 2) {
            job.timer = setTimeout(() => void send(attempt + 1), retryMs * (attempt + 1));
            return;
          }
        }
        if (jobs.get(chat) === job) jobs.delete(chat);
      };
      void send(0);
    },
    cancel,
    clear() {
      for (const chat of jobs.keys()) cancel(chat);
    },
  };
}
