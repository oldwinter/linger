import { lazy, Suspense, useEffect, useRef } from "react";
import { useLocation } from "react-router";

import { FileDropTarget } from "@/components/ui/file-drop-target";
import { WorkItemCreateDialog } from "@/features/work-items/work-item-create-dialog";
import { messageWorkItemDraft } from "@/features/work-items/work-item-create-draft";
import { useT } from "@/i18n/use-translation";

import { useRoomOutletContext } from "../room-connectivity";
import { composerMessages } from "./composer.messages";
import { MessageForwardDialog } from "./message-forward-dialog";
import { RoomReadStateSync } from "./room-read-state-sync";
import { AnotherMeIntro } from "./another-me-intro";
import { MessageVoiceSelectionControl } from "./voice-mode/message-voice-selection-control";
import { useRoomChatData } from "./use-room-chat-data";
import { useRoomChatConversationState } from "./use-room-chat-conversation-state";
import { useRoomChatTimelineActions } from "./use-room-chat-timeline-actions";
import { RoomChatTimelineSection } from "./room-chat-timeline-section";
import { RoomChatComposerSection } from "./room-chat-composer-section";
import { ReadAloudMiniBar } from "./read-aloud-mini-bar";

const TaskConversationDialog = lazy(async () => {
  const module =
    await import("../task-sidebar/adapters/task-conversation-dialog");
  return { default: module.TaskConversationDialog };
});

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
  const { currentActor, interactions, onboarding, timeline } = state;
  const { registerComposerDraftInserter } = useRoomOutletContext();
  const location = useLocation();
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
    if (markedRoomIdRef.current === roomId) return;
    markedRoomIdRef.current = roomId;
    performance.mark("room.chat_ready");
  }, [roomId]);
  return (
    <div className="room-chat-layout flex min-h-0 flex-1">
      {onboarding.introPlaying && onboarding.agent ? (
        <AnotherMeIntro
          agent={onboarding.agent}
          humanName={currentActor?.display_name ?? ""}
          onDone={onboarding.finishIntro}
        />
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
        className="room-chat-column relative flex min-h-0 min-w-0 flex-1 flex-col"
        key={`${tenantId}/${roomId}`}
        onFiles={(files) => {
          interactions.composerRef.current?.addFiles(files);
        }}
        subtitle={t(composerMessages.dropFilesLimit)}
        testId="room-chat-file-drop-target"
        title={t(composerMessages.dropFilesTitle)}
      >
        <RoomChatTimelineSection actions={actions} data={data} state={state} />
        {forwardMessage ? (
          <MessageForwardDialog
            client={client}
            message={forwardMessage}
            onClose={() => setForwardMessage(null)}
            tenantId={tenantId}
          />
        ) : null}
        {createIssueMessage ? (
          <WorkItemCreateDialog
            initial={messageWorkItemDraft({
              authorName:
                actions.actorDisplayNames[createIssueMessage.author.id] ??
                createIssueMessage.author.display_name,
              createdAt: createIssueMessage.created_at,
              message: createIssueMessage.raw_message,
              roomId: createIssueMessage.room_id,
            })}
            onClose={() => setCreateIssueMessage(null)}
            rooms={[{ id: room.id, kind: room.kind, name: room.name }]}
            tenantId={tenantId}
          />
        ) : null}
        <MessageVoiceSelectionControl root={timeline.timelineElement} />
        <div>
          <ReadAloudMiniBar
            className={
              data.room.participation === "left" ||
              actions.directPeerState.deleted
                ? "pb-2"
                : undefined
            }
            onJumpToMessage={(messageId) => {
              const escaped =
                typeof CSS !== "undefined" && typeof CSS.escape === "function"
                  ? CSS.escape(messageId)
                  : messageId.replace(/"/g, '\\"');
              const target =
                timeline.timelineElement?.querySelector<HTMLElement>(
                  `[data-message-id="${escaped}"]`,
                );
              target?.scrollIntoView?.({
                behavior: "smooth",
                block: "center",
              });
            }}
            readAloud={state.readAloud}
            showAutoReadPill={
              data.room.participation !== "left" &&
              !actions.directPeerState.deleted
            }
            tenantId={tenantId}
          />
          <RoomChatComposerSection
            actions={actions}
            data={data}
            state={state}
          />
        </div>
        <RoomReadStateSync
          roomId={roomId}
          tenantId={tenantId}
          throughRoomSeq={data.lastAppliedRoomSeq}
        />
      </FileDropTarget>
    </div>
  );
}
