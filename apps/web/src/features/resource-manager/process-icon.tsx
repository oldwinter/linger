import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { cn } from "@/lib/cn";

import {
  PROCESS_ICON_DISPLAY_NAMES,
  type ProcessIconKind,
} from "./process-icon-resolver";

export interface ProcessIconProps {
  readonly className?: string;
  readonly kind: ProcessIconKind;
  readonly size?: number;
  readonly title?: string;
}

/**
 * Crisp 16×16 offline inline SVG process, runtime, and AI agent iconography.
 * Designed for high legibility on both Light and Town Dark / OLED surfaces with
 * zero external network fetches and zero emoji fallbacks.
 */
export function ProcessIcon({
  className,
  kind,
  size = 16,
  title,
}: ProcessIconProps) {
  const label = title ?? PROCESS_ICON_DISPLAY_NAMES[kind];

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center align-middle",
        className,
      )}
      data-process-icon={kind}
      style={{ height: size, width: size }}
      title={label}
    >
      <ProcessIconGlyph kind={kind} size={size} />
    </span>
  );
}

function ProcessIconGlyph({
  kind,
  size,
}: {
  readonly kind: ProcessIconKind;
  readonly size: number;
}) {
  switch (kind) {
    case "nodejs":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M8 1.25 14 4.7v6.6L8 14.75 2 11.3V4.7L8 1.25Z"
            fill="#5FA04E"
            fillOpacity={0.18}
            stroke="#5FA04E"
            strokeLinejoin="round"
            strokeWidth={1.35}
          />
          <path
            d="M5.75 10.2V5.8l4.5 4.4V5.8"
            stroke="#5FA04E"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.45}
          />
        </svg>
      );

    case "bun":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <ellipse
            cx="8"
            cy="9"
            fill="#F6D5B0"
            rx="6"
            ry="4.75"
            stroke="#C98F5B"
            strokeWidth={1.1}
          />
          <circle cx="5.9" cy="8.7" fill="#2B2118" r="0.9" />
          <circle cx="10.1" cy="8.7" fill="#2B2118" r="0.9" />
          <path
            d="M7.1 10.35c.5.5 1.3.5 1.8 0"
            stroke="#2B2118"
            strokeLinecap="round"
            strokeWidth={1.05}
          />
          <path
            d="M8 4.25V5.7"
            stroke="#C98F5B"
            strokeLinecap="round"
            strokeWidth={1.1}
          />
        </svg>
      );

    case "deno":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <circle
            cx="8"
            cy="8"
            stroke="currentColor"
            strokeOpacity={0.85}
            strokeWidth={1.35}
            r="6.25"
          />
          <path
            d="M5.4 12.6c.4-2.5 1.4-4 3.4-4.1 1.6-.1 2.7-.8 2.8-2.1.1-1.3-.9-2.2-2.4-2.2-1.7 0-3.1 1.1-3.5 2.7"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth={1.35}
          />
          <circle cx="9.6" cy="6.1" fill="currentColor" r="0.8" />
        </svg>
      );

    case "python":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M7.95 2C5.5 2 5.7 3.05 5.7 3.05v1.3h2.35v.45H4.5C3.3 4.8 2.25 5.6 2.25 7.75s.95 2.95 2.1 2.95h1.1V9.3c0-1.15.95-2.1 2.15-2.1h2.7c.95 0 1.65-.75 1.65-1.7V3.75C11.95 2.75 11.15 2 7.95 2Z"
            fill="#3B82C4"
          />
          <circle cx="6.75" cy="3.55" fill="#FFFFFF" r="0.6" />
          <path
            d="M8.05 14c2.45 0 2.25-1.05 2.25-1.05v-1.3H7.95v-.45h3.55c1.2 0 2.25-.8 2.25-2.95S12.8 5.3 11.65 5.3h-1.1v1.4c0 1.15-.95 2.1-2.15 2.1H5.7c-.95 0-1.65.75-1.65 1.7v1.75c0 1 .8 1.75 4 1.75Z"
            fill="#EAB308"
          />
          <circle cx="9.25" cy="12.45" fill="#1F2937" r="0.6" />
        </svg>
      );

    case "go":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M1.75 6.1h2.4M1.25 8.1h2.9M2.35 10.1h1.8"
            stroke="#00ADD8"
            strokeLinecap="round"
            strokeWidth={1.3}
          />
          <path
            d="M8.9 5.55A2.75 2.75 0 1 0 9 10.4V8.25H7.2"
            stroke="#00ADD8"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.45}
          />
          <circle
            cx="12.55"
            cy="8"
            r="2.2"
            stroke="#00ADD8"
            strokeWidth={1.45}
          />
        </svg>
      );

    case "rust":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <circle
            cx="8"
            cy="8"
            fill="#E05D44"
            fillOpacity={0.14}
            r="5.1"
            stroke="#E05D44"
            strokeWidth={1.35}
          />
          <path
            d="M8 1.4v1.5M8 13.1v1.5M1.4 8h1.5M13.1 8h1.5M3.3 3.3l1.05 1.05M11.65 11.65l1.05 1.05M12.7 3.3l-1.05 1.05M4.35 11.65 3.3 12.7"
            stroke="#E05D44"
            strokeLinecap="round"
            strokeWidth={1.25}
          />
          <path
            d="M6.4 10.2V5.8h1.95a1.25 1.25 0 0 1 0 2.5H6.4m1.85 0 1.4 1.9"
            stroke="#E05D44"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.3}
          />
        </svg>
      );

    case "java":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M3.5 7.2h6.8v3.1a3.2 3.2 0 0 1-3.2 3.2h-.4a3.2 3.2 0 0 1-3.2-3.2V7.2Z"
            stroke="#EA6B35"
            strokeLinejoin="round"
            strokeWidth={1.35}
          />
          <path
            d="M10.3 8h1.35a1.35 1.35 0 0 1 0 2.7H10.3"
            stroke="#EA6B35"
            strokeLinecap="round"
            strokeWidth={1.35}
          />
          <path
            d="M6.2 5.2c-.5-.8.6-1.4.2-2.4M8.4 5.2c-.5-.8.6-1.4.2-2.4"
            stroke="#4E9BA2"
            strokeLinecap="round"
            strokeWidth={1.25}
          />
        </svg>
      );

    case "ruby":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M4.2 2.75h7.6L14 6.2 8 13.4 2 6.2l2.2-3.45Z"
            fill="#CC342D"
            fillOpacity={0.2}
            stroke="#CC342D"
            strokeLinejoin="round"
            strokeWidth={1.35}
          />
          <path
            d="M2.4 6.2h11.2M5.7 2.8 5.2 6.2 8 13.1l2.8-6.9-.5-3.4"
            stroke="#CC342D"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.05}
          />
        </svg>
      );

    case "php":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <ellipse
            cx="8"
            cy="8"
            fill="#777BB4"
            fillOpacity={0.22}
            rx="6.7"
            ry="4.2"
            stroke="#777BB4"
            strokeWidth={1.3}
          />
          <path
            d="M4.3 9.7V6.6h1.35a.9.9 0 0 1 0 1.8H4.3M7.5 6.4v3.3m0-1.7h1.55v1.7M10.7 9.7V6.6h1.35a.9.9 0 0 1 0 1.8H10.7"
            stroke="#777BB4"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.15}
          />
        </svg>
      );

    case "antigravity":
      return <RuntimeLogo size={size} type="antigravity" />;

    case "openai":
      return <RuntimeLogo size={size} type="codex" />;

    case "claude":
      return <RuntimeLogo size={size} type="claude" />;

    case "gemini":
      return <RuntimeLogo size={size} type="gemini" />;

    case "pi":
      return <RuntimeLogo size={size} type="pi" />;

    case "opencode":
      return <RuntimeLogo size={size} type="opencode" />;

    case "cursor":
      return <RuntimeLogo size={size} type="cursor" />;

    case "lingerx":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <circle
            cx="8"
            cy="8"
            fill="#F5A64B"
            fillOpacity={0.18}
            r="6"
            stroke="#F5A64B"
            strokeWidth={1.35}
          />
          <path
            d="M5.75 5.2v5.35h4.6"
            stroke="#F5A64B"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.55}
          />
        </svg>
      );

    case "mcp":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M2.6 10.6 7.4 5.8a1.9 1.9 0 0 1 2.7 2.7l-3.6 3.6M5.4 13.4l4.8-4.8a1.9 1.9 0 0 1 2.7 2.7l-2.1 2.1M4.7 6.1 7.9 2.9a1.9 1.9 0 0 1 2.7 2.7"
            stroke="#4E9BA2"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.35}
          />
        </svg>
      );

    case "llama":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M8 1.75 13.4 4.85 8 7.95 2.6 4.85 8 1.75Z"
            fill="#A17CB9"
            fillOpacity={0.28}
            stroke="#A17CB9"
            strokeLinejoin="round"
            strokeWidth={1.3}
          />
          <path
            d="M2.6 8.2 8 11.3l5.4-3.1M2.6 11.1 8 14.2l5.4-3.1"
            stroke="#A17CB9"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={1.3}
          />
        </svg>
      );

    case "audio_model":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M2.5 8v0M5.25 5.25v5.5M8 2.75v10.5M10.75 5.25v5.5M13.5 8v0"
            stroke="#839127"
            strokeLinecap="round"
            strokeWidth={1.7}
          />
        </svg>
      );

    case "electron":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <ellipse
            cx="8"
            cy="8"
            rx="6.2"
            ry="2.55"
            stroke="#58C4DC"
            strokeWidth={1.15}
            transform="rotate(30 8 8)"
          />
          <ellipse
            cx="8"
            cy="8"
            rx="6.2"
            ry="2.55"
            stroke="#58C4DC"
            strokeWidth={1.15}
            transform="rotate(-30 8 8)"
          />
          <ellipse
            cx="8"
            cy="8"
            rx="6.2"
            ry="2.55"
            stroke="#58C4DC"
            strokeWidth={1.15}
            transform="rotate(90 8 8)"
          />
          <circle cx="8" cy="8" fill="#58C4DC" r="1.4" />
        </svg>
      );

    case "browser":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <circle cx="8" cy="8" r="6" stroke="#4285F4" strokeWidth={1.35} />
          <circle
            cx="8"
            cy="8"
            fill="#4285F4"
            fillOpacity={0.24}
            r="2.45"
            stroke="#4285F4"
            strokeWidth={1.25}
          />
          <path
            d="M8 5.55h5.4M5.9 9.25 3.1 4.4M10.1 9.25l-2.8 4.8"
            stroke="#4285F4"
            strokeLinecap="round"
            strokeWidth={1.2}
          />
        </svg>
      );

    case "terminal":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M3.25 4.75 6.75 8l-3.5 3.25M8.25 11.25h4.5"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeOpacity={0.85}
            strokeWidth={1.55}
          />
        </svg>
      );

    case "git":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <circle cx="5" cy="4" r="1.6" stroke="#F05032" strokeWidth={1.35} />
          <circle cx="5" cy="12" r="1.6" stroke="#F05032" strokeWidth={1.35} />
          <circle
            cx="11.25"
            cy="6.25"
            r="1.6"
            stroke="#F05032"
            strokeWidth={1.35}
          />
          <path
            d="M5 5.6v4.8M9.9 7.15C9 8.2 7.3 8.8 5 9.2"
            stroke="#F05032"
            strokeLinecap="round"
            strokeWidth={1.35}
          />
        </svg>
      );

    case "ssh":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <rect
            height="6.4"
            rx="1.5"
            stroke="#509578"
            strokeWidth={1.35}
            width="9.5"
            x="3.25"
            y="7.1"
          />
          <path
            d="M5.5 7.1V5.3a2.5 2.5 0 0 1 5 0v1.8"
            stroke="#509578"
            strokeLinecap="round"
            strokeWidth={1.35}
          />
          <circle cx="8" cy="10.3" fill="#509578" r="1" />
        </svg>
      );

    case "docker":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <path
            d="M2.2 8.7h10.9c.3 2.5-1.5 4.4-4.7 4.4-3.6 0-6.1-1.6-6.2-4.4Z"
            fill="#2496ED"
            fillOpacity={0.2}
            stroke="#2496ED"
            strokeLinejoin="round"
            strokeWidth={1.25}
          />
          <rect fill="#2496ED" height="1.8" rx="0.3" width="1.9" x="4" y="6" />
          <rect
            fill="#2496ED"
            height="1.8"
            rx="0.3"
            width="1.9"
            x="6.5"
            y="6"
          />
          <rect fill="#2496ED" height="1.8" rx="0.3" width="1.9" x="9" y="6" />
          <rect
            fill="#2496ED"
            height="1.8"
            rx="0.3"
            width="1.9"
            x="6.5"
            y="3.7"
          />
        </svg>
      );

    case "database":
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <ellipse
            cx="8"
            cy="4.2"
            fill="#509578"
            fillOpacity={0.22}
            rx="4.8"
            ry="1.85"
            stroke="#509578"
            strokeWidth={1.3}
          />
          <path
            d="M3.2 4.2v7.6c0 1.02 2.15 1.85 4.8 1.85s4.8-.83 4.8-1.85V4.2M3.2 8c0 1.02 2.15 1.85 4.8 1.85s4.8-.83 4.8-1.85"
            stroke="#509578"
            strokeWidth={1.3}
          />
        </svg>
      );

    case "process":
    default:
      return (
        <svg fill="none" height={size} viewBox="0 0 16 16" width={size}>
          <rect
            height="8.5"
            rx="1.8"
            stroke="currentColor"
            strokeOpacity={0.7}
            strokeWidth={1.3}
            width="8.5"
            x="3.75"
            y="3.75"
          />
          <path
            d="M6.25 1.75v2M9.75 1.75v2M6.25 12.25v2M9.75 12.25v2M1.75 6.25h2M1.75 9.75h2M12.25 6.25h2M12.25 9.75h2"
            stroke="currentColor"
            strokeLinecap="round"
            strokeOpacity={0.55}
            strokeWidth={1.2}
          />
        </svg>
      );
  }
}
