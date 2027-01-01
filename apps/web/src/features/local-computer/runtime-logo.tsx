import { useId } from "react";

import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import { cn } from "@/lib/cn";

const LOCAL_RUNTIME_TYPES = new Set<string>([
  "acp",
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "dsh",
  "gemini",
  "hermes",
  "opencode",
  "pi",
]);

const MONOCHROME_RUNTIMES: ReadonlySet<TeamHubLocalRuntimeType> = new Set([
  "acp",
  "codex",
  "cursor",
  "opencode",
  "pi",
]);

/** Type guard for the 10 authoritative local Harness Runtime identifiers. */
export function isLocalRuntimeType(
  value: string,
): value is TeamHubLocalRuntimeType {
  return LOCAL_RUNTIME_TYPES.has(value);
}

const ANTIGRAVITY_PATH =
  "M21.8 22.6c1.3 1 3.4 .3 1.5-1.5C17.7 15.7 18.9 1 12 1 5.2 1 6.3 15.7 .8 21.1c-2 2 .2 2.5 1.5 1.5 5.2-3.5 4.9-9.7 9.7-9.7 4.9 0 4.5 6.2 9.7 9.7z";

const CLAUDE_PATH =
  "M4.7 16l4.7-2.6 .1-.2-.1-.1H9.2l-.8 0-2.7-.1-2.3-.1-2.3-.1-.6-.1L0 11.8l.1-.4 .5-.3 .7 .1 1.5 .1 2.3 .2 1.7 .1 2.4 .3h.4l.1-.2-.1-.1-.1-.1-2.4-1.6-2.6-1.7-1.3-1-.7-.5-.4-.5-.2-1 .7-.7 .9 .1 .2 .1 .9 .7 1.9 1.5 2.5 1.8 .4 .3 .1-.1 0-.1-.2-.3-1.4-2.4-1.4-2.5-.6-1-.2-.6a3 3 0 0 1-.1-.7L6.3 .1 6.7 0l1 .1 .4 .4 .6 1.4 1 2.2 1.6 3 .5 .9 .2 .8 .1 .3h.2V9l.1-1.7 .2-2.1 .2-2.7 .1-.8 .4-.9 .7-.5 .6 .3 .5 .7-.1 .4-.3 1.9-.6 2.9-.4 1.9h.2l.2-.2 1-1.3 1.7-2.1 .7-.8 .8-.9 .5-.4h1l.8 1.1-.3 1.2-1.1 1.3-.9 1.1-1.3 1.7-.8 1.4 .1 .1 .2 0 2.9-.6 1.5-.3 1.8-.3 .8 .4 .1 .4-.3 .8-2 .5-2.3 .5-3.4 .8 0 0 0 .1 1.5 .1 .7 0h1.6l3 .2 .8 .5 .5 .6-.1 .5-1.2 .6-1.6-.4-3.8-.9-1.3-.3h-.2v.1l1.1 1.1 2 1.8 2.5 2.3 .1 .6-.3 .5-.3 0-2.2-1.7-.9-.7-1.9-1.6h-.1v.2l.4 .6 2.3 3.5 .1 1.1-.2 .4-.6 .2-.7-.1-1.4-1.9-1.4-2.2-1.1-1.9-.1 .1-.7 7.3-.3 .4-.7 .3-.6-.5-.3-.7 .3-1.5 .4-1.9 .3-1.5 .3-1.9 .2-.6 0 0-.1 0-1.4 2-2.2 2.9-1.7 1.8-.4 .2-.7-.4 .1-.7 .4-.6 2.4-3 1.4-1.9 .9-1.1 0-.2h-.1L4.1 18.6l-1.1 .1-.5-.5 .1-.7 .2-.2 1.9-1.3 0 0z";

