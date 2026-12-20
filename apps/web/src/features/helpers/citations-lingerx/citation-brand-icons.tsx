import type { ReactNode } from "react";

export type BuiltInBrandId =
  | "github"
  | "notion"
  | "linear"
  | "slack"
  | "discord"
  | "feishu"
  | "youtube"
  | "x"
  | "wikipedia"
  | "mdn"
  | "stackoverflow"
  | "google"
  | "anthropic"
  | "openai"
  | "cloudflare"
  | "vercel"
  | "apple"
  | "huggingface"
  | "npm"
  | "pypi"
  | "arxiv"
  | "reddit"
  | "zhihu"
  | "bilibili";

interface BrandMatchRule {
  readonly brandId: BuiltInBrandId;
  readonly domains: readonly string[];
}

const BRAND_RULES: readonly BrandMatchRule[] = [
  {
    brandId: "github",
    domains: ["github.com", "github.io", "githubusercontent.com"],
  },
  {
    brandId: "notion",
    domains: ["notion.so", "notion.site"],
  },
  {
    brandId: "linear",
    domains: ["linear.app"],
  },
  {
    brandId: "slack",
    domains: ["slack.com"],
  },
  {
    brandId: "discord",
    domains: ["discord.com", "discord.gg"],
  },
  {
    brandId: "feishu",
    domains: ["feishu.cn", "larksuite.com", "larkoffice.com"],
  },
  {
    brandId: "youtube",
    domains: ["youtube.com", "youtu.be"],
  },
  {
    brandId: "x",
    domains: ["x.com", "twitter.com"],
  },
  {
    brandId: "wikipedia",
    domains: ["wikipedia.org"],
  },
  {
    brandId: "mdn",
    domains: ["developer.mozilla.org", "mdn.mozilla.org"],
  },
  {
    brandId: "stackoverflow",
    domains: ["stackoverflow.com"],
  },
  {
    brandId: "google",
    domains: ["google.com"],
  },
  {
    brandId: "anthropic",
    domains: ["anthropic.com", "claude.ai"],
  },
  {
    brandId: "openai",
    domains: ["openai.com", "chatgpt.com"],
  },
  {
    brandId: "cloudflare",
    domains: ["cloudflare.com"],
  },
  {
    brandId: "vercel",
    domains: ["vercel.com"],
  },
  {
    brandId: "apple",
    domains: ["apple.com"],
  },
  {
    brandId: "huggingface",
    domains: ["huggingface.co"],
  },
  {
    brandId: "npm",
    domains: ["npmjs.com"],
  },
  {
    brandId: "pypi",
    domains: ["pypi.org"],
  },
  {
    brandId: "arxiv",
    domains: ["arxiv.org"],
  },
  {
    brandId: "reddit",
    domains: ["reddit.com", "redd.it"],
  },
  {
    brandId: "zhihu",
    domains: ["zhihu.com"],
  },
  {
    brandId: "bilibili",
    domains: ["bilibili.com", "b23.tv"],
  },
];

function normalizeHostForBrand(host: string | undefined): string {
  if (!host) return "";
  return host
    .trim()
    .toLowerCase()
    .replace(/\.+$/u, "")
    .replace(/^www\./u, "");
}

/**
 * Resolves a citation host to a Tier 1 built-in local brand SVG identifier.
 * Matching happens purely in memory with zero network calls and works even in
 * Flight Mode or when remote favicon auto-loading is turned off.
 */
export function resolveBuiltInBrandId(
  host: string | undefined,
): BuiltInBrandId | null {
  const normalized = normalizeHostForBrand(host);
  if (!normalized) return null;

  for (const rule of BRAND_RULES) {
    for (const domain of rule.domains) {
      if (normalized === domain || normalized.endsWith(`.${domain}`)) {
        return rule.brandId;
      }
    }
  }
  return null;
}

