import { Message01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useInRouterContext, useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { sanitizeClientSvgDataUrl } from "@/features/local-computer/local-plugin-brand";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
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

  if (safeChannel.startsWith("plugin.")) {
    return (
      <PluginChannelIcon
        channel={safeChannel}
        size={size}
        className={className}
      />
    );
  }
  if (safeChannel) {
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
  return <ChannelImage icon={icon} size={size} className={className} />;
}

/** The icon that a channel plugin on one of the owner's Computers ships. */
function PluginChannelIcon(props: Required<ChannelBrandIconProps>) {
  if (!useInRouterContext()) {
    return <GenericChannelIcon size={props.size} className={props.className} />;
  }
  return <RoutedPluginChannelIcon {...props} />;
}

function RoutedPluginChannelIcon({
  channel,
  size,
  className,
}: Required<ChannelBrandIconProps>) {
  const { client } = useTeamHubRuntime();
  const { tenantId = "" } = useParams();
  const pluginId = channel.split(".")[1];
  const { data: icon } = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(
      tenantId &&
      pluginId &&
      typeof client.listTenantLocalComputers === "function",
    ),
    staleTime: 60_000,
    retry: false,
    select: ({ items }) =>
      sanitizeClientSvgDataUrl(
        Array.isArray(items)
          ? items
              .flatMap((computer) =>
                Array.isArray(computer?.local_plugins)
                  ? computer.local_plugins
                  : [],
              )
              .find((plugin) => plugin?.id === pluginId && plugin?.icon_svg)
              ?.icon_svg
          : undefined,
      ),
  });
  return <ChannelImage icon={icon} size={size} className={className} />;
}

function ChannelImage({
  icon,
  size,
  className,
}: Omit<Required<ChannelBrandIconProps>, "channel"> & {
  icon: string | undefined;
}) {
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
