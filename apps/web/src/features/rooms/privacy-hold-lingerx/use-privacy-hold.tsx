import { useQueryClient } from "@tanstack/react-query";
import {
  useLayoutEffect,
  useMemo,
  useReducer,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { TeamHubRoomMember } from "@/features/teamhub/teamhub-types";
import type { MessageComposerHandle } from "../chat/message-composer";
import { getLocalQueueAuthEpoch, subscribeQueueAuth } from "../room-drafts";
import { onMembershipChange, roster } from "./membership";
import { PrivacyBanner } from "./privacy-banner";

export function usePrivacyHold({
  accountId,
  tenantId,
  roomId,
  threadId,
  sideChatId,
  actorId,
  enabled,
  members,
  hasDraft,
  composer,
  embeddedBanner = false,
  onDismiss,
}: {
  accountId: string;
  tenantId: string;
  roomId: string;
  threadId?: string;
  sideChatId?: string | null;
  actorId?: string;
  enabled: boolean;
  members: readonly TeamHubRoomMember[];
  hasDraft: boolean;
  composer: RefObject<MessageComposerHandle | null>;
  embeddedBanner?: boolean;
  onDismiss: (action: "edit" | "cancel") => void;
}) {
  const client = useQueryClient();
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const auth = useSyncExternalStore(
    subscribeQueueAuth,
    getLocalQueueAuthEpoch,
    getLocalQueueAuthEpoch,
  );
  const key = JSON.stringify([
    accountId,
    tenantId,
    roomId,
    threadId,
    sideChatId,
    actorId,
    auth,
    enabled,
  ]);
  const gate = useMemo(
    () => ({
      key,
      live: false,
      hasDraft: false,
      held: false,
      generation: 0,
      name: "",
      seen: new Map<string, string>(),
      awaiting: new Map<string, string>(),
    }),
    [key],
  );
  const audience = useMemo(
    () => (enabled ? roster(members) : undefined),
    [enabled, members],
  );
  useLayoutEffect(() => {
    gate.live = true;
    const stop = onMembershipChange((event) => {
      if (
        !enabled ||
        !gate.live ||
        auth !== getLocalQueueAuthEpoch() ||
        event.client !== client ||
        event.tenantId !== tenantId ||
        event.roomId !== roomId ||
        event.actorId !== actorId
      )
        return;
      const { actor, joined_at } = event.member;
      if (event.removed) {
        gate.awaiting.delete(actor.id);
        gate.name = "";
        gate.generation++;
        refresh();
        return;
      }
      if (
        gate.seen.get(actor.id) === joined_at ||
        gate.awaiting.get(actor.id) === joined_at
      )
        return;
      gate.awaiting.set(actor.id, joined_at);
      gate.generation++;
      gate.name = actor.display_name;
      gate.held = gate.hasDraft;
      refresh();
    });
    return () => {
      gate.live = false;
      stop();
    };
  }, [gate, enabled, auth, actorId, client, roomId, tenantId]);
  useLayoutEffect(() => {
    gate.hasDraft = hasDraft;
    if (!hasDraft && gate.held) {
      gate.held = false;
      refresh();
    }
    if (!enabled) return;
    for (const { actor, joined_at } of members) {
      if (gate.awaiting.get(actor.id) === joined_at) {
        gate.awaiting.delete(actor.id);
        refresh();
      } else if (gate.seen.size && gate.seen.get(actor.id) !== joined_at) {
        gate.generation++;
        gate.name = actor.display_name;
        gate.held = hasDraft;
        refresh();
      }
    }
    gate.seen = new Map(
      members.map((member) => [member.actor.id, member.joined_at]),
    );
  }, [gate, enabled, hasDraft, members]);
  const generation = gate.generation;
  const ready = () =>
    gate.live &&
    auth === getLocalQueueAuthEpoch() &&
    generation === gate.generation &&
    !gate.awaiting.size;
  // A queued send has its own reviewed item and version. A retry of the
  // composer may bypass queue routing too, but has no queue validator.
  const allowed = (queued?: () => boolean) =>
    !enabled || (ready() && (queued ? queued() : !gate.held));
  function finish(action: "send" | "edit" | "cancel") {
    if (
      !gate.held ||
      !gate.live ||
      auth !== getLocalQueueAuthEpoch() ||
      generation !== gate.generation ||
      (action === "send" && !ready())
    )
      return;
    gate.held = false;
    gate.name = "";
    refresh();
    if (action === "send") void composer.current?.submitDraft?.();
    else {
      onDismiss(action);
      if (action === "edit") composer.current?.focus();
      else composer.current?.clearDraft();
    }
  }
  return {
    audience,
    allowed,
    ready,
    name: gate.name,
    waiting: gate.awaiting.size > 0,
    held: gate.held,
    banner: gate.held ? (
      <PrivacyBanner
        name={gate.name}
        disabled={gate.awaiting.size > 0}
        embedded={embeddedBanner}
        onContinue={() => finish("send")}
        onEdit={() => finish("edit")}
        onCancel={() => finish("cancel")}
      />
    ) : null,
  };
}