function renderBrandSvgBody(brandId: BuiltInBrandId): ReactNode {
  switch (brandId) {
    case "github":
      return (
        <path
          d="M12 2C6.48 2 2 6.58 2 12.26c0 4.53 2.87 8.38 6.84 9.74.5.09.68-.22.68-.49 0-.24-.01-1.04-.01-1.88-2.78.62-3.37-1.21-3.37-1.21-.45-1.19-1.11-1.5-1.11-1.5-.91-.64.07-.63.07-.63 1 .07 1.53 1.05 1.53 1.05.9 1.57 2.35 1.12 2.92.85.09-.66.35-1.12.63-1.38-2.22-.26-4.55-1.14-4.55-5.08 0-1.12.39-2.04 1.03-2.76-.1-.26-.45-1.3.1-2.71 0 0 .84-.27 2.75 1.05a9.3 9.3 0 0 1 5 0c1.91-1.32 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.64 1.03 2.76 0 3.95-2.34 4.82-4.57 5.07.36.32.68.94.68 1.9 0 1.37-.01 2.48-.01 2.82 0 .27.18.59.69.49A10.22 10.22 0 0 0 22 12.26C22 6.58 17.52 2 12 2Z"
          fill="currentColor"
        />
      );
    case "notion":
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.7">
          <rect height="17.5" rx="3" width="17.5" x="3.25" y="3.25" />
          <path
            d="M8.5 16.5V7.7l7 8.8V7.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      );
    case "linear":
      return (
        <g fill="#6E7BF2">
          <path d="M3.1 13.7a9.2 9.2 0 0 0 7.2 7.2L3.1 13.7Z" />
          <path d="M2.6 10.8 13.2 21.4c.7-.1 1.4-.3 2-.6L3.2 8.8c-.3.6-.5 1.3-.6 2Z" />
          <path d="M4.2 7.1 16.9 19.8c.5-.4 1-.8 1.4-1.3L5.5 5.7c-.5.4-.9.9-1.3 1.4Z" />
          <path d="M6.8 4.6 19.4 17.2a9.2 9.2 0 0 0-12.6-12.6Z" />
        </g>
      );
    case "slack":
      return (
        <g>
          <path
            d="M6.5 14a1.8 1.8 0 1 1-1.8-1.8h1.8V14Zm.9 0a1.8 1.8 0 1 1 3.6 0v4.5a1.8 1.8 0 1 1-3.6 0V14Z"
            fill="#E01E5A"
          />
          <path
            d="M9.2 6.5a1.8 1.8 0 1 1 1.8-1.8v1.8H9.2Zm0 .9a1.8 1.8 0 1 1 0 3.6H4.7a1.8 1.8 0 1 1 0-3.6h4.5Z"
            fill="#36C5F0"
          />
          <path
            d="M17.5 9.2a1.8 1.8 0 1 1 1.8 1.8h-1.8V9.2Zm-.9 0a1.8 1.8 0 1 1-3.6 0V4.7a1.8 1.8 0 1 1 3.6 0v4.5Z"
            fill="#2EB67D"
          />
          <path
            d="M14.8 17.5a1.8 1.8 0 1 1-1.8 1.8v-1.8h1.8Zm0-.9a1.8 1.8 0 1 1 0-3.6h4.5a1.8 1.8 0 1 1 0 3.6h-4.5Z"
            fill="#ECB22E"
          />
        </g>
      );
    case "discord":
      return (
        <path
          d="M19.5 5.8a15.3 15.3 0 0 0-3.8-1.2l-.5 1a14 14 0 0 0-6.4 0l-.5-1a15.3 15.3 0 0 0-3.8 1.2C2.2 9.4 1.6 12.9 1.9 16.3a15.6 15.6 0 0 0 4.7 2.4l1-1.6c-.5-.2-1-.4-1.5-.7l.4-.3c2.9 1.3 6.1 1.3 9 0l.4.3c-.5.3-1 .5-1.5.7l1 1.6a15.6 15.6 0 0 0 4.7-2.4c.4-4-.6-7.4-2.6-10.5ZM8.9 14.3c-.9 0-1.6-.8-1.6-1.8s.7-1.8 1.6-1.8 1.6.8 1.6 1.8-.7 1.8-1.6 1.8Zm6.2 0c-.9 0-1.6-.8-1.6-1.8s.7-1.8 1.6-1.8 1.6.8 1.6 1.8-.7 1.8-1.6 1.8Z"
          fill="#6875F5"
        />
      );
    case "feishu":
      return (
        <g>
          <path
            d="M4.2 5.4c3.6 1 6.7 3 8.9 5.8l-3.9 2.4C7 11.4 5.2 8.7 4.2 5.4Z"
            fill="#00D6B9"
          />
          <path
            d="M20.2 8.6c-4.2.9-8 3-10.9 6.2l3.1 4.2c2.8-3.2 5.7-6.6 7.8-10.4Z"
            fill="#3370FF"
          />
          <path
            d="M4.2 14.4c2.6.8 5.4 1.9 7.9 3.6l-2.6 1.8c-2-1.2-3.9-3-5.3-5.4Z"
            fill="#1456F0"
          />
        </g>
      );
    case "youtube":
      return (
        <g>
          <rect
            fill="#E62117"
            height="14.5"
            rx="3.8"
            width="20"
            x="2"
            y="4.75"
          />
          <path d="M10 9.1 15.8 12 10 14.9V9.1Z" fill="#FFFFFF" />
        </g>
      );
    case "x":
      return (
        <path
          d="M17.8 3.5h2.9l-6.3 7.2 7.4 9.8h-5.8l-4.5-6-5.2 6H3.4l6.7-7.7L3 3.5h5.9l4.1 5.4 4.8-5.4Zm-1 15.2h1.6L8.2 5.1H6.5l10.3 13.6Z"
          fill="currentColor"
        />
      );
    case "wikipedia":
      return (
        <path
          d="M3.2 6.2h3.4v1.1l-1 .2 2.9 7.8 2.2-5.1-1.3-2.7-1-.2V6.2h4v1.1l-1 .2 1.2 2.6 1.2-2.6-1-.2V6.2h3.6v1.1l-1.1.2-1.8 4 2.1 3.8 2.8-7.8-1-.2V6.2h3.4v1.1l-1 .2-4.4 10.6h-1.3l-2.3-4.7-2.4 4.7H7.4L4.2 7.5l-1-.2V6.2Z"
          fill="currentColor"
        />
      );
    case "mdn":
      return (
        <g fill="currentColor">
          <path d="M3 18.5V5.5h2.4l2.9 6.6 2.9-6.6h2.4v13h-2.1v-8l-2.4 5.5H7.5L5.1 10.5v8H3Z" />
          <path d="M15.8 18.5 19.3 5.5h2l-3.5 13h-2Z" />
        </g>
      );
    case "stackoverflow":
      return (
        <g>
          <path
            d="M5.5 14.5v5.5h13v-5.5h-1.8v3.7H7.3v-3.7H5.5Z"
            fill="currentColor"
          />
          <path
            d="M8.5 16.5h7v-1.7h-7v1.7Zm.2-3.4 6.8 1.4.4-1.7-6.8-1.4-.4 1.7Zm1-3.3 6.3 2.9.7-1.6-6.3-2.9-.7 1.6Zm1.8-3.1 5.4 4.5 1.1-1.3-5.4-4.5-1.1 1.3Zm3.4-3.3-1.4 1 4.2 5.6 1.4-1-4.2-5.6Z"
            fill="#F48024"
          />
        </g>
      );
    case "google":
      return (
        <g>
          <path
            d="M20.6 12.2c0-.7-.1-1.3-.2-1.9H12v3.6h4.8c-.2 1.1-.9 2.1-1.9 2.7v2.3h3.1c1.8-1.7 2.6-4.1 2.6-6.7Z"
            fill="#4285F4"
          />
          <path
            d="M12 21c2.4 0 4.5-.8 6-2.1l-3.1-2.3c-.8.6-1.8.9-2.9.9-2.3 0-4.2-1.5-4.9-3.6H4v2.4A9 9 0 0 0 12 21Z"
            fill="#34A853"
          />
          <path
            d="M7.1 13.9A5.4 5.4 0 0 1 6.8 12c0-.7.1-1.3.3-1.9V7.7H4A9 9 0 0 0 4 16.3l3.1-2.4Z"
            fill="#FBBC05"
          />
          <path
            d="M12 6.5c1.3 0 2.5.4 3.4 1.3l2.6-2.6A9 9 0 0 0 4 7.7l3.1 2.4c.7-2.1 2.6-3.6 4.9-3.6Z"
            fill="#EA4335"
          />
        </g>
      );
    case "anthropic":
      return (
        <path
          d="M14.7 4.5h2.9l4.4 15h-3l-1-3.6-3.3-11.4Zm-5.4 0h3l4.3 15h-2.9l-.9-3.1H7.9l-.9 3.1H4.1l5.2-15Zm-.6 9.3h3.3l-1.6-5.7-1.7 5.7Z"
          fill="#D97757"
        />
      );
    case "openai":
      return (
        <path
          d="M12 3a4.6 4.6 0 0 1 4.2 2.7 4.6 4.6 0 0 1 4.6 6.2 4.6 4.6 0 0 1-2.2 6.4 4.6 4.6 0 0 1-6.6 2.7 4.6 4.6 0 0 1-6.6-2.7 4.6 4.6 0 0 1-2.2-6.4 4.6 4.6 0 0 1 4.6-6.2A4.6 4.6 0 0 1 12 3Zm0 2.2a2.5 2.5 0 0 0-2.3 1.6l3.8 2.2V5.6c-.4-.3-.9-.4-1.5-.4Zm4.6 2.5-3.8 2.2 3.1 1.8a2.5 2.5 0 0 0 .7-4Zm-9.2 0a2.5 2.5 0 0 0 .7 4l3.1-1.8-3.8-2.2Zm4.6 2.9-2.2 1.3 2.2 1.3 2.2-1.3-2.2-1.3Zm5.2 2.2-3.8 2.2v3.3c.6 0 1.2-.2 1.7-.6a2.5 2.5 0 0 0 2.1-4.9Zm-10.4 0a2.5 2.5 0 0 0 2.1 4.9c.5.4 1.1.6 1.7.6v-3.3l-3.8-2.2Z"
          fill="currentColor"
        />
      );
    case "cloudflare":
      return (
        <path
          d="M17.2 14.3c.1-.4.2-.8.2-1.2 0-2.4-2-4.4-4.5-4.4-2 0-3.7 1.3-4.2 3.1a2.7 2.7 0 0 0-1.3-.3 2.8 2.8 0 0 0-2.8 2.7c-1.5.2-2.6 1.4-2.6 2.9 0 1.6 1.3 2.9 3 2.9h13.5c1.9 0 3.5-1.5 3.5-3.4 0-1.7-1.2-3-2.9-3.3l-1.9 1Z"
          fill="#F38020"
        />
      );
    case "vercel":
      return <path d="M12 4 21 19.5H3L12 4Z" fill="currentColor" />;
    case "apple":
      return (
        <path
          d="M15.4 3.2c.1 1.3-.4 2.5-1.2 3.3-.8.9-2 1.5-3.1 1.4-.1-1.2.4-2.5 1.2-3.3.8-.9 2-1.5 3.1-1.4Zm3.8 12.9c-.4 1-.9 2-1.6 2.9-.8 1.1-1.6 2.1-2.9 2.1-1.1 0-1.5-.7-2.8-.7s-1.8.7-2.9.7c-1.2 0-2.1-1.1-2.9-2.2-1.6-2.3-2.5-5.7-1-8.3.7-1.3 2-2.1 3.4-2.1 1.1 0 2.1.7 2.8.7.6 0 1.8-.9 3.1-.8 1.2.1 2.2.6 2.9 1.5-2.6 1.6-2.1 5 .5 6.2Z"
          fill="currentColor"
        />
      );
    case "huggingface":
      return (
        <g>
          <circle cx="12" cy="12" fill="#F59E0B" r="8.8" />
          <circle cx="9.1" cy="10.3" fill="#1F2937" r="1.2" />
          <circle cx="14.9" cy="10.3" fill="#1F2937" r="1.2" />
          <path
            d="M8.5 14c.8 1.4 2 2.1 3.5 2.1s2.7-.7 3.5-2.1"
            fill="none"
            stroke="#1F2937"
            strokeLinecap="round"
            strokeWidth="1.6"
          />
        </g>
      );
    case "npm":
      return (
        <g>
          <rect
            fill="#D63B3A"
            height="17"
            rx="2.5"
            width="17"
            x="3.5"
            y="3.5"
          />
          <path d="M7 17V7h10v10h-2.5V9.5h-2.5V17H7Z" fill="#FFFFFF" />
        </g>
      );
    case "pypi":
      return (
        <g>
          <path
            d="M11.9 3.5c-3.1 0-2.9 1.3-2.9 1.3v1.9h3v.6H7.2S4.5 7 4.5 10.4s2.3 3.3 2.3 3.3h1.4v-1.8s-.1-2.3 2.3-2.3h3.9s2.2 0 2.2-2.1V5.6s.3-2.1-4.7-2.1Zm-1.4 1.3a.8.8 0 1 1 0 1.6.8.8 0 0 1 0-1.6Z"
            fill="#3776AB"
          />
          <path
            d="M12.1 20.5c3.1 0 2.9-1.3 2.9-1.3v-1.9h-3v-.6h4.8s2.7.3 2.7-3.1-2.3-3.3-2.3-3.3h-1.4v1.8s.1 2.3-2.3 2.3H9.6s-2.2 0-2.2 2.1v1.9s-.3 2.1 4.7 2.1Zm1.4-1.3a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6Z"
            fill="#FFD43B"
          />
        </g>
      );
    case "arxiv":
      return (
        <path
          d="M5.5 4.2 12 10.6 18.5 4.2l1.6 1.6-6.4 6.2 6.4 6.2-1.6 1.6-6.5-6.4-6.5 6.4-1.6-1.6 6.4-6.2-6.4-6.2 1.6-1.6Z"
          fill="#C92A2A"
        />
      );
    case "reddit":
      return (
        <g>
          <circle cx="12" cy="12" fill="#FF4500" r="9.2" />
          <ellipse cx="12" cy="13.3" fill="#FFFFFF" rx="5.2" ry="3.7" />
          <circle cx="10.2" cy="12.9" fill="#FF4500" r="1" />
          <circle cx="13.8" cy="12.9" fill="#FF4500" r="1" />
          <path
            d="M12 9.6 13.3 6.2l2.6.6"
            fill="none"
            stroke="#FFFFFF"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.3"
          />
          <circle cx="16.4" cy="6.9" fill="#FFFFFF" r="1" />
        </g>
      );
    case "zhihu":
      return (
        <g>
          <rect fill="#1D8CFF" height="18" rx="4" width="18" x="3" y="3" />
          <path
            d="M7.5 8h4.7M9.7 8v8.2M7.2 12.1h5M13.5 8.2h3.4v7.5h-3.4V8.2Z"
            fill="none"
            stroke="#FFFFFF"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.6"
          />
        </g>
      );
    case "bilibili":
      return (
        <g>
          <path
            d="M8.2 4.6 10.4 7m5.4-2.4L13.6 7"
            fill="none"
            stroke="#FB7299"
            strokeLinecap="round"
            strokeWidth="1.6"
          />
          <rect
            fill="none"
            height="11.6"
            rx="2.8"
            stroke="#FB7299"
            strokeWidth="1.8"
            width="16.4"
            x="3.8"
            y="7.2"
          />
          <circle cx="9.2" cy="13" fill="#FB7299" r="1.2" />
          <circle cx="14.8" cy="13" fill="#FB7299" r="1.2" />
        </g>
      );
    default: {
      const _exhaustive: never = brandId;
      return _exhaustive;
    }
  }
}

export function CitationBrandIcon({
  brandId,
  size,
}: {
  readonly brandId: BuiltInBrandId;
  readonly size: number;
}) {
  return (
    <svg
      aria-hidden="true"
      className="block shrink-0 text-app-ink"
      focusable="false"
      height={size}
      viewBox="0 0 24 24"
      width={size}
    >
      {renderBrandSvgBody(brandId)}
    </svg>
  );
}
