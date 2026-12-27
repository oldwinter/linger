import { lazy, Suspense, useCallback } from "react";

import {
  makeApprovalUxScopeKey,
  recordApprovalRejectionHint,
  triggerRoomApprovalCooldown,
} from "./approval-ux-lingerx/approval-ux-store";
import {
  decisionFields,
  knownRoomMessageCard,
  type RoomCardDecision,
  type RoomMessageCardProps,
} from "./room-message-card-contract";

export { knownRoomMessageCard } from "./room-message-card-contract";

const LazyApprovalUxCardProvider = lazy(async () => ({
  default: (await import("./approval-ux-lingerx/approval-ux-card-context"))
    .ApprovalUxCardProvider,
}));
const GuardedDecision = lazy(async () => ({
  default: (await import("./decision-card")).DecisionCard,
}));
const views = {
  cli_action_confirmation: GuardedDecision,
  external_access_request: GuardedDecision,
  secure_form: lazy(async () => ({
    default: (await import("./decision-secure-form-view")).SecureFormDecision,
  })),
  question: lazy(async () => ({
    default: (await import("./decision-question-view")).QuestionDecision,
  })),
  profile_setup: lazy(async () => ({
    default: (await import("./decision-profile-setup-view"))
      .ProfileSetupDecision,
  })),
  connection_auth: lazy(async () => ({
    default: (await import("./decision-connection-auth-view"))
      .ConnectionAuthDecision,
  })),
  provider_key: lazy(async () => ({
    default: (await import("./decision-provider-key-view")).ProviderKeyDecision,
  })),
  search_key: lazy(async () => ({
    default: (await import("./decision-search-key-view")).SearchKeyDecision,
  })),
  browser_connection: lazy(async () => ({
    default: (await import("./decision-browser-connection-view"))
      .BrowserConnectionDecision,
  })),
  computer_permission: lazy(async () => ({
    default: (await import("./decision-computer-permission-view"))
      .ComputerPermissionDecision,
  })),
  web_site_auth: lazy(async () => ({
    default: (await import("./decision-web-site-auth-view"))
      .WebSiteAuthDecision,
  })),
  agent_change: lazy(async () => ({
    default: (await import("./decision-agent-change-view")).AgentChangeDecision,
  })),
  connector_write: lazy(async () => ({
    default: (await import("./decision-connector-write-view"))
      .ConnectorWriteDecision,
  })),
  room_creation: lazy(async () => ({
    default: (await import("./decision-room-creation-view"))
      .RoomCreationDecision,
  })),
  runtime_permission: lazy(async () => ({
    default: (await import("./decision-runtime-permission-view"))
      .RuntimePermissionDecision,
  })),
};

export function RoomMessageCard(props: RoomMessageCardProps) {
  const { onDecision, roomId, tenantId } = props;
  const handleDecision = useCallback(
    async (decision: RoomCardDecision) => {
      await onDecision(decision);
      const scopeKey = makeApprovalUxScopeKey(tenantId, roomId);
      if (decision.decision === "approve" || decision.decision === "deny") {
        triggerRoomApprovalCooldown(scopeKey);
      }
      if (decision.decision === "deny") {
        recordApprovalRejectionHint(scopeKey, decision.requestId);
      }
    },
    [onDecision, roomId, tenantId],
  );
  const card = knownRoomMessageCard(props.card);
  if (!card) return null;
  // Only the extended approval flow binds the digest and supports edited
  // drafts, graduated permissions, and a fresh request after expiry.
  const guarded =
    [
      "connector_write",
      "runtime_permission",
      "agent_change",
      "room_creation",
    ].includes(card.kind) &&
    Boolean(
      card.payload_digest ||
      card.trigger_source === "background" ||
      card.status === "expired" ||
      card.connector_write?.editable_body ||
      card.connector_write?.autonomy ||
      card.connector_write?.can_remember ||
      card.runtime_permission?.autonomy ||
      card.runtime_permission?.computer_app,
    );
  const guardedSurface =
    guarded ||
    card.kind === "cli_action_confirmation" ||
    card.kind === "external_access_request";
  const View = guarded ? GuardedDecision : views[decisionFields[card.kind]];
  // Search key requests can bump version on the same decision_id to switch
  // providers; isolate search_key state per version without disturbing other
  // cards' local draft inputs.
  const viewKey =
    card.kind === "search_key"
      ? `${card.decision_id}:${card.version}`
      : card.decision_id;
  return (
    <Suspense key={viewKey} fallback={null}>
      <LazyApprovalUxCardProvider
        card={card}
        currentActorId={props.currentActorId}
        guardedSurface={guardedSurface}
        roomId={props.roomId}
        roomMemberDecisionAllowed={props.roomMemberDecisionAllowed}
        tenantId={props.tenantId}
      >
        <View {...props} card={card} onDecision={handleDecision} />
      </LazyApprovalUxCardProvider>
    </Suspense>
  );
}
