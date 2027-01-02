import { useQuery } from "@tanstack/react-query";
import { Message01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { sanitizeClientSvgDataUrl } from "@/features/local-computer/local-plugin-brand";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  normalizeChannelProvider,
  renderChannelBrandSvg,
} from "./side-chat/another-me-channels-lingerx/channel-registry";

export const channelsQueryKey = ["teamhub", "im-channels"] as const;
interface ChannelBrandIconProps {
  channel: string;
  size?: number;
  className?: string;
}

/** Crisp brand badge icon for built-in personal IM and plugin channels. */
export function ChannelBrandIcon({
  channel,
  size = 16,
  className = "",
}: ChannelBrandIconProps) {
  const safeChannel = typeof channel === "string" ? channel.trim() : "";
  if (normalizeChannelProvider(safeChannel)) {
    return renderChannelBrandSvg({ channel: safeChannel, className, size });
  }

  if (safeChannel && !safeChannel.startsWith("plugin.")) {
    return (
      <ServerChannelIcon
        channel={safeChannel}
        size={size}
        className={className}
      />
    );
  }
  return <GenericChannelIcon size={size} className={className} />;
}

function ServerChannelIcon({
  channel,
  size,
  className,
}: Required<ChannelBrandIconProps>) {
  const { client } = useTeamHubRuntime();
  const { data: icon } = useQuery({
    queryKey: channelsQueryKey,
    queryFn: () => teamHubData(client.api.GET("/v0/channels")),
    staleTime: 60_000,
    retry: false,
    select: (data) =>
      sanitizeClientSvgDataUrl(
        Array.isArray(data?.plugins)
          ? data.plugins.find((p) => p?.id === channel)?.icon_svg
          : undefined,
      ),
  });
  if (icon)
    return (
      <img alt="" className={className} width={size} height={size} src={icon} />
    );
  return <GenericChannelIcon size={size} className={className} />;
}

function GenericChannelIcon({
  size,
  className,
}: Omit<Required<ChannelBrandIconProps>, "channel">) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-md bg-muted text-foreground ${className}`}
      style={{ height: size, width: size }}
    >
      <Icon icon={Message01Icon} size={Math.round(size * 0.65)} />
    </span>
  );
}
