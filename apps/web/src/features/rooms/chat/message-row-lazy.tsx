import { lazy, Suspense, type ComponentProps } from "react";

import { MessageFileItemSkeleton } from "../files/message-file-item-skeleton";

const LazyMessageHtmlFragment = lazy(async () => ({
  default: (await import("./message-html-fragment")).MessageHtmlFragment,
}));

export const LazyMessageReactionPicker = lazy(async () => ({
  default: (await import("./message-reactions/message-reaction-picker"))
    .MessageReactionPicker,
}));

export const LazyMessageMailCanvas = lazy(async () => ({
  default: (await import("./message-mail-canvas")).MessageMailCanvas,
}));

const LazyMessageMeetingNotes = lazy(async () => ({
  default: (await import("./message-meeting-notes")).MessageMeetingNotes,
}));

const LazyMessageFileAttachment = lazy(async () => ({
  default: (await import("../files/message-file-attachment"))
    .MessageFileAttachment,
}));

const LazyMessageFileItem = lazy(async () => ({
  default: (await import("../files/message-file-item")).MessageFileItem,
}));

const LazyMessageReactionBar = lazy(async () => ({
  default: (await import("./message-reactions/message-reaction-bar"))
    .MessageReactionBar,
}));

export function SuspendedMessageFileAttachment(
  props: ComponentProps<typeof LazyMessageFileAttachment>,
) {
  return (
    <Suspense fallback={<MessageFileItemSkeleton name={props.filename} />}>
      <LazyMessageFileAttachment {...props} />
    </Suspense>
  );
}

export function SuspendedMessageFileItem(
  props: ComponentProps<typeof LazyMessageFileItem>,
) {
  return (
    <Suspense fallback={<MessageFileItemSkeleton name={props.name} />}>
      <LazyMessageFileItem {...props} />
    </Suspense>
  );
}

export function SuspendedMessageReactionBar(
  props: ComponentProps<typeof LazyMessageReactionBar>,
) {
  return (
    <Suspense fallback={null}>
      <LazyMessageReactionBar {...props} />
    </Suspense>
  );
}

export function SuspendedMessageHtmlFragment(
  props: ComponentProps<typeof LazyMessageHtmlFragment>,
) {
  return (
    <Suspense fallback={null}>
      <LazyMessageHtmlFragment {...props} />
    </Suspense>
  );
}

export function SuspendedMessageMeetingNotes(
  props: ComponentProps<typeof LazyMessageMeetingNotes>,
) {
  return (
    <Suspense fallback={null}>
      <LazyMessageMeetingNotes {...props} />
    </Suspense>
  );
}
