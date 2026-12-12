export type BuiltinConnectorKey =
  | "github"
  | "gmail"
  | "google_calendar"
  | "linear"
  | "notion"
  | "outlook"
  | "slack";

const BUILTIN_CONNECTOR_ALIASES: Readonly<Record<string, BuiltinConnectorKey>> =
  {
    github: "github",
    gmail: "gmail",
    googlecalendar: "google_calendar",
    linear: "linear",
    microsoftoutlook: "outlook",
    notion: "notion",
    outlook: "outlook",
    outlookmail: "outlook",
    slack: "slack",
  };

function normalizeConnectorToken(
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/gu, "");
  return normalized || undefined;
}

/**
 * Matches a connector against bundled local brand marks by normalized app key,
 * remote logo URL slug, or display name.
 */
export function resolveBuiltinConnectorKey({
  appKey,
  name,
  urlSlug,
}: {
  appKey?: string;
  name?: string;
  urlSlug?: string;
}): BuiltinConnectorKey | undefined {
  for (const candidate of [appKey, urlSlug, name]) {
    const normalized = normalizeConnectorToken(candidate);
    if (!normalized) continue;
    const match = BUILTIN_CONNECTOR_ALIASES[normalized];
    if (match) return match;
  }
  return undefined;
}

function GmailIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      focusable="false"
      viewBox="0 0 24 24"
    >
      <path
        d="M3.5 19.5H6.5V11.1L2 7.725V18C2 18.83 2.67 19.5 3.5 19.5Z"
        fill="#4285F4"
      />
      <path
        d="M17.5 19.5H20.5C21.33 19.5 22 18.83 22 18V7.725L17.5 11.1V19.5Z"
        fill="#34A853"
      />
      <path
        d="M6.5 11.1L12 15.225L17.5 11.1V5.625L12 9.75L6.5 5.625V11.1Z"
        fill="#EA4335"
      />
      <path
        d="M2 7.725V6.75A2.25 2.25 0 0 1 5.6 4.95L6.5 5.625V11.1L2 7.725Z"
        fill="#C5221F"
      />
      <path
        d="M17.5 5.625L18.4 4.95A2.25 2.25 0 0 1 22 6.75V7.725L17.5 11.1V5.625Z"
        fill="#FBBC05"
      />
    </svg>
  );
}

function OutlookIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      focusable="false"
      viewBox="0 0 24 24"
    >
      <rect fill="#0364B8" height="10" rx="1.5" width="14" x="7" y="3" />
      <rect fill="#0078D4" height="4.5" width="4.5" x="11.5" y="3" />
      <path d="M16 3H19.5C20.33 3 21 3.67 21 4.5V7.5H16V3Z" fill="#28A8EA" />
      <rect fill="#14447D" height="4.5" width="4.5" x="11.5" y="7.5" />
      <rect fill="#0078D4" height="4.5" width="5" x="16" y="7.5" />
      <path
        d="M6 11.2L14 15.8L22 11.2V19.2C22 19.92 21.42 20.5 20.7 20.5H7.3C6.58 20.5 6 19.92 6 19.2V11.2Z"
        fill="#14447D"
      />
      <path
        d="M22 11.2V19.2C22 19.92 21.42 20.5 20.7 20.5H7.3L22 11.2Z"
        fill="#28A8EA"
      />
      <path
        d="M6 11.2L20.7 20.5H7.3C6.58 20.5 6 19.92 6 19.2V11.2Z"
        fill="#0078D4"
      />
      <rect
        fill="#14447D"
        fillOpacity="0.3"
        height="10.5"
        rx="1.75"
        width="10"
        x="3"
        y="7.5"
      />
      <rect fill="#0364B8" height="10" rx="1.75" width="10" x="2" y="7" />
      <ellipse
        cx="7"
        cy="12"
        rx="2.15"
        ry="2.55"
        stroke="#FFFFFF"
        strokeWidth="1.45"
      />
    </svg>
  );
}

function GoogleCalendarIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      focusable="false"
      viewBox="0 0 24 24"
    >
      <rect fill="#FFFFFF" height="10" width="10" x="7" y="7" />
      <path d="M5 3H17V7H7V17H3V5C3 3.9 3.9 3 5 3Z" fill="#4285F4" />
      <path d="M17 3H19C20.1 3 21 3.9 21 5V7H17V3Z" fill="#1967D2" />
      <path d="M17 7H21V17H17V7Z" fill="#FBBC05" />
      <path d="M3 17H7V21H5C3.9 21 3 20.1 3 19V17Z" fill="#1967D2" />
      <path d="M7 17H17V21H7V17Z" fill="#34A853" />
      <path d="M17 17H21L17 21V17Z" fill="#EA4335" />
      <path
        d="M8.9 9.8C9.25 9.35 9.8 9.1 10.5 9.1C11.45 9.1 12.1 9.65 12.1 10.45C12.1 11.15 11.55 11.7 10.75 11.85C11.65 12 12.25 12.6 12.25 13.45C12.25 14.3 11.5 14.95 10.45 14.95C9.7 14.95 9.1 14.65 8.75 14.2M10.2 11.85H10.75M13.85 10.25L15.15 9.2V14.9"
        stroke="#1967D2"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.25"
      />
    </svg>
  );
}

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      focusable="false"
      viewBox="0 0 24 24"
    >
      <path
        clipRule="evenodd"
        d="M12 2C6.475 2 2 6.475 2 12C2 16.425 4.8625 20.1625 8.8375 21.4875C9.3375 21.575 9.525 21.275 9.525 21.0125C9.525 20.775 9.5125 19.9875 9.5125 19.15C7 19.6125 6.35 18.5375 6.15 17.975C6.0375 17.6875 5.55 16.8 5.125 16.5625C4.775 16.375 4.275 15.9125 5.1125 15.9C5.9 15.8875 6.4625 16.625 6.65 16.925C7.55 18.4375 8.9875 18.0125 9.5625 17.75C9.65 17.1 9.9125 16.6625 10.2 16.4125C7.975 16.1625 5.65 15.3 5.65 11.475C5.65 10.3875 6.0375 9.4875 6.675 8.7875C6.575 8.5375 6.225 7.5125 6.775 6.1375C6.775 6.1375 7.6125 5.875 9.525 7.1625C10.325 6.9375 11.175 6.825 12.025 6.825C12.875 6.825 13.725 6.9375 14.525 7.1625C16.4375 5.8625 17.275 6.1375 17.275 6.1375C17.825 7.5125 17.475 8.5375 17.375 8.7875C18.0125 9.4875 18.4 10.375 18.4 11.475C18.4 15.3125 16.0625 16.1625 13.8375 16.4125C14.2 16.725 14.5125 17.325 14.5125 18.2625C14.5125 19.6 14.5 20.675 14.5 21.0125C14.5 21.275 14.6875 21.5875 15.1875 21.4875C19.1375 20.1625 22 16.4125 22 12C22 6.475 17.525 2 12 2Z"
        fill="currentColor"
        fillRule="evenodd"
      />
    </svg>
  );
}

function NotionIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      focusable="false"
      viewBox="0 0 24 24"
    >
      <path
        d="M3.5 4.7L6.5 6.4V21.1L3.5 17.6V4.7Z"
        fill="currentColor"
        fillOpacity="0.16"
      />
      <path
        d="M6.5 6.4L20.5 5.2V19.7L6.5 21.1V6.4Z"
        fill="currentColor"
        fillOpacity="0.05"
      />
      <path
        d="M3.5 4.7L16.3 2.6L20.5 5.2V19.7L6.5 21.1L3.5 17.6V4.7Z"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
      <path
        d="M3.5 4.7L6.5 6.4L20.5 5.2M6.5 6.4V21.1"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
      <path
        d="M9 9.65L12.1 9.4L16.1 15.15V9.1L14.95 9.2V8.45L18.45 8.15V8.9L17.4 9V17.45L16.1 17.6L11.05 10.65V17.2L12.15 17.1V17.85L8.95 18.15V17.4L9.95 17.3V10.45L9 10.4V9.65Z"
        fill="currentColor"
      />
    </svg>
  );
}

function LinearIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      focusable="false"
      viewBox="0 0 24 24"
    >
      <path
        d="M2.12 13.52L10.48 21.88A10 10 0 0 1 2.12 13.52Z"
        fill="#5E6AD2"
      />
      <path
        d="M2 11.7L12.3 22A10 10 0 0 0 13.91 21.81L2.19 10.09A10 10 0 0 0 2 11.7Z"
        fill="#5E6AD2"
      />
      <path
        d="M2.54 8.74L15.26 21.46A10 10 0 0 0 16.65 20.85L3.15 7.35A10 10 0 0 0 2.54 8.74Z"
        fill="#5E6AD2"
      />
      <path d="M3.83 6.23A10 10 0 1 1 17.77 20.17L3.83 6.23Z" fill="#5E6AD2" />
    </svg>
  );
}

function SlackIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      focusable="false"
      viewBox="0 0 24 24"
    >
      <path
        d="M9.4 2.3A1.9 1.9 0 1 0 9.4 6.1H11.3V4.2A1.9 1.9 0 0 0 9.4 2.3Z"
        fill="#36C5F0"
      />
      <rect fill="#36C5F0" height="3.8" rx="1.9" width="9" x="2.3" y="7.5" />
      <path
        d="M21.7 9.4A1.9 1.9 0 1 0 17.9 9.4V11.3H19.8A1.9 1.9 0 0 0 21.7 9.4Z"
        fill="#2EB67D"
      />
      <rect fill="#2EB67D" height="9" rx="1.9" width="3.8" x="12.7" y="2.3" />
      <path
        d="M14.6 21.7A1.9 1.9 0 1 0 14.6 17.9H12.7V19.8A1.9 1.9 0 0 0 14.6 21.7Z"
        fill="#ECB22E"
      />
      <rect fill="#ECB22E" height="3.8" rx="1.9" width="9" x="12.7" y="12.7" />
      <path
        d="M2.3 14.6A1.9 1.9 0 1 0 6.1 14.6V12.7H4.2A1.9 1.9 0 0 0 2.3 14.6Z"
        fill="#E01E5A"
      />
      <rect fill="#E01E5A" height="9" rx="1.9" width="3.8" x="7.5" y="12.7" />
    </svg>
  );
}

export function BuiltinConnectorIcon({
  className,
  connector,
}: {
  className?: string;
  connector: BuiltinConnectorKey;
}) {
  switch (connector) {
    case "gmail":
      return <GmailIcon className={className} />;
    case "outlook":
      return <OutlookIcon className={className} />;
    case "google_calendar":
      return <GoogleCalendarIcon className={className} />;
    case "github":
      return <GitHubIcon className={className} />;
    case "notion":
      return <NotionIcon className={className} />;
    case "linear":
      return <LinearIcon className={className} />;
    case "slack":
      return <SlackIcon className={className} />;
  }
}
