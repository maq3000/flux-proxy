interface SchedulerLike {
  yield?: () => Promise<void>;
}

/**
 * Yields control back to the browser main thread so input/paint handlers can run
 * during heavy client-side work (`break-up-long-tasks`). Uses `scheduler.yield()`
 * when supported and falls back to `setTimeout(..., 0)`.
 */
export function yieldToMainThread(): Promise<void> {
  const maybeScheduler = (globalThis as { scheduler?: SchedulerLike }).scheduler;
  if (maybeScheduler && typeof maybeScheduler.yield === "function") {
    return maybeScheduler.yield();
  }
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}
