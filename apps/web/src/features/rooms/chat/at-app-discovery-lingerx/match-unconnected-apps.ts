import type {
  TeamHubExternalApp,
  TeamHubExternalAppKey,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";

import { atAppDiscoveryMessages as m } from "./at-app-discovery.messages";

export interface UnconnectedAppDiscoveryItem {
  readonly description: string;
  readonly displayName: string;
  readonly key: TeamHubExternalAppKey;
  readonly logoUrl?: string;
}

/**
 * Public Connectors directory app keys matching `APP_GROUPS` in
 * `features/apps/app-groups.ts`, in canonical daily-work order. Apps outside
 * the public directory (e.g. `facebook`, `googledrive`, `feishu_mail`) are
 * never offered for discovery in the `@` picker.
 */
const PUBLIC_CATALOG_APP_ORDER: readonly string[] = [
  "github",
  "notion",
  "linear",
  "slack",
  "discord",
  "gmail",
  "outlook",
  "google_calendar",
  "outlook_calendar",
  "calendly",
  "granola",
  "google_meet",
  "figma",
  "canva",
  "higgsfield",
  "fal_ai",
];

const APP_ORDER_RANK = new Map<string, number>(
  PUBLIC_CATALOG_APP_ORDER.map((key, index) => [key, index]),
);

const APP_SUMMARY_MESSAGES: Readonly<Record<string, Message>> = {
  calendly: m.summaryCalendly,
  canva: m.summaryCanva,
  discord: m.summaryDiscord,
  fal_ai: m.summaryFalAi,
  figma: m.summaryFigma,
  github: m.summaryGitHub,
  gmail: m.summaryGmail,
  google_calendar: m.summaryGoogleCalendar,
  google_meet: m.summaryGoogleMeet,
  googledrive: m.summaryGoogleDrive,
  granola: m.summaryGranola,
  higgsfield: m.summaryHiggsfield,
  linear: m.summaryLinear,
  notion: m.summaryNotion,
  outlook: m.summaryOutlook,
  outlook_calendar: m.summaryOutlookCalendar,
  slack: m.summarySlack,
};

/**
 * Bilingual search aliases keyed by app slug (Unicode escapes keep source code
 * English-only while enabling Chinese keyword matching regardless of UI locale).
 */
const APP_SEARCH_ALIASES: Readonly<Record<string, string>> = {
  calendly:
    "calendly schedule booking meeting \u9884\u7ea6 \u65e5\u7a0b \u4f1a\u8bae",
  canva:
    "canva design poster slide \u53ef\u753b \u8bbe\u8ba1 \u6d77\u62a5 \u6f14\u793a",
  discord: "discord chat server channel \u793e\u533a \u9891\u9053 \u804a\u5929",
  fal_ai: "fal fal.ai ai image video \u751f\u6210 \u56fe\u50cf \u89c6\u9891",
  figma:
    "figma design ui prototype \u8bbe\u8ba1 \u539f\u578b \u8bbe\u8ba1\u7a3f",
  github:
    "github git repo repository issue pr code \u4ee3\u7801 \u4ed3\u5e93 \u5f00\u6e90",
  gmail:
    "gmail google mail email inbox \u90ae\u7bb1 \u90ae\u4ef6 \u8c37\u6b4c\u90ae\u7bb1",
  google_calendar:
    "google calendar gcal event schedule \u65e5\u5386 \u65e5\u7a0b \u8c37\u6b4c\u65e5\u5386",
  google_meet:
    "google meet video call meeting \u89c6\u9891\u4f1a\u8bae \u4f1a\u8bae",
  googledrive:
    "google drive gdrive file cloud \u4e91\u76d8 \u7f51\u76d8 \u8c37\u6b4c\u4e91\u76d8",
  granola:
    "granola notes meeting transcript \u4f1a\u8bae\u7eaa\u8981 \u7eaa\u8981",
  higgsfield: "higgsfield ai video image \u89c6\u9891 \u56fe\u50cf",
  linear:
    "linear issue ticket project sprint \u4efb\u52a1 \u5de5\u5355 \u9879\u76ee \u7f3a\u9677",
  notion:
    "notion doc docs wiki page database \u7b14\u8bb0 \u77e5\u8bc6\u5e93 \u6587\u6863 \u6570\u636e\u5e93",
  outlook:
    "outlook microsoft mail email \u5fae\u8f6f\u90ae\u7bb1 \u90ae\u7bb1 \u90ae\u4ef6",
  outlook_calendar:
    "outlook calendar microsoft schedule \u5fae\u8f6f\u65e5\u5386 \u65e5\u5386 \u65e5\u7a0b",
  slack:
    "slack chat workspace channel message \u6d88\u606f \u9891\u9053 \u5de5\u4f5c\u533a",
};

/** Whether a connection is established and therefore makes its app connected. */
export function isEstablishedExternalConnection(
  connection: Pick<TeamHubExternalConnection, "status">,
): boolean {
  return (
    connection.status === "active" ||
    connection.status === "disconnecting" ||
    connection.status === "revoke_pending"
  );
}

export function summaryMessageForApp(appKey: string): Message | undefined {
  return Object.hasOwn(APP_SUMMARY_MESSAGES, appKey)
    ? APP_SUMMARY_MESSAGES[appKey]
    : undefined;
}

export function connectExternalAppPath(
  tenantId: string,
  appKey: TeamHubExternalAppKey,
): string {
  return `/t/${encodeURIComponent(tenantId)}/apps?app=${encodeURIComponent(appKey)}`;
}

/**
 * Single-pass linear whitespace tokenizer (zero regexes, guaranteed O(n)).
 */
function splitSearchTokens(input: string): string[] {
  const lowered = input.toLowerCase();
  const tokens: string[] = [];
  let tokenStart = -1;
  for (let index = 0; index < lowered.length; index += 1) {
    const code = lowered.charCodeAt(index);
    const isSpace =
      code <= 0x20 || code === 0x3000 || code === 0x00a0 || code === 0xfeff;
    if (isSpace) {
      if (tokenStart !== -1) {
        tokens.push(lowered.slice(tokenStart, index));
        tokenStart = -1;
      }
    } else if (tokenStart === -1) {
      tokenStart = index;
    }
  }
  if (tokenStart !== -1) {
    tokens.push(lowered.slice(tokenStart));
  }
  return tokens;
}

/**
 * Replaces `_` and `-` with spaces in one linear pass without regexes.
 */
function normalizeSlugWords(slug: string): string {
  let out = "";
  for (let index = 0; index < slug.length; index += 1) {
    const ch = slug[index]!;
    out += ch === "_" || ch === "-" ? " " : ch;
  }
  return out;
}

/**
 * Strips `_`, `-`, and spaces in one linear pass so `@googledrive` matches
 * `google_drive` and `@googlecal` matches `google_calendar`.
 */
function compactIdentifier(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x5f || code === 0x2d || code === 0x3000) {
      continue;
    }
    out += value[index]!;
  }
  return out;
}

