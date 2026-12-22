type ConnectionInformation = {
  saveData?: boolean;
  effectiveType?: string;
};

/** Warm navigation code and data after the workspace has painted. */
export function preloadNavigationWhenIdle(
  preloaders: ReadonlyArray<() => Promise<unknown>>,
): () => void {
  let frame: number;
  let idle: number | undefined;
  let timeout: number | undefined;
  const preload = () => {
    for (const load of preloaders) {
      // A failed warmup must not prevent opening a page on demand.
      void load().catch(() => undefined);
    }
  };
  const connection = (
    navigator as Navigator & { connection?: ConnectionInformation }
  ).connection;
  if (
    connection?.saveData ||
    connection?.effectiveType === "slow-2g" ||
    connection?.effectiveType === "2g"
  ) {
    return () => undefined;
  }
  // Effects can run before paint; allow the workspace to appear first. The
  // additional delay keeps warmup bytes out of the critical first-render
  // waterfall, where requestIdleCallback otherwise fires while the browser is
  // merely waiting on network.
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      timeout = window.setTimeout(() => {
        timeout = undefined;
        if (typeof window.requestIdleCallback === "function") {
          idle = window.requestIdleCallback(preload);
        } else {
          preload();
        }
      }, import.meta.env.MODE === "web" ? 3500 : 1500);
    });
  });
  return () => {
    cancelAnimationFrame(frame);
    if (idle !== undefined) window.cancelIdleCallback(idle);
    if (timeout !== undefined) window.clearTimeout(timeout);
  };
}
