import { createDocumentTestRuntime } from "@/test/document-scenarios";
import { acceptRoomMessages } from "@/test/teamhub-test-runtime";
import type {
  TeamHubActor,
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { panelTabKey, type PanelTab } from "./panel-tab-types";

export function threadTab(
  messageId: string,
  title: string,
  lastActivatedAt: number,
): PanelTab {
  return {
    id: panelTabKey("thread", { anchorMessageId: messageId }),
    kind: "thread",
    anchorMessageId: messageId,
    title,
    lastActivatedAt,
  };
}

export const titles: Record<string, string> = {
  "msg-a": "Alpha task",
  "msg-b": "Beta task",
  "msg-c": "Gamma task",
  "msg-d": "Delta task",
  "msg-e": "Epsilon task",
};

export function taskFor(id: string) {
  return {
    anchorMessage: message(id, titles[id] ?? id),
  };
}

export const codex: TeamHubActorRef = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent",
  tenant_id: "tenant-1",
};

export const codexActor: TeamHubActor = {
  ...codex,
  created_at: "2026-07-23T10:00:00Z",
};

export function message(id: string, body: string): TeamHubMessage {
  return {
    attachments: [],
    author: codex,
    created_at: "2026-07-23T10:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-1",
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-1",
  };
}

// Thread tabs create-or-get their Thread Room as soon as they mount.
export function threadTestRuntime() {
  const runtime = createDocumentTestRuntime();
  acceptRoomMessages(runtime);
  return runtime;
}