const CODEX_PATH =
  "M9.2 8.7v-2.3c0-.2 .1-.3 .2-.4l4.5-2.6c.6-.4 1.4-.5 2.1-.5 2.9 0 4.7 2.2 4.7 4.6 0 .2 0 .4 0 .5l-4.7-2.8a.8 .8 0 0 0-.9 0l-6 3.5zm10.6 8.8V12.1c0-.3-.1-.6-.4-.7l-6-3.5 1.9-1.1a.4 .4 0 0 1 .5 0l4.5 2.6c1.3 .8 2.2 2.4 2.2 3.9 0 1.8-1.1 3.5-2.8 4.2zM7.8 12.7l-1.9-1.1c-.2-.1-.2-.2-.2-.4V5.9c0-2.5 1.9-4.5 4.6-4.5 1 0 1.9 .3 2.7 .9L8.2 5.1c-.3 .2-.4 .4-.4 .7v6.9zM12 15.1l-2.8-1.6v-3.3L12 8.7l2.8 1.6v3.3L12 15.1zm1.8 7.2c-1 0-1.9-.3-2.7-.9l4.7-2.7c.3-.2 .4-.4 .4-.7v-6.9l2 1.1c.2 .1 .2 .2 .2 .4v5.2c0 2.5-2 4.5-4.6 4.5zm-5.6-5.3l-4.5-2.6c-1.3-.8-2.2-2.4-2.2-3.9A4.5 4.5 0 0 1 4.2 6.3v5.4c0 .3 .1 .6 .4 .7l5.9 3.4-1.9 1.1a.4 .4 0 0 1-.5 0zm-.3 3.9c-2.7 0-4.7-2-4.7-4.5 0-.2 0-.4 0-.6l4.7 2.7c.3 .2 .6 .2 .9 0l6-3.4v2.3c0 .2-.1 .3-.2 .4l-4.5 2.6c-.6 .4-1.4 .5-2.1 .5zm5.9 2.8a5.9 5.9 0 0 0 5.8-4.8C22.3 18.3 24 15.8 24 13.3c0-1.7-.7-3.3-2-4.4 .1-.5 .2-1 .2-1.5 0-3.4-2.8-5.9-5.9-5.9-.6 0-1.3 .1-1.9 .3A6 6 0 0 0 10.2 0a5.9 5.9 0 0 0-5.8 4.8C1.7 5.4 0 7.9 0 10.5c0 1.7 .7 3.3 2 4.4-.1 .5-.2 1-.2 1.5 0 3.4 2.8 5.9 5.9 5.9 .6 0 1.3-.1 1.9-.3a6 6 0 0 0 4.2 1.7z";

const CURSOR_PATH =
  "M22.1 5.7L12.5 .1a1 1 0 0 0-1 0L1.9 5.7a.8 .8 0 0 0-.4 .7v11.2c0 .3 .2 .6 .4 .7l9.6 5.5a1 1 0 0 0 1 0l9.6-5.5a.8 .8 0 0 0 .4-.7V6.4a.8 .8 0 0 0-.4-.7zm-.6 1.2L12.2 22.9c-.1 .1-.2 .1-.2-.1V12.3a.6 .6 0 0 0-.3-.5l-9.1-5.3c-.1-.1-.1-.2 .1-.2h18.6c.3 0 .4 .3 .3 .5z";

