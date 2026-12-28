// Recognized meeting app catalog, browser-call heuristics, self-exclusion, and
// case-insensitive user exclusion matching for Meeting Call Auto-Detector
// (Anarlog Wave 2 PR-W2-B3). Pure module — zero runtime OS or Electron imports.

import {
  normalizeExcludedAppEntry,
  type DetectedMeetingApp,
} from "../../shared/meeting-call-detector-api.js";

export interface MeetingAppCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly bundleIds: readonly string[];
  readonly matchTokens: readonly string[];
}

export interface RawActiveMicClient {
  readonly name?: string;
  readonly bundleId?: string;
  readonly executable?: string;
  readonly windowTitle?: string;
  readonly mediaName?: string;
  readonly pid?: number;
}

// Self-exclusion list so LingerX's own microphone usage (Voice Mode, meeting
// capture, global dictation) and audio utilities are never classified as an
// external meeting call.
const SELF_OR_RECORDER_TOKENS = new Set([
  "linger",
  "lingerx",
  "com.heylinger.desktop",
  "dev.oldwinter.lingerx.desktop",
  "linger-computer-daemon",
  "sox",
  "rec",
  "arecord",
  "ffmpeg",
  "coreaudiod",
  "audiodg",
  "wireplumber",
  "pipewire",
  "pulseaudio",
]);

export const DEFAULT_MEETING_APP_CATALOG: readonly MeetingAppCatalogEntry[] = [
  {
    id: "zoom",
    name: "Zoom",
    bundleIds: ["us.zoom.xos", "zoomvideocommunications.zoomworkplace"],
    matchTokens: [
      "us.zoom.xos",
      "zoom.us",
      "zoom",
      "zoommeetings",
      "zoom workplace",
      "zoom.workplace",
      "zoomworkplace",
      "zoomvideocommunications.zoomworkplace",
      "cpthost",
      "zoom voiceengine",
    ],
  },
  {
    id: "tencent-meeting",
    name: "Tencent Meeting",
    bundleIds: ["com.tencent.meeting", "com.tencent.wemeet"],
    matchTokens: [
      "com.tencent.meeting",
      "com.tencent.wemeet",
      "wemeet",
      "wemeetapp",
      "tencentmeeting",
      "tencent meeting",
      "voov meeting",
      "voovmeeting",
      "\u817e\u8baf\u4f1a\u8bae",
    ],
  },
  {
    id: "feishu-lark",
    name: "Feishu / Lark",
    bundleIds: [
      "com.electron.lark",
      "com.bytedance.feishu",
      "com.larksuite.larkapp",
      "com.bytedance.lark",
    ],
    matchTokens: [
      "com.electron.lark",
      "com.bytedance.feishu",
      "com.larksuite.larkapp",
      "feishu",
      "lark",
      "larkmeetings",
      "lark meeting",
      "feishu meeting",
      "\u98de\u4e66",
    ],
  },
  {
    id: "microsoft-teams",
    name: "Microsoft Teams",
    bundleIds: [
      "com.microsoft.teams",
      "com.microsoft.teams2",
      "msteams_8wekyb3d8bbwe",
      "microsoft.teams",
      "microsoftteams",
    ],
    matchTokens: [
      "com.microsoft.teams",
      "com.microsoft.teams2",
      "microsoft.teams",
      "microsoftteams",
      "ms-teams",
      "msteams",
      "microsoft teams",
      "teams",
    ],
  },
  {
    id: "wechat",
    name: "WeChat",
    bundleIds: ["com.tencent.xinwechat", "com.tencent.weworkmac"],
    matchTokens: [
      "com.tencent.xinwechat",
      "wechat",
      "wechatapp",
      "weixin",
      "\u5fae\u4fe1",
    ],
  },
  {
    id: "slack",
    name: "Slack",
    bundleIds: [
      "com.tinyspeck.slackmacgap",
      "com.slack.slack",
      "91750d7e.slack",
    ],
    matchTokens: [
      "com.tinyspeck.slackmacgap",
      "com.slack.slack",
      "91750d7e.slack",
      "slack",
      "slack huddle",
    ],
  },
  {
    id: "discord",
    name: "Discord",
    bundleIds: [
      "com.hnc.discord",
      "com.hnc.discordptb",
      "com.hnc.discordcanary",
    ],
    matchTokens: [
      "com.hnc.discord",
      "discord",
      "discordptb",
      "discordcanary",
      "discord voice",
    ],
  },
  {
    id: "facetime",
    name: "FaceTime",
    bundleIds: ["com.apple.facetime"],
    matchTokens: ["com.apple.facetime", "facetime", "avconferenced"],
  },
  {
    id: "webex",
    name: "Webex",
    bundleIds: ["cisco-systems.spark", "com.cisco.webexmeetingsapp"],
    matchTokens: [
      "cisco-systems.spark",
      "com.cisco.webexmeetingsapp",
      "webex",
      "cisco webex",
      "ciscocollabhost",
      "webexmta",
    ],
  },
  {
    id: "google-meet",
    name: "Google Meet",
    bundleIds: [],
    matchTokens: ["google meet", "meet.google.com"],
  },
];

