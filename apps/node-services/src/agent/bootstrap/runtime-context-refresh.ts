import { createAgentLogger } from "../observability/agent-log.js";

type RefreshScope = "all" | readonly string[];

/** Wake hints coalesce; persisted Runtime State remains the recovery authority. */
export const createRuntimeContextRefresh = (
  refresh: (retryKeys?: readonly string[]) => Promise<readonly string[] | void>,
) => {
  let closed = false;
  let pending: RefreshScope | undefined;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 1000;

  const run = async (scope: RefreshScope) => {
    try {
      const failures = await refresh(scope === "all" ? undefined : scope);
      if (!failures?.length) {
        retryMs = 1000;
        return;
      }
      scope = failures;
    } catch (error) {
      createAgentLogger({ component: "runtime-state" }).log(
        "warn",
        "contexts.refresh_pass_failed",
        { error },
      );
    }
    if (closed) return;
    // A new wake covers every held Context, including the failed subset.
    pending ??= scope;
    timer = setTimeout(() => {
      timer = undefined;
      start();
    }, retryMs);
    timer.unref();
    retryMs = Math.min(retryMs * 2, 30_000);
  };

  const start = () => {
    if (closed || running || timer || !pending) return;
    const scope = pending;
    pending = undefined;
    running = run(scope).finally(() => {
      running = undefined;
      start();
    });
  };
  return {
    request(): void {
      if (closed) return;
      pending = "all";
      start();
    },
    async close(): Promise<void> {
      closed = true;
      pending = undefined;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
};
