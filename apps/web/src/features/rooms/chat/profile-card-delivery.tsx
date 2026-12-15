import { useEffect, type ReactNode } from "react";

import {
  MessageCardBody,
  type MessageCardProps,
  type ProfileCardInfo,
} from "./message-card";
import { useProfileCardContent } from "./profile-card-content";

export function ProfileCardDelivery({
  onOwnProfileChange,
  ...props
}: MessageCardProps & {
  readonly profile: ProfileCardInfo;
  readonly children: ReactNode;
  readonly onOwnProfileChange?: (isOwnProfile: boolean) => void;
}) {
  const content = useProfileCardContent({
    children: props.profileChildren ?? props.children,
    tenantId: props.profile.tenantId,
    roomId: props.profile.roomId,
    authorId: props.profile.authorId,
  });
  useEffect(() => {
    onOwnProfileChange?.(content.isOwnProfileDelivery);
  }, [content.isOwnProfileDelivery, onOwnProfileChange]);
  return (
    <MessageCardBody
      {...props}
      profile={content.isOwnProfileDelivery ? props.profile : undefined}
      profileContent={content}
    />
  );
}