const DSH_PATH =
  "M23.7 4.5c-.3-.1-.4 .1-.5 .2-.1 0-.1 .1-.1 .1-.4 .4-.8 .7-1.4 .6-.8 0-1.5 .2-2.2 .8-.1-.8-.6-1.2-1.2-1.5-.4-.2-.7-.3-1-.7-.2-.2-.2-.5-.3-.8-.1-.2-.1-.3-.3-.3-.2 0-.3 .1-.4 .3-.3 .6-.4 1.2-.4 1.8 0 1.4 .6 2.6 1.8 3.4 .1 .1 .2 .2 .1 .3-.1 .3-.2 .6-.3 .8-.1 .2-.1 .2-.3 .1a5.5 5.5 0 0 1-1.7-1.2c-.9-.8-1.6-1.7-2.6-2.5a11.4 11.4 0 0 0-.7-.5c-1-1 .1-1.7 .4-1.8 .3-.1 .1-.4-.8-.4-.9 0-1.7 .3-2.7 .7a3.1 3.1 0 0 1-.5 .1 9.6 9.6 0 0 0-2.9-.1c-1.9 .2-3.4 1.1-4.5 2.6C.1 8.6-.2 10.7 .2 12.8c.4 2.3 1.6 4.2 3.4 5.7 1.9 1.5 4 2.3 6.4 2.1 1.5-.1 3.1-.3 5-1.9 .5 .2 1 .3 1.8 .4 .6 .1 1.2 0 1.7-.1 .7-.2 .7-.8 .4-1-2.2-1-1.7-.6-2.1-.9 1.1-1.3 2.7-2.6 3.4-7 .1-.3 0-.6 0-.8 0-.2 0-.2 .2-.3a4.2 4.2 0 0 0 1.5-.5c1.4-.8 2-2 2.1-3.5 0-.2 0-.5-.2-.6zM11.6 18c-2.1-1.6-3.1-2.2-3.5-2.2-.4 0-.3 .5-.2 .8 .1 .3 .2 .5 .4 .7 .1 .2 .2 .4-.1 .6-.7 .4-1.8-.1-1.9-.2-1.4-.8-2.5-1.9-3.3-3.3-.8-1.4-1.2-2.9-1.3-4.5 0-.4 .1-.5 .5-.6a4.7 4.7 0 0 1 1.5 0c2.1 .3 3.9 1.3 5.5 2.8 .9 .9 1.5 1.9 2.2 2.9 .7 1.1 1.5 2.1 2.5 2.9 .3 .3 .6 .5 .9 .7-.8 .1-2.1 .1-3.1-.6zm1-6.4a.3 .3 0 0 1 .4-.3 .3 .3 0 0 1 .2 .3 .3 .3 0 0 1-.3 .3 .3 .3 0 0 1-.3-.3zm3.1 1.6c-.2 .1-.4 .2-.6 .2a1.2 1.2 0 0 1-.8-.3c-.3-.2-.5-.4-.6-.8a1.7 1.7 0 0 1 0-.6c.1-.3 0-.5-.2-.7-.2-.2-.4-.2-.7-.2a.6 .6 0 0 1-.3-.1c-.1-.1-.2-.2-.1-.4 0-.1 .2-.2 .2-.2 .4-.2 .8-.1 1.1 0 .4 .1 .6 .4 1 .8 .4 .5 .5 .6 .7 .9 .2 .3 .3 .5 .4 .8 .1 .2 0 .4-.2 .5z";

const GEMINI_PATH =
  "M20.6 10.8a14.1 14.1 0 0 1-4.5-3 14.1 14.1 0 0 1-3.7-6.5 .5 .5 0 0 0-1 0 14.1 14.1 0 0 1-3.7 6.5 14.2 14.2 0 0 1-4.5 3c-.7 .3-1.3 .5-2 .7a.5 .5 0 0 0 0 1c.7 .2 1.4 .4 2 .7a14.1 14.1 0 0 1 4.5 3 14.1 14.1 0 0 1 3.7 6.5 .5 .5 0 0 0 1 0c.2-.7 .4-1.4 .7-2a14.1 14.1 0 0 1 3-4.5 14.1 14.1 0 0 1 6.5-3.7 .5 .5 0 0 0 0-1 13.2 13.2 0 0 1-2-.7z";

