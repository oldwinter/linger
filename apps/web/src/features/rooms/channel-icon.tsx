import { Message01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";

interface ChannelBrandIconProps {
  channel: string;
  size?: number;
  className?: string;
}

/** Crisp brand badge icon for external IM channels (WeChat, iMessage, Telegram, Discord). */
export function ChannelBrandIcon({
  channel,
  size = 16,
  className = "",
}: ChannelBrandIconProps) {
  if (channel === "wechat") {
    return (
      <svg
        aria-hidden="true"
        className={`shrink-0 ${className}`}
        height={size}
        viewBox="0 0 24 24"
        width={size}
      >
        <rect fill="#07C160" height="24" rx="6" width="24" />
        {/* Larger back speech bubble */}
        <path
          d="M9.6 5.6c-3.15 0-5.7 2.13-5.7 4.75 0 1.49.82 2.82 2.1 3.7l-.52 1.62 1.84-.95c.72.24 1.49.38 2.28.38.3 0 .59-.02.88-.06-.18-.48-.28-1-.28-1.54 0-2.55 2.4-4.62 5.36-4.62.28 0 .56.02.83.06-.62-1.95-2.78-3.34-6.79-3.34z"
          fill="#FFFFFF"
        />
        <circle cx="7.7" cy="9.4" fill="#07C160" r="0.85" />
        <circle cx="11.4" cy="9.4" fill="#07C160" r="0.85" />
        {/* Smaller front speech bubble */}
        <path
          d="M15.4 10.1c-2.55 0-4.62 1.72-4.62 3.85 0 2.13 2.07 3.85 4.62 3.85.64 0 1.25-.11 1.81-.3l1.48.77-.42-1.31c1.05-.72 1.75-1.8 1.75-3.01 0-2.13-2.07-3.85-4.62-3.85z"
          fill="#FFFFFF"
        />
        <circle cx="13.9" cy="13.3" fill="#07C160" r="0.72" />
        <circle cx="16.9" cy="13.3" fill="#07C160" r="0.72" />
      </svg>
    );
  }

  if (channel === "imessage") {
    return (
      <svg
        aria-hidden="true"
        className={`shrink-0 ${className}`}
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
  }

  if (channel === "telegram") {
    return (
      <svg
        aria-hidden="true"
        className={`shrink-0 ${className}`}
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
  }

  if (channel === "discord") {
    return (
      <svg
        aria-hidden="true"
        className={`shrink-0 ${className}`}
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
  }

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
