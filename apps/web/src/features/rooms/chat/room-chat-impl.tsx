import "@/app/room-chat-surface.css";
import { lazy, Suspense, useEffect, useMemo, useRef } from "react";
import { useLocation } from "react-router";

import { useInterfaceMode } from "../interface-mode/workspace-context";
import { isProfileSetupCard } from "./use-paced-setup-messages";
import { FileDropTarget } from "@/components/ui/file-drop-target";
import { messageWorkItemDraft } from "@/features/work-items/work-item-create-draft";
import { useT } from "@/i18n/use-translation";

import { useRoomOutletContext } from "../room-connectivity";
import { composerMessages } from "./composer.messages";
import { selectActiveRoomMcpDiagnosis } from "./mcp-diagnosis-lingerx/mcp-diagnosis-state";
import { RoomReadStateSync } from "./room-read-state-sync";
import { useOptionalVoiceMaterials as readVoiceMaterials } from "./voice-mode/voice-materials-context";
import { useOptionalVoiceModeSession } from "./voice-mode/voice-mode-session";
import { useRoomTransientState } from "./use-room-transient-state";
import { useRoomChatData } from "./use-room-chat-data";
import { useRoomChatConversationState } from "./use-room-chat-conversation-state";
import { useRoomChatTimelineActions } from "./use-room-chat-timeline-actions";
import { RoomChatTimelineSection } from "./room-chat-timeline-section";
import { ApprovalKeyboardHost } from "../cards/approval-ux-lingerx/approval-keyboard-host";
import { MediaAnnotationHost } from "../media-annotation-lingerx/media-annotation-context";
import { ReadAloudRoomDock } from "../read-aloud-lingerx/read-aloud-slot";
import type { DecisionDraftSelection } from "@/features/helpers/helper-selection-control";

const LazyAnotherMeIntro = lazy(async () => ({
  default: (await import("./another-me-intro")).AnotherMeIntro,
}));

const LazyMessageVoiceSelectionControl = lazy(async () => ({
  default: (await import("./voice-mode/message-voice-selection-control"))
    .MessageVoiceSelectionControl,
}));

const MessageForwardDialog = lazy(async () => {
  const module = await import("./message-forward-dialog");
  return { default: module.MessageForwardDialog };
});

const WorkItemCreateDialog = lazy(async () => {
  const module = await import("@/features/work-items/work-item-create-dialog");
  return { default: module.WorkItemCreateDialog };
});

const TaskConversationDialog = lazy(async () => {
  const module =
    await import("../task-sidebar/adapters/task-conversation-dialog");
  return { default: module.TaskConversationDialog };
});
const LazyHelperMessageSelectionControl = lazy(async () => ({
  default: (await import("@/features/helpers/helper-selection-control"))
    .HelperMessageSelectionControl,
}));
const LazyDecisionDraftDialog = lazy(async () => ({
  default: (
    await import("@/features/helpers/decision-drafts/decision-draft-dialog")
  ).DecisionDraftDialog,
}));
type RoomChatComposerModule = typeof import("./room-chat-composer-section");

let roomChatComposerLoaderForTest:
  | (() => Promise<RoomChatComposerModule>)
  | null = null;

function createLazyRoomChatComposerSection() {
  return lazy(async () => ({
    default: (
      await (import.meta.env.MODE === "test" && roomChatComposerLoaderForTest
        ? roomChatComposerLoaderForTest()
        : import("./room-chat-composer-section"))
    ).RoomChatComposerSection,
  }));
}

let LazyRoomChatComposerSection = createLazyRoomChatComposerSection();

export function setRoomChatComposerLoaderForTest(
  loader: (() => Promise<RoomChatComposerModule>) | null,
): void {
  roomChatComposerLoaderForTest = loader;
  LazyRoomChatComposerSection = createLazyRoomChatComposerSection();
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    if (roomChatComposerLoaderForTest !== null) {
      roomChatComposerLoaderForTest = null;
      LazyRoomChatComposerSection = createLazyRoomChatComposerSection();
    }
  });
}
const LazySimpleChatActionStrip = lazy(() =>
  import("@/features/action-home/action-home-hosts").then((mod) => ({
    default: mod.SimpleChatActionStrip,
  })),
);

const LazyMcpMissingDiagnosisBar = lazy(async () => ({
  default: (await import("./mcp-diagnosis-lingerx/mcp-missing-diagnosis-bar"))
    .McpMissingDiagnosisBar,
}));