interface BrowserEntry {
  readonly label: string;
  readonly bundleIds: readonly string[];
  readonly tokens: readonly string[];
}

const KNOWN_BROWSERS: readonly BrowserEntry[] = [
  {
    label: "Google Chrome",
    bundleIds: ["com.google.chrome", "com.google.chrome.canary"],
    tokens: ["google chrome", "chrome", "com.google.chrome"],
  },
  {
    label: "Safari",
    bundleIds: ["com.apple.safari"],
    tokens: ["safari", "com.apple.safari"],
  },
  {
    label: "Microsoft Edge",
    bundleIds: ["com.microsoft.edgemac"],
    tokens: ["microsoft edge", "msedge", "edge", "com.microsoft.edgemac"],
  },
  {
    label: "Arc",
    bundleIds: ["company.thebrowser.browser"],
    tokens: ["arc", "company.thebrowser.browser"],
  },
  {
    label: "Brave",
    bundleIds: ["com.brave.browser"],
    tokens: ["brave browser", "brave", "com.brave.browser"],
  },
  {
    label: "Firefox",
    bundleIds: ["org.mozilla.firefox"],
    tokens: ["firefox", "org.mozilla.firefox"],
  },
  {
    label: "Chromium",
    bundleIds: ["org.chromium.chromium"],
    tokens: ["chromium", "org.chromium.chromium"],
  },
  {
    label: "Vivaldi",
    bundleIds: ["com.vivaldi.vivaldi"],
    tokens: ["vivaldi", "com.vivaldi.vivaldi"],
  },
  {
    label: "Opera",
    bundleIds: ["com.operasoftware.opera"],
    tokens: ["opera", "com.operasoftware.opera"],
  },
];

const BROWSER_MEETING_TITLE_HINTS: readonly {
  readonly id: string;
  readonly name: string;
  readonly patterns: readonly string[];
}[] = [
  {
    id: "google-meet",
    name: "Google Meet",
    patterns: ["meet.google.com", "google meet", "meet - "],
  },
  {
    id: "zoom",
    name: "Zoom",
    patterns: ["zoom.us", "zoom meeting", "zoom workplace"],
  },
  {
    id: "microsoft-teams",
    name: "Microsoft Teams",
    patterns: ["teams.microsoft.com", "microsoft teams"],
  },
  {
    id: "feishu-lark",
    name: "Feishu / Lark",
    patterns: ["feishu.cn", "larksuite.com", "lark meeting", "\u98de\u4e66"],
  },
  {
    id: "tencent-meeting",
    name: "Tencent Meeting",
    patterns: [
      "meeting.tencent.com",
      "tencent meeting",
      "voovmeeting",
      "\u817e\u8baf\u4f1a\u8bae",
    ],
  },
  {
    id: "slack",
    name: "Slack",
    patterns: ["app.slack.com", "slack huddle"],
  },
  {
    id: "discord",
    name: "Discord",
    patterns: ["discord.com", "discord"],
  },
  {
    id: "webex",
    name: "Webex",
    patterns: ["webex.com", "webex"],
  },
];

