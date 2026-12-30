import {
  AlertCircleIcon,
  Cancel01Icon,
  Clock01Icon,
  CommandLineIcon,
  Cursor01Icon,
  HelpCircleIcon,
  Loading03Icon,
  Tick02Icon,
  UserAdd01Icon,
  UserEdit01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import {
  Component,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ExternalAccessRequestDecisionView } from "@/features/external-channels/external-access-request-view";
import type { VoiceRisk } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { commonMessages } from "@/i18n/common.messages";
import {
  formatLocale,
  translate,
  type Translate,
  type Translation,
} from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { CardRow, DecisionActions } from "./guarded-approval-actions";
import { CardRowDetails } from "./approval-card-parts";
import { supportsApprovalRerequest } from "./card-lifecycle";
import { decisionCardHeading } from "./card-prompts";
import {
  CardActions,
  CardError,
  CardBox,
  CardDone,
  type ReceiptTone,
} from "./card-shell";
import { cardsMessages } from "./cards.messages";
import {
  getCliActionConfirmationView,
  isCliActionConfirmationCard,
  resolveCliActionPresentation,
} from "./cli-action-confirmation";
import { cliActionCardsMessages } from "./cli-action-confirmation.messages";
import { ConnectedAppIcon } from "./connected-app-identity";
import { connectedAppDisplayName } from "./connected-app-names";
import {
  approvedNoOpMessages,
  approvedNoOpReason,
} from "./approved-no-op.messages";
import { AgentChangeDecisionView } from "./decision-agent-change-view";
import { CliActionDecisionView } from "./decision-cli-action-view";
import {
  ConnectorWriteDecisionView,
  EmailDecisionView,
} from "./decision-connector-write-view";
import {
  OpenCreatedRoomLink,
  RoomCreationDecisionView,
} from "./decision-room-creation-view";
import {
  diffStats,
  PermissionScreenshot,
  RuntimePermissionDecisionView,
} from "./decision-runtime-permission-view";
import {
  ApprovalPayloadTrustMeta,
  computeBackgroundRemainingMinutes,
  DraftOutboundActions,
  DraftOutboundEditor,
  supportsEditableDraftSubject,
} from "./draft-outbound-card";
import {
  type CardActionAutonomy,
  GraduatedAutonomyBanner,
} from "./graduated-autonomy-banner";
import { graduatedAutonomyMessages } from "./graduated-autonomy.messages";
import {
  type DecisionMessageCard,
  type RoomCardDecision,
} from "./room-message-card-contract";
import { ExpiredApprovalRerequestButton } from "../recovery-lingerx/expired-approval-rerequest-button";
import { interfaceLayoutMessages as lm } from "../interface-mode/interface-layout.messages";
import { resolveLayoutPolicyFromContext } from "../interface-mode/layout-policy";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { useRoomOutletContext } from "../room-connectivity";

export type { DecisionMessageCard };

const QuestionDecision = lazy(async () => {
  const module = await import("./decision-question-view");
  return { default: module.QuestionDecision };
});
const ProfileSetupDecision = lazy(async () => {
  const module = await import("./decision-profile-setup-view");
  return { default: module.ProfileSetupDecision };
});
const ConnectionAuthDecision = lazy(async () => {
  const module = await import("./decision-connection-auth-view");
  return { default: module.ConnectionAuthDecision };
});
const ProviderKeyDecision = lazy(async () => {
  const module = await import("./decision-provider-key-view");
  return { default: module.ProviderKeyDecision };
});
const SearchKeyDecision = lazy(async () => {
  const module = await import("./decision-search-key-view");
  return { default: module.SearchKeyDecision };
});
const BrowserConnectionDecision = lazy(async () => {
  const module = await import("./decision-browser-connection-view");
  return { default: module.BrowserConnectionDecision };
});
const ComputerPermissionDecision = lazy(async () => {
  const module = await import("./decision-computer-permission-view");
  return { default: module.ComputerPermissionDecision };
});
const SecureFormDecision = lazy(async () => {
  const module = await import("./decision-secure-form-view");
  return { default: module.SecureFormDecision };
});
const WebSiteAuthDecision = lazy(async () => {
  const module = await import("./decision-web-site-auth-view");
  return { default: module.WebSiteAuthDecision };
});

type DecisionState =
  | "pending"
  | "approved"
  | "used"
  | "running"
  | "done"
  | "failed"
  | "unknown"
  | "denied"
  | "expired";

interface DecisionCardProps {
  actorDisplayNames?: Readonly<Record<string, string>>;
  card: DecisionMessageCard;
  currentActorId?: string;
  messageId: string;
  onDecision: (decision: RoomCardDecision) => Promise<void> | void;
  roomId: string;
  /** Any member may decide a Room creation an Agent visible to the whole
   * workspace asked for. */
  roomMemberDecisionAllowed?: boolean;
  tenantId: string;
}

/**
 * Every card that waits on one Human's decision. A question, the AnotherMe
 * setup cards, a connection authorization (its OAuth connection), a
 * Composio or web search key request, a browser connection and a computer
 * permission take their answer in their own slot; every other kind shows its
 * request and the view its kind adds, Approve or Deny with a reason, and how
 * it ended.
 */
export function DecisionCard(props: DecisionCardProps) {
  const { card } = props;
  switch (card.kind) {
    case "question":
      return (
        <Suspense fallback={null}>
          <QuestionDecision {...props} />
        </Suspense>
      );
    case "profile_setup_apps":
    case "profile_setup_web_search":
    case "profile_setup_sources":
      return (
        <Suspense fallback={null}>
          <ProfileSetupDecision {...props} />
        </Suspense>
      );
    case "connection_auth":
      return (
        <Suspense fallback={null}>
          <ConnectionAuthDecision {...props} />
        </Suspense>
      );
    case "provider_key":
      return (
        <Suspense fallback={null}>
          <ProviderKeyDecision {...props} />
        </Suspense>
      );
    case "search_key":
      return (
        <Suspense fallback={null}>
          <SearchKeyDecision {...props} />
        </Suspense>
      );
    case "browser_connection":
      return (
        <Suspense fallback={null}>
          <BrowserConnectionDecision {...props} />
        </Suspense>
      );
    case "computer_permission":
      return (
        <Suspense fallback={null}>
          <ComputerPermissionDecision {...props} />
        </Suspense>
      );
    case "secure_form":
      return (
        <Suspense fallback={null}>
          <SecureFormDecision {...props} />
        </Suspense>
      );
    case "web_site_auth":
      return (
        <Suspense fallback={null}>
          <WebSiteAuthDecision {...props} />
        </Suspense>
      );
    default:
      return <ApprovalDecision {...props} />;
  }
}

/**
 * An approval: the request as one more bubble from the Agent, then a box
 * with the one thing TeamHub will run, which opens to its full view, and the
 * buttons, or how it ended. TeamHub runs an approved Connector write or Agent
 * change itself, and creates an approved Room at once; an approved Runtime
 * permission lets the Agent retry its call once.
 */
const MAX_TIMEOUT_MS = 2_147_483_647;
const EXPIRING_SOON_WINDOW_MS = 2 * 60_000;

/**
 * Tracks live wall-clock transitions for cards with `expires_at` so pending
 * cards flip cleanly to `expired` at their deadline (and surface the <2m hint
 * for 10-minute Tier C cards) without polling on a 1s interval.
 */
function useDecisionClock(card: DecisionMessageCard): {
  now: number;
  refreshNow: () => void;
} {
  const [now, setNow] = useState(Date.now);
  const watchesExpiry =
    card.expires_at !== undefined &&
    (card.status === "pending" ||
      (card.kind === "runtime_permission" &&
        card.status === "approved" &&
        card.answer?.approval_scope !== "always"));

  useEffect(() => {
    if (!watchesExpiry || !card.expires_at) return;
    const expiresAtMs = Date.parse(card.expires_at);
    if (!Number.isFinite(expiresAtMs)) return;

    const current = Date.now();
    const remaining = expiresAtMs - current;
    if (remaining <= 0) {
      if (now < expiresAtMs) {
        const timer = window.setTimeout(() => setNow(Date.now()), 0);
        return () => window.clearTimeout(timer);
      }
      return;
    }

    let delayMs: number;
    if (
      card.trigger_source === "background" &&
      card.status === "pending" &&
      remaining > EXPIRING_SOON_WINDOW_MS
    ) {
      const remainder = remaining % 60_000;
      delayMs = remainder > 0 ? remainder : 60_000;
    } else if (remaining > EXPIRING_SOON_WINDOW_MS) {
      delayMs = remaining - EXPIRING_SOON_WINDOW_MS;
    } else if (remaining > 60_000) {
      delayMs = remaining - 60_000;
    } else {
      delayMs = remaining;
    }

    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.min(Math.max(delayMs, 1), MAX_TIMEOUT_MS),
    );
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        setNow(Date.now());
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [card.expires_at, card.status, card.trigger_source, now, watchesExpiry]);

  return { now, refreshNow: () => setNow(Date.now()) };
}

function ApprovalDecision({
  actorDisplayNames,
  card,
  currentActorId,
  messageId,
  onDecision,
  roomMemberDecisionAllowed,
  tenantId,
}: DecisionCardProps) {
  const translation = useTranslation();
  const { t } = translation;
  const simplifyApprovalCards =
    resolveLayoutPolicyFromContext(useInterfaceMode()).simplifyApprovalCards;
  const { insertComposerDraft } = useRoomOutletContext();
  const { now, refreshNow } = useDecisionClock(card);
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const state = decisionState(card, now);
  const isCliAction = isCliActionConfirmationCard(card);
  const cliActionView = getCliActionConfirmationView(card);
  const cliActionPresentation = cliActionView
    ? resolveCliActionPresentation(cliActionView)
    : undefined;
  const roomCreation = card.kind === "room_creation";
  const write = card.connector_write;
  const computerApp = card.runtime_permission?.computer_app;
  const autonomy: CardActionAutonomy | undefined =
    card.runtime_permission?.autonomy ?? write?.autonomy;
  const email =
    write?.kind === "message" &&
    (write.app === "gmail" ||
      write.app === "outlook" ||
      write.app === "feishu_mail")
      ? write.message
      : undefined;
  const ownerId = card.decision_owner?.id;
  const owner = Boolean(ownerId && currentActorId === ownerId);
  const authorized = isCliAction
    ? owner && Boolean(cliActionView)
    : owner ||
      Boolean(
        ownerId && currentActorId && roomCreation && roomMemberDecisionAllowed,
      );
  const canDecide = state === "pending" && authorized;
  const canRerequestExpired =
    state === "expired" &&
    supportsApprovalRerequest(card) &&
    typeof insertComposerDraft === "function" &&
    authorized;

  const draftEditable =
    canDecide &&
    !isCliAction &&
    write?.kind === "message" &&
    Boolean(write.editable_body && write.message);
  const supportsDraftSubject =
    draftEditable && supportsEditableDraftSubject(write?.tool);
  const draftResetKey = `${card.decision_id}:${card.version}`;
  const originalDraftBody =
    typeof write?.message?.body === "string" ? write.message.body : "";
  const originalDraftSubject =
    typeof write?.message?.subject === "string" ? write.message.subject : "";
  const [draftState, setDraftState] = useState<{
    body: string;
    editing: boolean;
    key: string;
    subject: string;
  }>(() => ({
    body: originalDraftBody,
    editing: false,
    key: draftResetKey,
    subject: originalDraftSubject,
  }));
  const activeDraft =
    draftState.key === draftResetKey
      ? draftState
      : {
          body: originalDraftBody,
          editing: false,
          key: draftResetKey,
          subject: originalDraftSubject,
        };
  const draftBodyChanged =
    draftEditable && activeDraft.body !== originalDraftBody;
  const draftSubjectChanged =
    supportsDraftSubject &&
    activeDraft.subject.trim() !== originalDraftSubject.trim();
  const hasDraftEdits = draftBodyChanged || draftSubjectChanged;
  const draftBodyEmpty =
    draftEditable &&
    (activeDraft.editing || hasDraftEdits) &&
    activeDraft.body.trim().length === 0;
  const previewMessage =
    write?.message && hasDraftEdits
      ? {
          ...write.message,
          body: activeDraft.body,
          ...(supportsDraftSubject ? { subject: activeDraft.subject } : {}),
        }
      : write?.message;
  const previewWrite =
    write && hasDraftEdits && previewMessage
      ? { ...write, message: previewMessage }
      : write;
  const previewEmail = email && previewMessage ? previewMessage : email;

  const backgroundRemainingMinutes = computeBackgroundRemainingMinutes(
    card,
    now,
  );
  const expiringMinutes = (() => {
    if (state !== "pending" || !card.expires_at) return undefined;
    const expiresAtMs = Date.parse(card.expires_at);
    if (!Number.isFinite(expiresAtMs)) return undefined;
    const remaining = expiresAtMs - now;
    if (remaining <= 0 || remaining > EXPIRING_SOON_WINDOW_MS) return undefined;
    return remaining <= 60_000 ? 0 : Math.ceil(remaining / 60_000);
  })();

  async function decide(
    decision: "approve" | "deny",
    reason?: string,
    options?: {
      approvalScope?: "once" | "task" | "always";
      editedBody?: string;
      editedSubject?: string;
      remember?: boolean;
    },
  ) {
    if (submittingRef.current) return;
    if (isDecisionLapsed(card, Date.now())) {
      refreshNow();
      return;
    }
    submittingRef.current = true;
    setDecisionError(null);
    setSubmitting(true);
    try {
      const payloadDigest =
        decision === "approve"
          ? card.payload_digest?.trim() || undefined
          : undefined;
      await onDecision({
        approvalScope: isCliAction ? undefined : options?.approvalScope,
        decision,
        expectedVersion: card.version,
        feedback: reason || undefined,
        messageId,
        remember: isCliAction ? undefined : options?.remember || undefined,
        requestId: card.decision_id,
        ...(payloadDigest ? { expectedPayloadDigest: payloadDigest } : {}),
        ...(decision === "approve" && options?.editedBody !== undefined
          ? { editedBody: options.editedBody }
          : {}),
        ...(decision === "approve" && options?.editedSubject !== undefined
          ? { editedSubject: options.editedSubject }
          : {}),
      });
    } catch (error) {
      setDecisionError(
        error instanceof Error
          ? error.message
          : translate(cardsMessages.cardDecisionFailed),
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const label = t(
    isCliAction
      ? cliActionCardsMessages.labelHighRiskCliConfirmation
      : card.kind === "runtime_permission"
        ? cardsMessages.labelPermissionRequest
        : roomCreation
          ? cardsMessages.labelRoomCreation
          : card.kind === "external_access_request"
            ? cardsMessages.labelExternalAccessRequest
            : cardsMessages.labelConfirmationRequest,
  );
  const words = approvalWords(card, cliActionPresentation);
  // The title heads the box; the row then names what runs without repeating it.
  const rawSummary = approvalSummary(card, actorDisplayNames, card.title, t);
  const summary =
    simplifyApprovalCards &&
    card.runtime_permission &&
    !card.runtime_permission.computer_app
      ? {
          ...rawSummary,
          detail: t(open ? lm.approvalHideDetails : lm.approvalViewDetails),
          title:
            card.runtime_permission.title?.trim() &&
            card.runtime_permission.title.trim() !== card.title.trim()
              ? card.runtime_permission.title.trim()
              : card.runtime_permission.patch
                ? t(lm.approvalFileChangeSummary)
                : t(lm.approvalRunCommandSummary),
        }
      : rawSummary;
  const done = doneLine(state, card, words, translation);
  const screenshot = card.runtime_permission?.screenshot ? (
    <PermissionScreenshot
      canSee={owner}
      ownerName={card.decision_owner?.display_name ?? ""}
      screenshot={card.runtime_permission.screenshot}
    />
  ) : null;

  return (
    <>
      <CardBox
        heading={email ? undefined : decisionCardHeading(card, t)}
        label={label}
      >
        {isCliAction && cliActionView && cliActionPresentation ? (
          <CliActionDecisionView
            expiringMinutes={expiringMinutes}
            presentation={cliActionPresentation}
            requesterKind={card.requester?.kind === "human" ? "human" : "agent"}
            requesterName={card.requester?.display_name ?? ""}
            view={cliActionView}
          />
        ) : isCliAction ? (
          <p
            className="pb-1.5 text-xs text-app-danger"
            data-testid="cli-action-unavailable"
            role="alert"
          >
            {t(cliActionCardsMessages.frozenDetailsUnavailable)}
          </p>
        ) : previewEmail ? (
          <EmailDecisionView
            account={write?.account ?? ""}
            appKey={write?.app ?? ""}
            open={open}
            onOpenChange={setOpen}
            message={previewEmail}
          />
        ) : (
          <CardRow
            detail={summary.detail}
            icon={summary.icon}
            onToggle={() => setOpen((current) => !current)}
            open={open && !(draftEditable && activeDraft.editing)}
            title={summary.title}
          />
        )}
        <ApprovalPayloadTrustMeta
          backgroundRemainingMinutes={backgroundRemainingMinutes}
          card={card}
        />
        {draftEditable && activeDraft.editing ? (
          <DraftOutboundEditor
            body={activeDraft.body}
            disabled={submitting}
            hasEdits={hasDraftEdits}
            onBodyChange={(value) =>
              setDraftState({
                ...activeDraft,
                body: value,
              })
            }
            onReset={() =>
              setDraftState({
                ...activeDraft,
                body: originalDraftBody,
                subject: originalDraftSubject,
              })
            }
            onSubjectChange={(value) =>
              setDraftState({
                ...activeDraft,
                subject: value,
              })
            }
            subject={activeDraft.subject}
            supportsSubject={supportsDraftSubject}
          />
        ) : null}
        {/* Why the review stopped the call: what a person weighs before
            allowing it, so it stays in view. */}
        {computerApp ? (
          <div className="flex flex-wrap items-center gap-1.5 pb-1.5">
            <span className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              {t(cardsMessages.windowOnlyCapture)}
            </span>
          </div>
        ) : null}
        {card.runtime_permission?.rationale?.trim() ? (
          <p className="pb-1.5 text-xs text-app-muted [overflow-wrap:anywhere]">
            {card.runtime_permission.rationale}
          </p>
        ) : null}
        {autonomy && !isCliAction ? (
          <GraduatedAutonomyBanner
            autonomy={autonomy}
            canDecide={canDecide}
            disabled={submitting}
            isPending={state === "pending"}
            onUpgradeAutoAllow={
              autonomy.can_remember &&
              !autonomy.irreversible_boundary &&
              !autonomy.enterprise_locked
                ? () => void decide("approve", undefined, { remember: true })
                : undefined
            }
          />
        ) : null}
        {!isCliAction &&
        backgroundRemainingMinutes === undefined &&
        expiringMinutes !== undefined ? (
          <p
            className="pb-1.5 text-xs text-app-warning"
            data-testid="decision-expiry-hint"
          >
            {expiringMinutes <= 0
              ? t(cliActionCardsMessages.expiresSoon)
              : t(cliActionCardsMessages.expiresInMinutes, {
                  minutes: expiringMinutes,
                })}
          </p>
        ) : null}
        <CardRowDetails
          open={
            !email &&
            !isCliAction &&
            open &&
            !(draftEditable && activeDraft.editing)
          }
        >
          <DecisionDetailsErrorBoundary
            resetKey={`${card.decision_id}:${card.version}`}
          >
            {state === "pending" ? null : screenshot}
            {previewWrite ? (
              <ConnectorWriteDecisionView view={previewWrite} />
            ) : null}
            {card.agent_change ? (
              <AgentChangeDecisionView view={card.agent_change} />
            ) : null}
            {card.runtime_permission ? (
              <RuntimePermissionDecisionView view={card.runtime_permission} />
            ) : null}
            {card.room_creation ? (
              <RoomCreationDecisionView
                actorDisplayNames={actorDisplayNames}
                view={card.room_creation}
              />
            ) : null}
            {card.external_access_request ? (
              <ExternalAccessRequestDecisionView
                view={card.external_access_request}
              />
            ) : null}
          </DecisionDetailsErrorBoundary>
        </CardRowDetails>
        {state === "pending" && screenshot ? (
          <div className="pb-2">{screenshot}</div>
        ) : null}
        {canDecide &&
        !isCliAction &&
        write?.can_remember &&
        autonomy?.can_remember !== false &&
        !autonomy?.irreversible_boundary &&
        !autonomy?.enterprise_locked ? (
          <p
            className="pb-1.5 text-xs text-app-muted [overflow-wrap:anywhere]"
            data-testid="connector-remember-scope-hint"
          >
            {card.requester?.display_name?.trim()
              ? t(cardsMessages.connectorRememberScopeForAgent, {
                  agent: card.requester.display_name.trim(),
                  app: connectedAppDisplayName(write.app),
                })
              : t(cardsMessages.connectorRememberScope, {
                  app: connectedAppDisplayName(write.app),
                })}
          </p>
        ) : null}
        {canDecide ? (
          draftEditable ? (
            <CardActions>
              <DraftOutboundActions
                approveRisk={words.approveRisk}
                denyRisk={words.denyRisk}
                disabled={submitting}
                editing={activeDraft.editing}
                hasEdits={hasDraftEdits}
                onDiscard={() => void decide("deny")}
                onSend={() =>
                  void decide("approve", undefined, {
                    ...(draftBodyChanged
                      ? { editedBody: activeDraft.body }
                      : {}),
                    ...(draftSubjectChanged
                      ? { editedSubject: activeDraft.subject.trim() }
                      : {}),
                  })
                }
                onToggleEdit={() => {
                  const nextEditing = !activeDraft.editing;
                  if (!nextEditing && !email) {
                    setOpen(true);
                  }
                  setDraftState({
                    ...activeDraft,
                    editing: nextEditing,
                  });
                }}
                sendDisabled={draftBodyEmpty}
              />
            </CardActions>
          ) : (
            <ApprovalDecisionActions
              autonomy={autonomy}
              cliActionPresentation={cliActionPresentation}
              computerApp={computerApp}
              decide={decide}
              email={Boolean(email)}
              isCliAction={isCliAction}
              roomCreation={roomCreation}
              submitting={submitting}
              words={words}
              write={write}
            />
          )
        ) : done ? (
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <CardDone icon={done.icon} text={done.text} tone={done.tone} />
            {card.room_creation?.created_room_id ? (
              <div className="shrink-0 pr-2 pb-1">
                <OpenCreatedRoomLink
                  roomId={card.room_creation.created_room_id}
                  tenantId={tenantId}
                />
              </div>
            ) : canRerequestExpired && insertComposerDraft ? (
              <div className="shrink-0 pr-1 pb-1">
                <ExpiredApprovalRerequestButton
                  card={card}
                  insertComposerDraft={insertComposerDraft}
                  isCliAction={isCliAction}
                  summaryTitle={summary.title}
                />
              </div>
            ) : null}
          </div>
        ) : null}
        {decisionError ? <CardError>{decisionError}</CardError> : null}
      </CardBox>
    </>
  );
}

function ApprovalDecisionActions({
  autonomy,
  cliActionPresentation,
  computerApp,
  decide,
  email,
  isCliAction,
  roomCreation,
  submitting,
  words,
  write,
}: {
  autonomy?: CardActionAutonomy;
  cliActionPresentation?: ReturnType<typeof resolveCliActionPresentation>;
  computerApp:
    | NonNullable<DecisionMessageCard["runtime_permission"]>["computer_app"]
    | undefined;
  decide: (
    decision: "approve" | "deny",
    reason?: string,
    options?: {
      approvalScope?: "once" | "task" | "always";
      remember?: boolean;
    },
  ) => Promise<void>;
  email: boolean;
  isCliAction: boolean;
  roomCreation: boolean;
  submitting: boolean;
  words: ApprovalWords;
  write: DecisionMessageCard["connector_write"];
}) {
  const { t } = useTranslation();
  const canRememberRuntimeRule =
    !isCliAction &&
    !computerApp &&
    !write?.can_remember &&
    Boolean(
      autonomy?.can_remember &&
      !autonomy.irreversible_boundary &&
      !autonomy.enterprise_locked,
    );
  const canRememberConnectorWrite =
    !isCliAction &&
    Boolean(write?.can_remember) &&
    autonomy?.can_remember !== false &&
    !autonomy?.irreversible_boundary &&
    !autonomy?.enterprise_locked;
  return (
    <CardActions>
      {email ? (
        <div
          aria-label={t(cardsMessages.approvalActions)}
          className="flex gap-2"
          role="group"
        >
          <Button
            data-voice-risk={words.approveRisk}
            disabled={submitting}
            onClick={() => void decide("approve")}
            size="large"
            tone="primary"
          >
            {t(words.approve)}
          </Button>
          <Button
            data-voice-risk={words.denyRisk}
            disabled={submitting}
            onClick={() => void decide("deny")}
            size="large"
            tone="ghost"
          >
            {t(words.deny)}
          </Button>
        </div>
      ) : (
        <DecisionActions
          allowDenyReason={!computerApp}
          approveLabel={t(words.approve)}
          approveRisk={words.approveRisk}
          approveTone={
            isCliAction
              ? (cliActionPresentation?.approveTone ?? "danger")
              : "primary"
          }
          denyLabel={t(words.deny)}
          denyRisk={words.denyRisk}
          disabled={submitting}
          onApprove={() =>
            void decide(
              "approve",
              undefined,
              computerApp ? { approvalScope: "task" } : undefined,
            )
          }
          onApproveRemember={
            isCliAction
              ? undefined
              : canRememberConnectorWrite
                ? () => void decide("approve", undefined, { remember: true })
                : computerApp?.can_remember
                  ? () =>
                      void decide("approve", undefined, {
                        approvalScope: "always",
                      })
                  : canRememberRuntimeRule
                    ? () =>
                        void decide("approve", undefined, { remember: true })
                    : undefined
          }
          onDeny={(reason) => void decide("deny", reason)}
          reasonRequired={roomCreation}
          rememberLabel={
            isCliAction
              ? undefined
              : canRememberConnectorWrite && write
                ? t(cardsMessages.alwaysAllowApp, {
                    app: connectedAppDisplayName(write.app),
                  })
                : computerApp?.can_remember
                  ? t(cardsMessages.alwaysAllowApp, {
                      app: computerApp.app_name || computerApp.bundle_id,
                    })
                  : canRememberRuntimeRule
                    ? t(graduatedAutonomyMessages.rememberRuleForType)
                    : undefined
          }
          requireSecondConfirm={
            isCliAction
              ? (cliActionPresentation?.requireSecondConfirm ?? true)
              : false
          }
          secondConfirmCancelLabel={
            isCliAction ? t(commonMessages.cancel) : undefined
          }
          secondConfirmLabel={
            isCliAction
              ? t(cliActionCardsMessages.secondConfirmSubmit)
              : undefined
          }
          secondConfirmPrompt={
            isCliAction
              ? t(cliActionCardsMessages.secondConfirmPrompt)
              : undefined
          }
          secondConfirmRisk={isCliAction ? "never" : undefined}
        />
      )}
    </CardActions>
  );
}

function isDecisionLapsed(card: DecisionMessageCard, now: number): boolean {
  if (card.expires_at === undefined) return false;
  const parsed = Date.parse(card.expires_at);
  if (!Number.isFinite(parsed)) {
    // Fail closed for Tier C CLI confirmations when expires_at is malformed.
    return isCliActionConfirmationCard(card);
  }
  return parsed <= now;
}

function decisionState(card: DecisionMessageCard, now: number): DecisionState {
  const lapsed = isDecisionLapsed(card, now);
  if (card.kind === "runtime_permission") {
    if (card.status === "consumed") return "used";
    if (card.status === "approved") {
      if (card.answer?.approval_scope === "always") return "approved";
      return lapsed ? "expired" : "approved";
    }
  }
  switch (card.status) {
    case "approved":
    case "executing":
      return "running";
    case "succeeded":
      return "done";
    case "failed":
    case "unknown":
    case "denied":
    case "expired":
      return card.status;
    default:
      return lapsed ? "expired" : "pending";
  }
}

interface ApprovalWords {
  approve: Message<string>;
  /** What Voice Mode risks by clicking approve or deny (`data-voice-risk`). */
  approveRisk?: VoiceRisk;
  approved: Message<string>;
  deny: Message<string>;
  denyRisk?: VoiceRisk;
  denied: Message<string>;
  running: Message<string>;
}

/** The buttons and outcomes in the words of what the approval does. */
function approvalWords(
  card: DecisionMessageCard,
  cliActionPresentation?: ReturnType<typeof resolveCliActionPresentation>,
): ApprovalWords {
  if (isCliActionConfirmationCard(card)) {
    return {
      approve:
        cliActionPresentation?.approve ??
        cliActionCardsMessages.unknownActionApprove,
      approveRisk: "never",
      approved:
        cliActionPresentation?.approved ?? cliActionCardsMessages.executed,
      deny:
        cliActionPresentation?.deny ?? cliActionCardsMessages.unknownActionDeny,
      denyRisk: "never",
      denied:
        cliActionPresentation?.denied ??
        cliActionCardsMessages.unknownActionDenied,
      running:
        cliActionPresentation?.running ??
        cliActionCardsMessages.unknownActionRunning,
    };
  }
  if (card.external_access_request)
    return {
      approve: cardsMessages.grantAccess,
      approveRisk: "never",
      approved: cardsMessages.granted,
      deny: cardsMessages.decline,
      denyRisk: "never",
      denied: cardsMessages.declined,
      running: cardsMessages.grantingAccess,
    };
  if (card.room_creation)
    return {
      approve: cardsMessages.createRoom,
      approveRisk: "never",
      approved: cardsMessages.created,
      deny: cardsMessages.dontCreate,
      denyRisk: "never",
      denied: cardsMessages.notCreated,
      running: cardsMessages.creating,
    };
  if (card.agent_change?.action === "create")
    return {
      approve: cardsMessages.create,
      approveRisk: "never",
      approved: cardsMessages.created,
      deny: cardsMessages.dontCreate,
      denyRisk: "never",
      denied: cardsMessages.notCreated,
      running: cardsMessages.creating,
    };
  if (card.agent_change)
    return {
      approve: cardsMessages.apply,
      approveRisk: "never",
      approved: cardsMessages.applied,
      deny: cardsMessages.dontApply,
      denyRisk: "never",
      denied: cardsMessages.notApplied,
      running: cardsMessages.applying,
    };
  if (card.runtime_permission?.computer_app)
    return {
      approve: cardsMessages.allowForThisTask,
      approveRisk: "never",
      approved: cardsMessages.allowedForThisTask,
      deny: cardsMessages.dontAllow,
      denyRisk: "never",
      denied: cardsMessages.notAllowed,
      running: cardsMessages.running,
    };
  if (card.runtime_permission)
    return {
      approve: card.runtime_permission.autonomy
        ? graduatedAutonomyMessages.allowOnceAction
        : cardsMessages.allowOnce,
      approveRisk: "never",
      approved: cardsMessages.allowedOnce,
      deny: card.runtime_permission.autonomy
        ? graduatedAutonomyMessages.denyAction
        : cardsMessages.dontAllow,
      denyRisk: "never",
      denied: cardsMessages.notAllowed,
      running: cardsMessages.running,
    };
  if (card.connector_write?.kind === "message")
    return {
      approve: cardsMessages.send,
      approveRisk: "never",
      approved: cardsMessages.sent,
      deny: cardsMessages.dontSend,
      denyRisk: "never",
      denied: cardsMessages.notSent,
      running: cardsMessages.sending,
    };
  return {
    approve: cardsMessages.approve,
    approveRisk: "never",
    approved: cardsMessages.done,
    deny: cardsMessages.deny,
    denyRisk: "never",
    denied: cardsMessages.denied,
    running: cardsMessages.running,
  };
}

const fieldNames: Record<string, Message<string>> = {
  description: cardsMessages.agentFieldDescription,
  name: cardsMessages.agentFieldName,
  prompt: cardsMessages.agentFieldInstructions,
};

/** The one row that says what will actually run, as TeamHub froze it. */
function approvalSummary(
  card: DecisionMessageCard,
  actorDisplayNames: Readonly<Record<string, string>> = {},
  prompt: string,
  t: Translate,
): { detail?: string; icon: ReactNode; title: string } {
  const write = card.connector_write;
  if (write) {
    const source = [
      connectedAppDisplayName(write.app),
      (write.account ?? "").trim(),
    ]
      .filter(Boolean)
      .join(" · ");
    const to = Array.isArray(write.message?.to)
      ? write.message.to.join(", ")
      : undefined;
    const subject = write.message?.subject?.trim();
    const title = to ? [to, subject].filter(Boolean).join(" · ") : write.title;
    // A change titled like the bubble names its app and account instead.
    return title === prompt.trim()
      ? {
          detail: write.tool,
          icon: <ConnectedAppIcon appKey={write.app} size={16} />,
          title: source || write.tool,
        }
      : {
          detail: source,
          icon: <ConnectedAppIcon appKey={write.app} size={16} />,
          title,
        };
  }
  const permission = card.runtime_permission;
  if (permission) {
    const detail = permissionDetail(permission);
    const icon = (
      <Icon
        icon={permission.kind === "gui" ? Cursor01Icon : CommandLineIcon}
        size={16}
      />
    );
    if (permission.computer_app) {
      return {
        detail: permission.computer_app.bundle_id,
        icon,
        title:
          permission.computer_app.app_name || permission.computer_app.bundle_id,
      };
    }
    // Without a reason the bubble already reads the title; name the tool.
    return permission.title === prompt.trim()
      ? {
          detail: detail === permission.tool ? undefined : detail,
          icon,
          title: permission.tool,
        }
      : { detail, icon, title: permission.title };
  }
  const change = card.agent_change;
  if (change) {
    const create = change.action === "create";
    const changes = Array.isArray(change.changes)
      ? change.changes.filter(
          (item): item is NonNullable<typeof item> =>
            item !== null &&
            typeof item === "object" &&
            typeof item.field === "string",
        )
      : [];
    const description = changes.find(
      (item) => item.field === "description",
    )?.after;
    const changed = changes.map((item) => {
      const name = fieldNames[item.field];
      return name ? t(name) : item.field;
    });
    return {
      detail: create
        ? description || undefined
        : changed.length
          ? capitalize(changed.join(t(cardsMessages.listSeparator)))
          : undefined,
      icon: <Icon icon={create ? UserAdd01Icon : UserEdit01Icon} size={16} />,
      title: create
        ? t(cardsMessages.newAgent, { name: change.agent_name })
        : t(cardsMessages.changeAgent, { name: change.agent_name }),
    };
  }
  const externalAccess = card.external_access_request;
  if (externalAccess) {
    const providerName =
      externalAccess.provider === "slack"
        ? "Slack"
        : externalAccess.provider === "github"
          ? "GitHub"
          : externalAccess.provider === "linear"
            ? "Linear"
            : externalAccess.provider
              ? capitalize(String(externalAccess.provider))
              : "";
    return {
      detail: externalAccess.workspace_name || externalAccess.workspace_id,
      icon: <Icon icon={UserAdd01Icon} size={16} />,
      title: t(cardsMessages.externalAccessRequestSummary, {
        name: externalAccess.external_display_name,
        provider: providerName,
      }),
    };
  }
  const room = card.room_creation;
  if (room) {
    const memberIds = Array.isArray(room.member_ids) ? room.member_ids : [];
    const count = memberIds.length;
    const names = memberIds
      .map((id) => actorDisplayNames[id])
      .filter(Boolean)
      .join(t(cardsMessages.listSeparator));
    return {
      detail: names
        ? t(cardsMessages.memberCountWithNames, { count, names })
        : t(cardsMessages.memberCount, { count }),
      icon: <Icon icon={UserGroupIcon} size={16} />,
      title: t(cardsMessages.newRoom, { name: room.name }),
    };
  }
  return {
    icon: <Icon icon={HelpCircleIcon} size={16} />,
    title: card.title,
  };
}

function permissionDetail(
  view: NonNullable<DecisionMessageCard["runtime_permission"]>,
) {
  if (view.patch) {
    const { added, removed } = diffStats(view.patch);
    return `+${added} −${removed}`;
  }
  if (view.script) return view.script.path;
  if (view.page) {
    try {
      return new URL(view.page.url).host;
    } catch {
      return view.page.url;
    }
  }
  return view.tool;
}

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What takes the buttons' place once the request is no longer waiting. */
function doneLine(
  state: DecisionState,
  card: DecisionMessageCard,
  words: ApprovalWords,
  translation: Translation,
): { icon: IconSvgElement; text: string; tone: ReceiptTone } | null {
  const { t } = translation;
  const isComputerApp =
    card.kind === "runtime_permission" &&
    Boolean(card.runtime_permission?.computer_app);
  const scope = card.answer?.approval_scope;
  const approved = isComputerApp
    ? scope === "always"
      ? t(cardsMessages.alwaysAllowed)
      : scope === "task"
        ? t(cardsMessages.allowedForThisTask)
        : t(cardsMessages.allowedOnce)
    : card.kind === "runtime_permission" && scope === "always"
      ? t(cardsMessages.alwaysAllowed)
      : t(words.approved);
  const outcome = card.outcome?.trim();
  if (card.status === "succeeded" && card.outcome_code === "approved_no_op") {
    return {
      icon: AlertCircleIcon,
      text: t(approvedNoOpMessages.detail, {
        reason: approvedNoOpReason(card.outcome_reason_code, t),
      }),
      tone: "warning",
    };
  }
  switch (state) {
    case "approved":
      return {
        icon: Tick02Icon,
        text:
          scope === "always"
            ? approved
            : card.expires_at
              ? t(cardsMessages.approvedUntil, {
                  approved,
                  time: formatTime(card.expires_at, translation),
                })
              : approved,
        tone: "success",
      };
    case "used":
      return {
        icon: Tick02Icon,
        text: t(cardsMessages.approvedUsed, { approved }),
        tone: "success",
      };
    case "running":
      return { icon: Loading03Icon, text: t(words.running), tone: "muted" };
    case "done":
      return { icon: Tick02Icon, text: approved, tone: "success" };
    case "failed":
      return {
        icon: AlertCircleIcon,
        text: outcome
          ? t(cardsMessages.failedWithOutcome, { outcome })
          : t(cardsMessages.failed),
        tone: "danger",
      };
    case "unknown":
      return {
        icon: HelpCircleIcon,
        text: outcome
          ? t(cardsMessages.resultUnknownWithOutcome, { outcome })
          : t(cardsMessages.resultUnknown),
        tone: "warning",
      };
    case "denied": {
      const reason = card.answer?.comment?.trim();
      return {
        icon: Cancel01Icon,
        text: reason
          ? t(cardsMessages.deniedWithReason, {
              denied: t(words.denied),
              reason,
            })
          : t(words.denied),
        tone: "muted",
      };
    }
    case "expired":
      if (
        card.outcome_code === "withdrawn_by_agent" ||
        card.outcome_code === "stopped_by_user"
      ) {
        return {
          icon: Cancel01Icon,
          text: t(
            card.outcome_code === "withdrawn_by_agent"
              ? cardsMessages.withdrawn
              : cardsMessages.stopped,
          ),
          tone: "muted",
        };
      }
      return {
        icon: Clock01Icon,
        text: isCliActionConfirmationCard(card)
          ? t(cliActionCardsMessages.expiredNotExecuted)
          : t(cardsMessages.expired),
        tone: "muted",
      };
    default:
      return null;
  }
}

const expiryOptions: Intl.DateTimeFormatOptions = {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
};

/** In the language of the card and the viewer's time zone. */
function formatTime(value: string, translation: Translation) {
  return formatDateTime(
    value,
    expiryOptions,
    formatLocale(translation.language),
  );
}

class DecisionDetailsErrorBoundary extends Component<
  { children: ReactNode; resetKey: string },
  { hasError: boolean; resetKey: string }
> {
  override state = { hasError: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: { hasError: boolean; resetKey: string },
  ) {
    if (props.resetKey !== state.resetKey) {
      return { hasError: false, resetKey: props.resetKey };
    }
    return null;
  }

  override render() {
    if (this.state.hasError) {
      return null;
    }
    return this.props.children;
  }
}
