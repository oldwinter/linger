import type { QueryClient } from "@tanstack/react-query";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { tenantAgentsQueryKey } from "../room-queries";

const targetComputerErrors = new Set([
  "TARGET_COMPUTER_OFFLINE",
  "TARGET_COMPUTER_UNAVAILABLE",
  "TARGET_COMPUTER_MISMATCH",
]);

export function canQueryLocalComputers(
  targetComputerId: string | undefined,
  directPeerKind: string | undefined,
  hasAgentMember: boolean,
  hasAgentMentionOption: boolean,
) {
  return (
    Boolean(targetComputerId) ||
    directPeerKind === "agent" ||
    hasAgentMember ||
    hasAgentMentionOption
  );
}

export function isTargetComputerError(code: string) {
  return targetComputerErrors.has(code);
}

export function invalidateTargetComputerQueries(
  queryClient: QueryClient,
  tenantId: string,
  code: string,
) {
  if (!isTargetComputerError(code)) return;
  void queryClient.invalidateQueries({
    queryKey: localComputersQueryKey(tenantId),
  });
  if (code === "TARGET_COMPUTER_MISMATCH") {
    void queryClient.invalidateQueries({
      queryKey: tenantAgentsQueryKey(tenantId),
    });
  }
}