export function RoomChatImpl() {
  const t = useT();
  // The sub-hooks run in this order so their effects keep the order the Room
  // chat relies on: data reads, then conversation state, then actions.
  const data = useRoomChatData();
  const state = useRoomChatConversationState(data);
  const actions = useRoomChatTimelineActions(data, state);
  const {
    client,
    createIssueMessage,
    forwardMessage,
    room,
    roomId,
    setCreateIssueMessage,
    setForwardMessage,
    tenantId,
  } = data;
  const {
    agentStreaming,
    conversation,
    currentActor,
    dock,
    interactions,
    onboarding,
    timeline,
  } = state;
  const mcpDiagnosis = useMemo(
    () =>
      selectActiveRoomMcpDiagnosis({
        runStatuses: conversation.streamingRunStatuses,
        runtimePresentationEventsByRunStatusId:
          agentStreaming.runtimePresentationEventsByRunStatusId,
      }),
    [
      agentStreaming.runtimePresentationEventsByRunStatusId,
      conversation.streamingRunStatuses,
    ],
  );
  const {
    onSaveHelperSnippet,
    registerComposerDraftInserter,
    registerComposerFocuser,
  } = useRoomOutletContext();
  const voiceModeSession = useOptionalVoiceModeSession();
  const voiceMaterials = readVoiceMaterials();
  const voiceSelectionActive = Boolean(voiceModeSession?.session);
  const voiceMaterialsActive = voiceMaterials?.voiceModeEntered === true;
  const location = useLocation();
  const mode = useInterfaceMode();
  const simpleAgentChat = Boolean(
    mode?.simple &&
    !room.archived_at &&
    !room.direct_peer_archived &&
    !room.channel &&
    !room.side_chat_of_room_id &&
    room.kind === "direct" &&
    room.direct_peer?.kind === "agent",
  );
  const anotherMe = mode?.anotherMeRoomId
    ? mode.anotherMeRoomId === room.id
    : actions.directAgentRegistration?.agent_type === "anotherme";
  const initialChat = Boolean(
    simpleAgentChat &&
    anotherMe &&
    !data.linkedMessageId &&
    !state.agentStreaming.runStatuses.length &&
    (state.orderedMessages.length === 0 ||
      (state.orderedMessages.some(isProfileSetupCard) &&
        state.orderedMessages.every(
          (message) =>
            message.author.id === room.direct_peer?.id &&
            (!message.card || isProfileSetupCard(message)),
        ))),
  );
  const [canStart, handleStarterAvailabilityChange] = useRoomTransientState(
    tenantId,
    roomId,
    false,
  );
  const [decisionDraftSelection, handleDecisionDraftSelection] =
    useRoomTransientState<DecisionDraftSelection | null>(
      tenantId,
      roomId,
      null,
    );
  const focusedRouteKeyRef = useRef<string | null>(null);
  const markedRoomIdRef = useRef<string | null>(null);
  useEffect(() => {
    const navState = location.state as { focusComposer?: boolean } | null;
    if (
      !navState?.focusComposer ||
      focusedRouteKeyRef.current === location.key
    ) {
      return;
    }
    focusedRouteKeyRef.current = location.key;
    interactions.composerRef.current?.focus();
  }, [interactions.composerRef, location.key, location.state]);
  useEffect(() => {
    if (!registerComposerDraftInserter) return;
    registerComposerDraftInserter((text) => {
      if (!interactions.composerRef.current) return false;
      interactions.composerRef.current.restoreDraft({ body: text });
      return true;
    });
    return () => {
      registerComposerDraftInserter(null);
    };
  }, [interactions.composerRef, registerComposerDraftInserter]);
  useEffect(() => {
    if (!registerComposerFocuser) return;
    registerComposerFocuser(() => {
      if (!interactions.composerRef.current) return false;
      interactions.composerRef.current.focus();
      return true;
    });
    return () => {
      registerComposerFocuser(null);
    };
  }, [interactions.composerRef, registerComposerFocuser]);
  useEffect(() => {
    if (markedRoomIdRef.current === roomId) return;
    markedRoomIdRef.current = roomId;
    performance.mark("room.chat_ready");
  }, [roomId]);
  const canAnnotateMedia = Boolean(
    !room.channel &&
    !room.archived_at &&
    !room.direct_peer_archived &&
    room.participation !== "left",
  );
  return (
    <ApprovalKeyboardHost
      hasSelectedContextMessages={
        interactions.selectedContextMessages.length > 0
      }
      roomId={roomId}
      tenantId={tenantId}
      voiceActive={voiceSelectionActive || voiceMaterialsActive}
    >
      <MediaAnnotationHost
        composerRef={interactions.composerRef}
        enabled={canAnnotateMedia}
      >
        <div
          className={`room-chat-layout flex min-h-0 min-w-0 flex-1 ${initialChat ? "first-chat flex-col overflow-x-hidden overflow-y-auto" : ""}`}
        >
          {onboarding.introPlaying && onboarding.agent ? (
            <Suspense fallback={null}>
              <LazyAnotherMeIntro
                agent={onboarding.agent}
                humanName={currentActor?.display_name ?? ""}
                onDone={onboarding.finishIntro}
              />
            </Suspense>
          ) : null}
          {actions.arrivedTask ? (
            <Suspense fallback={null}>
              <TaskConversationDialog
                onClose={actions.clearArrivedTask}
                originRoomId={roomId}
                taskId={actions.arrivedTask.id}
                tenantId={tenantId}
                title={actions.arrivedTask.title}
              />
            </Suspense>
          ) : null}
          <FileDropTarget
            canAccept={() =>
              interactions.composerRef.current?.canAcceptFiles() ?? false
            }
            className={`room-chat-column relative flex min-w-0 flex-col ${initialChat ? "my-auto w-full shrink-0 pt-5" : "min-h-0 flex-1"}`}
            key={`${tenantId}/${roomId}`}
            onFiles={(files) => {
              interactions.composerRef.current?.addFiles(files);
            }}
            subtitle={t(composerMessages.dropFilesLimit)}
            testId="room-chat-file-drop-target"
            title={t(composerMessages.dropFilesTitle)}
          >
            {simpleAgentChat &&
            !initialChat &&
            state.orderedMessages.length > 0 ? (
              <Suspense fallback={null}>
                <LazySimpleChatActionStrip tenantId={tenantId} />
              </Suspense>
            ) : null}
            <div className={initialChat ? "hidden" : "contents"}>
              <RoomChatTimelineSection
                canStart={canStart}
                actions={actions}
                data={data}
                showHelperIntro={simpleAgentChat && !anotherMe}
                state={state}
              />
            </div>
            {forwardMessage ? (
              <Suspense fallback={null}>
                <MessageForwardDialog
                  client={client}
                  key={`${roomId}:${forwardMessage.id}`}
                  message={forwardMessage}
                  onClose={() => setForwardMessage(null)}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {createIssueMessage ? (
              <Suspense fallback={null}>
                <WorkItemCreateDialog
                  initial={messageWorkItemDraft({
                    authorName:
                      actions.actorDisplayNames[createIssueMessage.author.id] ??
                      createIssueMessage.author.display_name,
                    createdAt: createIssueMessage.created_at,
                    message: createIssueMessage.raw_message,
                    roomId: createIssueMessage.room_id,
                  })}
                  key={`${roomId}:${createIssueMessage.id}`}
                  onClose={() => setCreateIssueMessage(null)}
                  rooms={[{ id: room.id, kind: room.kind, name: room.name }]}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {voiceMaterialsActive ? (
              <Suspense fallback={null}>
                <LazyMessageVoiceSelectionControl
                  root={timeline.timelineElement}
                />
              </Suspense>
            ) : null}
            {!room.archived_at &&
            !room.direct_peer_archived &&
            !voiceSelectionActive ? (
              <Suspense fallback={null}>
                <LazyHelperMessageSelectionControl
                  enabled
                  onCreateDecisionDraft={handleDecisionDraftSelection}
                  onSaveSelection={onSaveHelperSnippet}
                  roomId={roomId}
                  root={timeline.timelineElement}
                />
              </Suspense>
            ) : null}
            {decisionDraftSelection ? (
              <Suspense fallback={null}>
                <LazyDecisionDraftDialog
                  initialSelection={decisionDraftSelection}
                  key={roomId}
                  onClose={() => handleDecisionDraftSelection(null)}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            <ReadAloudRoomDock roomId={roomId} tenantId={tenantId} />
            {mcpDiagnosis ? (
              <Suspense fallback={null}>
                <LazyMcpMissingDiagnosisBar
                  diagnosis={mcpDiagnosis}
                  onRetry={
                    mcpDiagnosis.retryable &&
                    mcpDiagnosis.retryRunId &&
                    dock.redeliverRoomRun
                      ? async () => {
                          await dock.redeliverRoomRun?.(
                            mcpDiagnosis.retryRunId!,
                          );
                        }
                      : undefined
                  }
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            <Suspense fallback={null}>
              <LazyRoomChatComposerSection
                onStarterAvailabilityChange={handleStarterAvailabilityChange}
                actions={actions}
                data={data}
                state={state}
                initialChat={initialChat}
              />
            </Suspense>
            <RoomReadStateSync
              roomId={roomId}
              tenantId={tenantId}
              throughRoomSeq={data.lastAppliedRoomSeq}
            />
          </FileDropTarget>
        </div>
      </MediaAnnotationHost>
    </ApprovalKeyboardHost>
  );
}