export interface FilterUnconnectedAppsOptions {
  /**
   * Matches `connect-app-flow.tsx` `canStart`: when the provider is configured,
   * apps with `availability !== "available"` are unavailable and excluded; when
   * unconfigured, catalog apps stay discoverable so users can open setup.
   */
  readonly providerConfigured?: boolean;
}

/**
 * Filters the catalog down to genuinely unconnected, connectable public-catalog
 * external apps in stable canonical order, excluding non-catalog apps,
 * unavailable apps (when provider is configured), and any app with an
 * established connection for the current tenant.
 */
export function filterUnconnectedApps(
  apps: readonly TeamHubExternalApp[],
  connections: readonly TeamHubExternalConnection[],
  options?: FilterUnconnectedAppsOptions,
): UnconnectedAppDiscoveryItem[] {
  const providerConfigured = options?.providerConfigured ?? true;
  const connectedProviders = new Set<string>();
  for (const connection of connections) {
    if (connection && isEstablishedExternalConnection(connection)) {
      connectedProviders.add(connection.provider);
    }
  }

  const seenKeys = new Set<string>();
  const unconnected: UnconnectedAppDiscoveryItem[] = [];
  for (const app of apps) {
    if (!app || !app.key || seenKeys.has(app.key)) continue;
    if (!APP_ORDER_RANK.has(app.key)) continue;
    if (providerConfigured && app.availability !== "available") continue;
    if (connectedProviders.has(app.key)) continue;
    seenKeys.add(app.key);
    unconnected.push({
      description: app.description ?? "",
      displayName: app.display_name || app.key,
      key: app.key,
      logoUrl: app.logo_url,
    });
  }

  unconnected.sort(
    (left, right) =>
      (APP_ORDER_RANK.get(left.key) ?? Number.MAX_SAFE_INTEGER) -
      (APP_ORDER_RANK.get(right.key) ?? Number.MAX_SAFE_INTEGER),
  );

  return unconnected;
}