function stripExecutablePath(raw: string): string {
  const normalized = raw.trim().replaceAll("\\", "/");
  const lastSegment = normalized.split("/").filter(Boolean).at(-1) ?? "";
  return lastSegment
    .replace(/\.(?:exe|com|bat|cmd|msi|msix|app|bin)$/iu, "")
    .toLowerCase();
}

function normalizeToken(raw: string | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/\s+/gu, " ").toLowerCase();
}

function isSelfOrRecorder(client: RawActiveMicClient): boolean {
  const candidates = [
    normalizeToken(client.bundleId),
    normalizeToken(client.name),
    normalizeToken(client.executable),
    client.executable ? stripExecutablePath(client.executable) : "",
    client.name ? stripExecutablePath(client.name) : "",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (SELF_OR_RECORDER_TOKENS.has(candidate)) return true;
    if (
      candidate.startsWith("com.heylinger.") ||
      candidate.startsWith("dev.oldwinter.lingerx")
    ) {
      return true;
    }
  }
  return false;
}

function tokenMatchesCandidate(candidate: string, token: string): boolean {
  if (!candidate || !token) return false;
  if (candidate === token) return true;
  // Handle Windows Packaged Family Names (e.g. `msteams_8wekyb3d8bbwe` or
  // `us.zoom.xos_...`) and macOS helper suffixes (`zoom.us helper`).
  if (
    candidate.startsWith(`${token}_`) ||
    candidate.startsWith(`${token}.`) ||
    candidate.startsWith(`${token} `) ||
    candidate.includes(`/${token}`)
  ) {
    return true;
  }
  // Handle dotted reverse-DNS / Windows PFN package segments (e.g.
  // `com.slack.slack`, `91750d7e.slack_8she8kybcnzg4`, `microsoft.teams_...`).
  if (
    token.length >= 5 &&
    (candidate.endsWith(`.${token}`) ||
      candidate.includes(`.${token}_`) ||
      candidate.includes(`.${token}.`))
  ) {
    return true;
  }
  // Allow substring match for multi-word or CJK display tokens (length >= 2
  // for non-ASCII or >= 5 for ASCII) without falsely matching short substrings.
  const isNonAscii = /[^\x20-\x7e]/u.test(token);
  if ((isNonAscii && token.length >= 2) || token.length >= 6) {
    return candidate.includes(token);
  }
  return false;
}

function matchBrowser(client: RawActiveMicClient): BrowserEntry | undefined {
  const bundle = normalizeToken(client.bundleId);
  const name = normalizeToken(client.name);
  const exeBase = client.executable
    ? stripExecutablePath(client.executable)
    : "";
  const candidates = [bundle, name, exeBase].filter(Boolean);

  for (const browser of KNOWN_BROWSERS) {
    for (const candidate of candidates) {
      if (
        browser.bundleIds.some((id) => tokenMatchesCandidate(candidate, id)) ||
        browser.tokens.some((tok) => tokenMatchesCandidate(candidate, tok))
      ) {
        return browser;
      }
    }
  }
  return undefined;
}

/**
 * Classifies a raw active-microphone client into a recognized `DetectedMeetingApp`
 * using the extensible catalog plus browser-call heuristics. Returns `null` for
 * LingerX itself, OS audio daemons, or unrecognized non-meeting apps.
 */
