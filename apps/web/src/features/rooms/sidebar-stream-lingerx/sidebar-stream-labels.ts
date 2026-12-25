import type { Message } from "@/i18n/messages";

import { sidebarStreamMessages as m } from "./sidebar-stream.messages";
import type { BuiltinVisibilitySectionId } from "./sidebar-stream-storage";
import type { StatusStreamBucketId } from "./status-stream-model";

const BUILTIN_SECTION_MESSAGE: Readonly<
  Record<BuiltinVisibilitySectionId, Message<string>>
> = {
  agents: m.sectionAgents,
  archived: m.sectionArchived,
  groups: m.sectionGroups,
  pinned: m.sectionPinned,
  running: m.sectionRunning,
  snoozed: m.sectionSnoozed,
};

const STATUS_BUCKET_MESSAGE: Readonly<
  Record<StatusStreamBucketId, Message<string>>
> = {
  done: m.bucketDone,
  "in-progress": m.bucketInProgress,
  "needs-attention": m.bucketNeedsAttention,
};

export function resolveBuiltinSectionMessage(
  id: BuiltinVisibilitySectionId,
): Message<string> {
  return BUILTIN_SECTION_MESSAGE[id];
}

export function resolveStatusBucketMessage(
  id: StatusStreamBucketId,
): Message<string> {
  return STATUS_BUCKET_MESSAGE[id];
}