/**
 * Single-pass O(n) bilingual substring/token matcher over unconnected apps.
 * Prefix hits on name/slug rank ahead of general substring hits while keeping
 * canonical tie order.
 */
export function matchUnconnectedApps(
  apps: readonly UnconnectedAppDiscoveryItem[],
  rawQuery: string,
  getLocalizedSummary?: (app: UnconnectedAppDiscoveryItem) => string,
): UnconnectedAppDiscoveryItem[] {
  const tokens = splitSearchTokens(rawQuery);
  if (tokens.length === 0) {
    return apps.slice();
  }

  const firstToken = tokens[0]!;
  const prefixMatches: UnconnectedAppDiscoveryItem[] = [];
  const otherMatches: UnconnectedAppDiscoveryItem[] = [];

  for (const app of apps) {
    const lowerName = app.displayName.toLowerCase();
    const lowerKey = app.key.toLowerCase();
    const spacedKey = normalizeSlugWords(lowerKey);
    const compactKey = compactIdentifier(lowerKey);
    const compactName = compactIdentifier(lowerName);
    const aliases = Object.hasOwn(APP_SEARCH_ALIASES, lowerKey)
      ? APP_SEARCH_ALIASES[lowerKey]!
      : "";
    const localizedSummary = getLocalizedSummary
      ? getLocalizedSummary(app).toLowerCase()
      : "";
    const lowerDesc = app.description.toLowerCase();
    const haystack = `${lowerName} ${compactName} ${lowerKey} ${spacedKey} ${compactKey} ${aliases} ${localizedSummary} ${lowerDesc}`;

    let matched = true;
    for (let i = 0; i < tokens.length; i += 1) {
      if (!haystack.includes(tokens[i]!)) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    if (
      lowerName.startsWith(firstToken) ||
      lowerKey.startsWith(firstToken) ||
      compactName.startsWith(firstToken) ||
      compactKey.startsWith(firstToken)
    ) {
      prefixMatches.push(app);
    } else {
      otherMatches.push(app);
    }
  }

  return prefixMatches.length > 0 && otherMatches.length > 0
    ? [...prefixMatches, ...otherMatches]
    : prefixMatches.length > 0
      ? prefixMatches
      : otherMatches;
}

/**
 * Used while offline/Airgap in the "All" tab to tell whether a query like
 * `@git` or `@cal` is targeting a cloud app (matching alias word prefixes so
 * unrelated person queries such as `@Al` / `@Alice` never trigger a cloud-app
 * offline notice via mid-word matches like `c[al]endar`).
 */
export function matchesKnownAppKeyword(rawQuery: string): boolean {
  const tokens = splitSearchTokens(rawQuery);
  if (tokens.length === 0) return true;
  for (const key of PUBLIC_CATALOG_APP_ORDER) {
    const aliases = Object.hasOwn(APP_SEARCH_ALIASES, key)
      ? APP_SEARCH_ALIASES[key]!
      : "";
    if (!aliases) continue;
    const words = splitSearchTokens(aliases);
    let allPresent = true;
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      let wordMatched = false;
      for (let j = 0; j < words.length; j += 1) {
        if (words[j]!.startsWith(token)) {
          wordMatched = true;
          break;
        }
      }
      if (!wordMatched) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) return true;
  }
  return false;
}
