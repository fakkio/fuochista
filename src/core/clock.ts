/** The clock port: wall time and timers, so tests can drive time. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface SettableClock extends Clock {
  /** Moves the clock to `ms`: timers keep their due time on the clock, so those now past fire at once. */
  set(ms: number): void;
}

/** Wall time that runs at real speed from wherever it was set: for the e2e run on the fake cloud only. */
export function createSettableClock(): SettableClock {
  let offset = 0;
  let nextId = 1;
  const now = () => Date.now() + offset;
  const timers = new Map<number, { at: number; fn: () => void; handle: ReturnType<typeof setTimeout> }>();
  const arm = (id: number, at: number, fn: () => void) => {
    const handle = setTimeout(() => {
      timers.delete(id);
      fn();
    }, Math.max(0, at - now()));
    timers.set(id, { at, fn, handle });
  };
  return {
    now,
    setTimeout(fn, ms) {
      const id = nextId++;
      arm(id, now() + Math.max(0, ms), fn);
      return id;
    },
    clearTimeout(id) {
      clearTimeout(timers.get(id as number)?.handle);
      timers.delete(id as number);
    },
    set(ms) {
      offset = ms - Date.now();
      for (const [id, t] of [...timers]) {
        clearTimeout(t.handle);
        arm(id, t.at, t.fn);
      }
    },
  };
}
