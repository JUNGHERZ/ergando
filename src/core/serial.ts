// One run at a time, and never an old one last. The sources and the model
// providers are rebuilt by refresh() from the scheduler, after every change to
// the vault, a source or a provider; run side by side, a slower pass that had
// read a value before it was archived could finish last and put it back. Here
// a call waits for a whole run that began after the call, and calls that wait
// together share that one run.

/**
 * `fn` one run at a time. Each call resolves with a run that started after
 * the call: none running, one starts at once; one running, the next starts
 * when it ends, and every call until then shares that next run.
 */
export function serialized<T>(fn: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  let next: Promise<T> | null = null;
  const start = (): Promise<T> => {
    let run: Promise<T>;
    try {
      run = fn();
    } catch (err) {
      run = Promise.reject(err as Error);
    }
    running = run;
    const done = (): void => {
      if (running === run) running = null;
    };
    run.then(done, done);
    return run;
  };
  return () => {
    if (next) return next;
    if (!running) return start();
    const queued = running.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      next = null;
      return start();
    });
    next = queued;
    return queued;
  };
}