const HERMES_MAIN_PATH =
  "M12 0L14 0.2L15.9 0.9L18.9 3.5L20 5.8L22.7 17.6L22.5 20.1L21.5 21.9L23.1 19.8L23.4 18.1L23.1 16.8L23.7 17.6L24 18.9L23.5 20.8L22.9 21.7L21.2 22.8L21 23.7L19.7 21.6L18 20.9L20 22.3L20.7 23.7L18.8 21.6L17.5 21.2L15.8 21.6L13.7 23.9L13.3 24L13.7 22.6L15.6 21L13.7 22L12.4 24L11.9 23.9L14.3 21.2L11.1 23L11.1 22.7L9.9 24L8.8 24L8.8 23.7L8.4 24L8.6 23.7L7.8 24L5.2 24L6.4 21.6L5.3 22.6L4.1 22.5L3.3 21.2L2 20.6L1.2 19.5L1 18.1L1.7 19.6L3.1 20.2L4.3 19.6L4.9 18.4L4 19.4L2.8 19.8L1.5 19.1L1.2 18.2L1.3 16.9L1.9 16L1.9 18L2.5 18.4L3.3 18.3L3.7 17.5L4.1 15.8L4.5 11.2L3.5 10.2L4.2 11.3L2.7 10.4L2 8.7L2.1 6.8L3 4.8L4.1 3.3L6.6 1.6L8.9 0.6ZM11.8 19.1L10.4 20.4L9.8 20.5L10.8 22.4L13.6 20.9L12.3 19.9ZM5.8 8.3L6.2 9.4L5.3 9.6L6.2 10.9L5.2 12.4L5.8 13.4L6 14.2L7.6 14.8L7 15.1L6.5 14.8L6.3 15.2L6.3 14.9L6.1 15.3L6.7 15.3L6.1 15.5L5.6 14.2L5.7 13.4L5.1 12.7L5 13.8L5.5 15.2L6.8 17.4L9.7 17.4L11.1 19L11.6 18.5L12.4 9.4L11.5 9.2L11.3 8.9L11.2 9.2L9.5 9.3L9.1 8.9L7.3 9.7L7.6 9.1L6.7 9.3ZM10.4 0.5L8.1 1L10.4 1.1L12 2.1L13.8 4.7L14.7 7.1L14.3 7.7L14.7 7L14.4 6.4L15.4 6.1L15.6 6.4L15.5 7.1L16.3 7.5L15.4 6.9L15.7 6.4L14.7 3.5L13.3 1.7L12.1 0.9Z";

const HERMES_EYE_PATH =
  "M8.4 9.4L9.3 9.4L9.8 9.7L8.9 9.5L10.9 10.3L9.9 11.3L8.3 11.3L8 11.1L9.3 11.2L10.2 10.6L9.8 10.3L9.4 11L8.8 11L8.6 10.1L8.1 10.5L7.9 10.4L8 9.9L7.8 9.9Z";

/**
 * Offline inline SVG brand marks for the 10 authoritative Harness Runtimes.
 * Monochrome marks inherit `currentColor` for crisp Light / Town Dark / OLED
 * rendering without CSS filter inversion; gradient marks use `useId()` to keep
 * definitions collision-free when multiple icons mount on the same page.
 */
export function RuntimeLogo({
  active = true,
  className,
  size = 18,
  type,
}: {
  active?: boolean;
  className?: string;
  size?: number;
  type: TeamHubLocalRuntimeType;
}) {
  const uid = useId();
  const isMonochrome = MONOCHROME_RUNTIMES.has(type);

  return (
    <svg
      aria-hidden="true"
      className={cn(
        "shrink-0 transition-[filter,opacity] duration-150",
        !active && "opacity-45 grayscale",
        className,
      )}
      data-brand-monochrome={isMonochrome ? "true" : undefined}
      data-runtime-logo={type}
      fill="none"
      focusable="false"
      height={size}
      viewBox="0 0 24 24"
      width={size}
    >
      <RuntimeLogoGlyph type={type} uid={uid} />
    </svg>
  );
}

