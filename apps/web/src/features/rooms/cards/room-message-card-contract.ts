import type { TeamHubMessageCard } from "@/features/teamhub/teamhub-types";

export type DecisionMessageCard = Extract<
  TeamHubMessageCard,
  { intent: "decision_requested" }
>;

type Kind = DecisionMessageCard["kind"];

// A new TeamHub kind needs an explicit renderer before it can take actions.
export const decisionFields = {
  secure_form: "secure_form",
  cli_action_confirmation: "cli_action_confirmation",
  external_access_request: "external_access_request",
  connector_write: "connector_write",
  agent_change: "agent_change",
  runtime_permission: "runtime_permission",
  room_creation: "room_creation",
  profile_setup_apps: "profile_setup",
  profile_setup_web_search: "profile_setup",
  profile_setup_sources: "profile_setup",
  question: "question",
  connection_auth: "connection_auth",
  browser_connection: "browser_connection",
  computer_permission: "computer_permission",
  web_site_auth: "web_site_auth",
  provider_key: "provider_key",
  search_key: "search_key",
} as const satisfies Record<Kind, keyof TeamHubMessageCard>;

type KnownCard = {
  [K in Kind]: DecisionMessageCard & { kind: K } & Required<
      Pick<TeamHubMessageCard, (typeof decisionFields)[K]>
    >;
}[Kind];

const viewFields = new Set(Object.values(decisionFields));

/** Only a known kind with its matching view can replace the original message. */
export function knownRoomMessageCard(card: TeamHubMessageCard | undefined) {
  if (
    card?.intent !== "decision_requested" ||
    !Object.hasOwn(decisionFields, card.kind)
  )
    return;
  const key = decisionFields[card.kind];
  if (!card[key]) return;
  for (const other of viewFields) {
    if (other !== key && card[other]) return;
  }
  return card as KnownCard;
}

export interface DecisionProps {
  card: DecisionMessageCard;
  currentActorId?: string;
  messageId: string;
  onComposeIntent?: () => void;
  onDecision: (decision: RoomCardDecision) => Promise<void> | void;
  roomId?: string;
  roomMemberDecisionAllowed?: boolean;
  /** When expanded from a collapsed 40px receipt, answered views stay visible. */
  showSettled?: boolean;
  tenantId?: string;
}

export interface RoomMessageCardProps extends DecisionProps {
  actorDisplayNames?: Readonly<Record<string, string>>;
  roomId: string;
  tenantId: string;
}

export interface RoomCardDecision {
  approvalScope?: "once" | "task" | "always";
  connectionId?: string;
  answers?: Record<string, string | string[]>;
  attachmentUploadIds?: string[];
  decision:
    | "approve"
    | "connected"
    | "deny"
    | "done"
    | "filled"
    | "page_changed_retry"
    | "skipped"
    | "submit";
  editedBody?: string;
  editedSubject?: string;
  expectedPayloadDigest?: string;
  expectedVersion: number;
  feedback?: string;
  links?: string[];
  messageId: string;
  remember?: boolean;
  /** The decision the card names. */
  requestId: string;
  /** Opaque local vault reference recorded when a secure_form entry is saved locally. */
  savedVaultRef?: string;
}