export function matchMeetingApp(
  client: RawActiveMicClient,
  catalog: readonly MeetingAppCatalogEntry[] = DEFAULT_MEETING_APP_CATALOG,
): DetectedMeetingApp | null {
  if (isSelfOrRecorder(client)) return null;

  const bundle = normalizeToken(client.bundleId);
  const name = normalizeToken(client.name);
  const exeRaw = normalizeToken(client.executable);
  const exeBase = client.executable
    ? stripExecutablePath(client.executable)
    : "";
  const media = normalizeToken(client.mediaName);
  const candidates = [bundle, name, exeBase, exeRaw, media].filter(Boolean);

  for (const entry of catalog) {
    if (
      bundle &&
      entry.bundleIds.some((id) => tokenMatchesCandidate(bundle, id))
    ) {
      return buildDetectedApp(entry.id, entry.name, client);
    }
    for (const candidate of candidates) {
      if (
        entry.matchTokens.some((tok) => tokenMatchesCandidate(candidate, tok))
      ) {
        return buildDetectedApp(entry.id, entry.name, client);
      }
    }
  }

  // Browser call heuristics: when a recognized browser actively holds the
  // microphone, refine via window/tab title hint (Google Meet, web Zoom, etc.)
  // or classify as a browser call so calls in browser tabs are never missed.
  const browser = matchBrowser(client);
  if (browser) {
    const titleHint = normalizeToken(client.windowTitle);
    if (titleHint) {
      for (const hint of BROWSER_MEETING_TITLE_HINTS) {
        if (hint.patterns.some((pat) => titleHint.includes(pat))) {
          return buildDetectedApp(hint.id, hint.name, client);
        }
      }
    }
    return buildDetectedApp("browser-call", `${browser.label} Call`, client);
  }

  return null;
}

function buildDetectedApp(
  id: string,
  name: string,
  client: RawActiveMicClient,
): DetectedMeetingApp {
  const bundleId = client.bundleId?.trim() || undefined;
  const executable = client.executable?.trim() || undefined;
  return {
    id,
    name,
    ...(bundleId ? { bundleId } : {}),
    ...(executable ? { executable } : {}),
  };
}

/**
 * Case-insensitively determines whether `app` matches any entry in the user's
 * `excludedApps` list by canonical id, display name, bundleId, executable name,
 * or recognized catalog aliases.
 */
export function isMeetingAppExcluded(
  app: DetectedMeetingApp,
  excludedApps: readonly string[],
  catalog: readonly MeetingAppCatalogEntry[] = DEFAULT_MEETING_APP_CATALOG,
): boolean {
  if (excludedApps.length === 0) return false;
  const normalizedExclusions = new Set<string>();
  for (const raw of excludedApps) {
    const norm = normalizeExcludedAppEntry(raw);
    if (norm) normalizedExclusions.add(norm);
  }
  if (normalizedExclusions.size === 0) return false;

  const appTokens = new Set<string>();
  const addToken = (val: string | undefined): void => {
    const norm = normalizeToken(val);
    if (norm) appTokens.add(norm);
  };
  addToken(app.id);
  addToken(app.name);
  addToken(app.bundleId);
  addToken(app.executable);
  if (app.executable) addToken(stripExecutablePath(app.executable));
  if (app.name) addToken(stripExecutablePath(app.name));

  // Include catalog aliases for the matched canonical app id so excluding
  // "wemeet" or the localized name also excludes canonical "tencent-meeting".
  const entry = catalog.find((item) => item.id === app.id);
  if (entry) {
    for (const id of entry.bundleIds) addToken(id);
    for (const tok of entry.matchTokens) addToken(tok);
  }

  for (const excluded of normalizedExclusions) {
    const excludedStripped = stripExecutablePath(excluded);
    if (
      appTokens.has(excluded) ||
      (excludedStripped && appTokens.has(excludedStripped))
    ) {
      return true;
    }
    // Also match when the user excluded a browser name (e.g. "chrome" or
    // "google chrome") for a `browser-call` detection.
    if (
      app.id === "browser-call" &&
      [...appTokens].some(
        (tok) =>
          tok === `${excluded} call` || tokenMatchesCandidate(tok, excluded),
      )
    ) {
      return true;
    }
  }
  return false;
}