function RuntimeLogoGlyph({
  type,
  uid,
}: {
  readonly type: TeamHubLocalRuntimeType;
  readonly uid: string;
}) {
  switch (type) {
    case "acp":
      return (
        <>
          <rect
            height="18"
            rx="4"
            stroke="currentColor"
            strokeWidth="2"
            width="18"
            x="3"
            y="3"
          />
          <path
            d="M8 9.5L11 12L8 14.5M12.5 14.5H16"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
          />
        </>
      );

    case "antigravity": {
      const flowId = `${uid}-ag-flow`;
      const baseId = `${uid}-ag-base`;
      return (
        <>
          <defs>
            <linearGradient
              gradientUnits="userSpaceOnUse"
              id={flowId}
              x1="3"
              x2="21"
              y1="22"
              y2="5"
            >
              <stop offset="0%" stopColor="#3186FF" />
              <stop offset="32%" stopColor="#00B95C" />
              <stop offset="62%" stopColor="#FBBC04" />
              <stop offset="100%" stopColor="#FC413D" />
            </linearGradient>
            <radialGradient
              cx="15"
              cy="18"
              gradientUnits="userSpaceOnUse"
              id={baseId}
              r="12"
            >
              <stop offset="0%" stopColor="#3186FF" stopOpacity="1" />
              <stop offset="65%" stopColor="#3186FF" stopOpacity="0.55" />
              <stop offset="100%" stopColor="#3186FF" stopOpacity="0" />
            </radialGradient>
          </defs>
          <path d={ANTIGRAVITY_PATH} fill={`url(#${flowId})`} />
          <path d={ANTIGRAVITY_PATH} fill={`url(#${baseId})`} />
        </>
      );
    }

    case "claude":
      return <path d={CLAUDE_PATH} fill="#D97757" fillRule="nonzero" />;

    case "codex":
      return (
        <path
          clipRule="evenodd"
          d={CODEX_PATH}
          fill="currentColor"
          fillRule="evenodd"
        />
      );

    case "cursor":
      return (
        <>
          <path
            d="M2.4 6.5H21.5L12 12Z"
            fill="currentColor"
            fillOpacity={0.2}
          />
          <path
            d="M21.5 6.5L12 23.1V12Z"
            fill="currentColor"
            fillOpacity={0.45}
          />
          <path
            clipRule="evenodd"
            d={CURSOR_PATH}
            fill="currentColor"
            fillRule="evenodd"
          />
        </>
      );

    case "dsh":
      return <path d={DSH_PATH} fill="#4D6BFE" />;

    case "gemini": {
      const gradId = `${uid}-gemini`;
      return (
        <>
          <defs>
            <linearGradient
              gradientUnits="userSpaceOnUse"
              id={gradId}
              x1="3"
              x2="21"
              y1="3"
              y2="21"
            >
              <stop offset="0%" stopColor="#4285F4" />
              <stop offset="52%" stopColor="#9B72CB" />
              <stop offset="100%" stopColor="#D96570" />
            </linearGradient>
          </defs>
          <path d={GEMINI_PATH} fill={`url(#${gradId})`} />
        </>
      );
    }

    case "hermes":
      return (
        <>
          <path
            clipRule="evenodd"
            d={HERMES_MAIN_PATH}
            fill="#E5931E"
            fillRule="evenodd"
          />
          <path d={HERMES_EYE_PATH} fill="#E5931E" />
        </>
      );

    case "opencode":
      return (
        <>
          <path
            clipRule="evenodd"
            d="M20 22H4V2h16v20ZM16 6H8v12h8V6Z"
            fill="currentColor"
            fillRule="evenodd"
          />
          <path d="M16 10v8H8v-8h8Z" fill="currentColor" fillOpacity={0.42} />
        </>
      );

    case "pi":
      return (
        <>
          <path
            clipRule="evenodd"
            d="M1 1h16.5v11H12v5.5H6.5V23H1V1zm5.5 5.5V12H12V6.5H6.5z"
            fill="currentColor"
            fillRule="evenodd"
          />
          <path d="M17.5 12H23v11h-5.5V12z" fill="currentColor" />
        </>
      );
  }
}
