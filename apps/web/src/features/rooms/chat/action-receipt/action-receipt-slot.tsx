import { lazy, Suspense } from "react";

import { useVolatileAirlockRunReceipt } from "@/features/local-jury/volatile-airlock-store";

import {
  shouldShowActionReceipt,
  useActionReceiptVisibility,
} from "./action-receipt-preference";
import { useMessageActionReceipt } from "./action-receipt-store";

const AgentMessageAirlockReceiptBadge = lazy(async () => ({
  default: (await import("@/features/local-jury/airlock-room-feedback"))
    .AgentMessageAirlockReceiptBadge,
}));

const ActionReceiptBar = lazy(async () => ({
  default: (await import("./action-receipt-bar")).ActionReceiptBar,
}));

function AgentMessageAirlockReceiptSlot({
  messageId,
}: {
  readonly messageId: string;
}) {
  const receipt = useVolatileAirlockRunReceipt(messageId);
  if (!receipt) return null;
  return (
    <Suspense fallback={null}>
      <AgentMessageAirlockReceiptBadge messageId={messageId} />
    </Suspense>
  );
}

export function AgentMessageActionReceiptSlot({
  messageId,
  tenantId,
}: {
  readonly messageId: string;
  readonly tenantId: string;
}) {
  const receipt = useMessageActionReceipt(messageId);
  const visibility = useActionReceiptVisibility();
  if (!receipt || !shouldShowActionReceipt(receipt, visibility)) return null;
  return (
    <Suspense fallback={null}>
      <ActionReceiptBar messageId={messageId} tenantId={tenantId} />
    </Suspense>
  );
}

/**
 * Tail-of-message receipts for completed Agent conversation replies:
 * Airlock pseudonymization receipt + Semantic Action Receipt.
 * Each receipt subscribes to its volatile in-RAM store and only loads its UI
 * chunk when a receipt is present for this message.
 */
export function AgentMessageReceiptsSlot({
  hasCard,
  messageId,
  tenantId,
}: {
  readonly hasCard: boolean;
  readonly messageId: string;
  readonly tenantId: string;
}) {
  return (
    <>
      <AgentMessageAirlockReceiptSlot messageId={messageId} />
      {hasCard ? null : (
        <AgentMessageActionReceiptSlot
          messageId={messageId}
          tenantId={tenantId}
        />
      )}
    </>
  );
}
