import { Message01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { anotherMeChannelsMessages as m } from "./another-me-channels.messages";

export const KNOWN_CHANNEL_PROVIDERS = [
  "wechat",
  "imessage",
  "telegram",
  "discord",
  "feishu",
  "slack",
  "dingtalk",
  "matrix",
  "mattermost",
] as const;

export type KnownChannelProvider = (typeof KNOWN_CHANNEL_PROVIDERS)[number];

const KNOWN_CHANNEL_LOOKUP: ReadonlyMap<string, KnownChannelProvider> = new Map(
  KNOWN_CHANNEL_PROVIDERS.map((provider) => [provider, provider]),
);

const CHANNEL_LABEL_MESSAGES: Record<KnownChannelProvider, Message<string>> = {
  wechat: m.channelWeChat,
  imessage: m.channelIMessage,
  telegram: m.channelTelegram,
  discord: m.channelDiscord,
  feishu: m.channelFeishu,
  slack: m.channelSlack,
  dingtalk: m.channelDingTalk,
  matrix: m.channelMatrix,
  mattermost: m.channelMattermost,
};

export function normalizeChannelProvider(
  channel: string | null | undefined,
): KnownChannelProvider | null {
  if (typeof channel !== "string") return null;
  return KNOWN_CHANNEL_LOOKUP.get(channel.trim().toLowerCase()) ?? null;
}

const CHANNEL_SEARCH_KEYWORDS: Record<KnownChannelProvider, readonly string[]> =
  {
    wechat: ["wechat", "weixin", "\u5fae\u4fe1"],
    imessage: ["imessage", "messages", "apple"],
    telegram: ["telegram", "tg"],
    discord: ["discord"],
    feishu: ["feishu", "lark", "\u98de\u4e66"],
    slack: ["slack"],
    dingtalk: ["dingtalk", "\u9489\u9489"],
    matrix: ["matrix"],
    mattermost: ["mattermost"],
  };

export function channelDisplayName(
  channel: string | null | undefined,
  t: Translate,
  fallbackName?: string,
): string {
  const provider = normalizeChannelProvider(channel);
  if (provider) {
    return t(CHANNEL_LABEL_MESSAGES[provider]);
  }
  const trimmedFallback =
    typeof fallbackName === "string" ? fallbackName.trim() : "";
  return trimmedFallback || (typeof channel === "string" ? channel : "");
}

/**
 * Returns localized display names and multilingual provider aliases so Cmd+K
 * matches Chinese queries (e.g. WeChat / Feishu / DingTalk in Chinese) even
 * when the backend Room name stays in English.
 */
export function channelSearchAliases(
  channel: string | null | undefined,
  t: Translate,
): string[] {
  const provider = normalizeChannelProvider(channel);
  if (!provider) return typeof channel === "string" ? [channel] : [];
  return [
    t(CHANNEL_LABEL_MESSAGES[provider]),
    ...CHANNEL_SEARCH_KEYWORDS[provider],
  ];
}

export function channelSettingsHref(
  tenantId: string,
  channel?: string | null,
): string {
  const base = `/t/${encodeURIComponent(tenantId)}/settings/channels`;
  const provider = normalizeChannelProvider(channel);
  return provider ? `${base}?open=${encodeURIComponent(provider)}` : base;
}

/**
 * Crisp inline brand badge SVGs for all 9 personal IM channels.
 * Designed to stay legible at both 16px sidebar tree size and 32–40px card size
 * across Light, Dark, and OLED themes with zero network dependencies.
 */
export function renderChannelBrandSvg({
  channel,
  className = "",
  size = 16,
}: {
  readonly channel: string | null | undefined;
  readonly className?: string;
  readonly size?: number;
}): ReactNode {
  const provider = normalizeChannelProvider(channel);
  const svgClass = `shrink-0 ${className}`.trim();

  switch (provider) {
    case "wechat":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#07C160" height="24" rx="6" width="24" />
          <path
            d="M9.6 5.6c-3.15 0-5.7 2.13-5.7 4.75 0 1.49.82 2.82 2.1 3.7l-.52 1.62 1.84-.95c.72.24 1.49.38 2.28.38.3 0 .59-.02.88-.06-.18-.48-.28-1-.28-1.54 0-2.55 2.4-4.62 5.36-4.62.28 0 .56.02.83.06-.62-1.95-2.78-3.34-6.79-3.34z"
            fill="#FFFFFF"
          />
          <circle cx="7.7" cy="9.4" fill="#07C160" r="0.85" />
          <circle cx="11.4" cy="9.4" fill="#07C160" r="0.85" />
          <path
            d="M15.4 10.1c-2.55 0-4.62 1.72-4.62 3.85 0 2.13 2.07 3.85 4.62 3.85.64 0 1.25-.11 1.81-.3l1.48.77-.42-1.31c1.05-.72 1.75-1.8 1.75-3.01 0-2.13-2.07-3.85-4.62-3.85z"
            fill="#FFFFFF"
          />
          <circle cx="13.9" cy="13.3" fill="#07C160" r="0.72" />
          <circle cx="16.9" cy="13.3" fill="#07C160" r="0.72" />
        </svg>
      );

    case "imessage":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#34C759" height="24" rx="6" width="24" />
          <path
            d="M12 5.4c-3.98 0-7.2 2.66-7.2 5.95 0 1.82.99 3.45 2.55 4.54-.17 1.15-.74 2.13-1.45 2.68-.18.14-.09.43.14.43 1.41 0 2.65-.56 3.55-1.22.75.23 1.56.35 2.41.35 3.98 0 7.2-2.66 7.2-5.95S15.98 5.4 12 5.4z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "telegram":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#2AABEE" height="24" rx="6" width="24" />
          <path
            d="M17.8 6.8c.24-.1.5.1.44.36l-1.92 9.45c-.06.3-.38.47-.66.34l-3.04-1.46-1.56 1.54c-.22.22-.6.08-.64-.23l-.28-2.46 5.42-4.88c.12-.11-.02-.29-.16-.2L8.7 13.4l-2.66-.86c-.3-.1-.31-.52-.02-.64L17.8 6.8z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "discord":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#5865F2" height="24" rx="6" width="24" />
          <path
            d="M16.95 8.1a12.5 12.5 0 0 0-3.08-.96c-.13.24-.29.56-.39.81a11.5 11.5 0 0 0-2.96 0c-.1-.25-.26-.57-.4-.81a12.5 12.5 0 0 0-3.08.96C5.1 11.02 4.57 13.86 4.84 16.66a12.6 12.6 0 0 0 3.77 1.91c.3-.41.58-.86.81-1.33a8.2 8.2 0 0 1-1.27-.61c.11-.08.21-.16.31-.25 2.45 1.14 5.12 1.14 7.54 0 .1.09.2.17.31.25-.41.24-.83.45-1.28.61.23.47.5.92.81 1.33a12.5 12.5 0 0 0 3.77-1.91c.32-3.25-.55-6.06-2.66-8.56zM9.68 14.95c-.74 0-1.35-.68-1.35-1.52 0-.83.6-1.52 1.35-1.52.76 0 1.36.69 1.35 1.52 0 .84-.6 1.52-1.35 1.52zm4.64 0c-.74 0-1.35-.68-1.35-1.52 0-.83.6-1.52 1.35-1.52.76 0 1.36.69 1.35 1.52 0 .84-.59 1.52-1.35 1.52z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "feishu":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#00D6B9" height="24" rx="6" width="24" />
          <path d="M5.4 6.2L15.1 10.6L11.4 13.7L5.4 9.7Z" fill="#FFFFFF" />
          <path
            d="M5.4 9.7L11.4 13.7L18.8 11.4L13.1 17.8C10.1 18.1 7.1 16.4 5.4 13.3Z"
            fill="#3370FF"
          />
          <path d="M11.4 13.7L18.8 11.4L15.1 10.6Z" fill="#1456F0" />
        </svg>
      );

    case "slack":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#4A154B" height="24" rx="6" width="24" />
          {/* Top-left blue */}
          <rect
            fill="#36C5F0"
            height="2.4"
            rx="1.2"
            width="5.2"
            x="5.4"
            y="8.4"
          />
          <circle cx="9.4" cy="6.6" fill="#36C5F0" r="1.2" />
          {/* Top-right green */}
          <rect
            fill="#2EB67D"
            height="5.2"
            rx="1.2"
            width="2.4"
            x="13.2"
            y="5.4"
          />
          <circle cx="17.4" cy="9.4" fill="#2EB67D" r="1.2" />
          {/* Bottom-right yellow */}
          <rect
            fill="#ECB22E"
            height="2.4"
            rx="1.2"
            width="5.2"
            x="13.4"
            y="13.2"
          />
          <circle cx="14.6" cy="17.4" fill="#ECB22E" r="1.2" />
          {/* Bottom-left red */}
          <rect
            fill="#E01E5A"
            height="5.2"
            rx="1.2"
            width="2.4"
            x="8.4"
            y="13.4"
          />
          <circle cx="6.6" cy="14.6" fill="#E01E5A" r="1.2" />
        </svg>
      );

    case "dingtalk":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#0089FF" height="24" rx="6" width="24" />
          <path
            d="M17.8 9.2c-.35-1.15-1.6-2.35-3.45-2.85-2.4-.65-5.7-1.1-8.25-.45-.32.08-.48.46-.3.74.74 1.15 1.75 2.02 3.12 2.45l-2.35-.35c-.34-.05-.57.33-.37.62.7 1 1.72 1.76 3.05 2.08l-1.6-.05c-.3.01-.47.34-.31.59.65.98 1.78 1.64 3.25 1.85l-1.1 3.7c-.08.28.25.49.47.3l4.98-4.42c.25-.22.09-.63-.24-.63h-1.8l2.55-1.38c1.18-.64 1.67-1.45 1.35-2.2z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "matrix":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#0DBD8B" height="24" rx="6" width="24" />
          {/* Left & right matrix brackets */}
          <path
            d="M6.8 6.4H5.1v11.2h1.7M17.2 6.4h1.7v11.2h-1.7"
            fill="none"
            stroke="#FFFFFF"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.6"
          />
          {/* Minimal 'm' glyph */}
          <path
            d="M8.5 15.2V9.8m0 1.4c.5-.8 1.2-1.3 2-1.3 1 0 1.6.6 1.8 1.5.5-.9 1.2-1.5 2.1-1.5 1.1 0 1.8.8 1.8 2.1v3.2m-3.9 0v-3.2"
            fill="none"
            stroke="#FFFFFF"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.6"
          />
        </svg>
      );

    case "mattermost":
      return (
        <svg
          aria-hidden="true"
          className={svgClass}
          height={size}
          viewBox="0 0 24 24"
          width={size}
        >
          <rect fill="#0058CC" height="24" rx="6" width="24" />
          <path
            d="M15.9 6.65a6.4 6.4 0 1 1-4.8-1.45c.42-.04.76.33.68.75l-.24 1.28a.6.6 0 0 1-.52.49 4.2 4.2 0 1 0 4.35 1.98.6.6 0 0 1 .1-.75l.43-.42z"
            fill="#FFFFFF"
          />
          <path
            d="M14.7 5.5c.38-.25.88.08.77.52l-1.55 6.08a1.65 1.65 0 1 1-2.64-1.72l3.42-4.88z"
            fill="#FFFFFF"
          />
        </svg>
      );

    default:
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
}
