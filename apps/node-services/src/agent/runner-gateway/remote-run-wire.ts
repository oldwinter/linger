import type {
  ContextRunContext,
  RunResult as WireRunResult,
} from "@linger/wire-contracts/runner-gateway/types";
import type {
  ProviderRunContext,
  RunResult as ExecutorRunResult,
} from "../executor/provider.js";

export const toContextRunContext = (
  context: ProviderRunContext,
  worktreeIsolation?: ContextRunContext["worktree_isolation"],
): ContextRunContext => ({
  execution_run_ref: context.executionRunRef,
  source_inbox_ids: [...context.sourceInboxIds],
  ...(worktreeIsolation ? { worktree_isolation: worktreeIsolation } : {}),
});

export const toRemoteRunResult = (
  runResult: WireRunResult,
): ExecutorRunResult => ({
  finalResponse: runResult.final_response,
  ...(runResult.worktree_summary
    ? { worktreeSummary: runResult.worktree_summary }
    : {}),
});
