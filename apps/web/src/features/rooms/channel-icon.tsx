import { renderChannelBrandSvg } from "./side-chat/another-me-channels-lingerx/channel-registry";

interface ChannelBrandIconProps {
  channel: string;
  size?: number;
  className?: string;
}

/** Crisp brand badge icon for all 9 personal IM channels. */
export function ChannelBrandIcon({
  channel,
  size = 16,
  className = "",
}: ChannelBrandIconProps) {
  return renderChannelBrandSvg({ channel, className, size });
}
