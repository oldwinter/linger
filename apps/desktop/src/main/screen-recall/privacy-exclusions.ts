import type {
  ActiveWindowInfo,
  BuiltinPrivacyCategory,
  PrivacyDecision,
  PrivacyExclusionConfig,
} from "./types.js";

const BUILTIN_BLOCKED_APP_NAMES = [
  "1password",
  "bitwarden",
  "keepass",
  "keepassxc",
  "keychain access",
  "passwords",
  "dashlane",
  "lastpass",
  "enpass",
  "nordpass",
  "proton pass",
  "roboform",
  "secrets",
  "authy",
  "tor browser",
] as const;

const BUILTIN_BLOCKED_BUNDLE_PREFIXES = [
  "com.1password.",
  "com.agilebits.onepassword",
  "com.bitwarden.",
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "org.keepassxc.",
  "com.dashlane.",
  "com.lastpass.",
  "org.torproject.torbrowser",
] as const;

const BUILTIN_PRIVATE_WINDOW_PATTERNS = [
  "incognito",
  "inprivate",
  "private browsing",
  "private window",
  "private tab",
  "guest profile",
] as const;

const BUILTIN_SENSITIVE_TITLE_PATTERNS = [
  "online banking",
  "bank account",
  "credit card",
  "card number",
  "chase.com",
  "wells fargo",
  "bank of america",
  "citibank",
  "hsbc",
  "paypal",
  "stripe dashboard",
  "enter password",
  "change password",
  "reset password",
  "sign in",
  "log in",
  "two-factor",
  "2fa",
  "one-time passcode",
  "authenticator",
  "recovery key",
  "seed phrase",
  "secret key",
  "secrets manager",
  "private key",
  "tax return",
] as const;

const MAX_USER_REGEX_LENGTH = 120;
const UNSAFE_NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*?{]/;

export const BUILTIN_PRIVACY_CATEGORIES: readonly BuiltinPrivacyCategory[] = [
  {
    id: "password_managers",
    label: "Password Managers & Keychains",
    examples: ["1Password", "Bitwarden", "Keychain Access", "KeePassXC"],
  },
  {
    id: "private_browsing",
    label: "Private & Incognito Browser Windows",
    examples: ["Incognito", "InPrivate", "Private Browsing", "Tor Browser"],
  },
  {
    id: "banking_and_auth",
    label: "Banking, Payment & Authentication Prompts",
    examples: [
      "Online Banking",
      "2FA / Authenticator",
      "Sign In",
      "Seed Phrase",
    ],
  },
];

function matchUserPattern(title: string, rawPattern: string): boolean {
  const trimmed = rawPattern.trim();
  if (!trimmed) return false;
  const regexMatch = /^\/(.+)\/([gimsuy]*)$/.exec(trimmed);
  if (regexMatch) {
    const source = regexMatch[1]!;
    if (
      source.length > MAX_USER_REGEX_LENGTH ||
      UNSAFE_NESTED_QUANTIFIER_RE.test(source)
    ) {
      return false;
    }
    try {
      const flags = regexMatch[2]!.includes("i")
        ? regexMatch[2]!
        : `${regexMatch[2]!}i`;
      return new RegExp(source, flags).test(title);
    } catch {
      return false;
    }
  }
  return title.toLowerCase().includes(trimmed.toLowerCase());
}

export interface PrivacyGuardInput {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly exclusions: PrivacyExclusionConfig;
}

/**
 * Evaluates hardcoded security exclusions and user-editable blocklists before
 * a window is ever captured or sent to the local VLM/OCR indexer.
 */
export function evaluatePrivacyGuard(
  window: ActiveWindowInfo,
  guard: PrivacyGuardInput,
): PrivacyDecision {
  if (!guard.enabled) {
    return { allowed: false, reason: "disabled", matchedRule: "opt_in_off" };
  }
  if (guard.paused) {
    return { allowed: false, reason: "paused", matchedRule: "user_paused" };
  }
  if (window.isPrivate) {
    return {
      allowed: false,
      reason: "builtin_private_window",
      matchedRule: "window.isPrivate",
    };
  }

  const appLower = window.appName.trim().toLowerCase();
  const bundleLower = (window.bundleId ?? "").trim().toLowerCase();
  const titleLower = window.windowTitle.trim().toLowerCase();

  for (const blockedApp of BUILTIN_BLOCKED_APP_NAMES) {
    if (appLower === blockedApp || appLower.includes(blockedApp)) {
      return {
        allowed: false,
        reason: "builtin_app",
        matchedRule: blockedApp,
      };
    }
  }

  if (bundleLower) {
    for (const prefix of BUILTIN_BLOCKED_BUNDLE_PREFIXES) {
      if (bundleLower.startsWith(prefix)) {
        return {
          allowed: false,
          reason: "builtin_app",
          matchedRule: prefix,
        };
      }
    }
  }

  for (const pattern of BUILTIN_PRIVATE_WINDOW_PATTERNS) {
    if (titleLower.includes(pattern)) {
      return {
        allowed: false,
        reason: "builtin_private_window",
        matchedRule: pattern,
      };
    }
  }

  for (const pattern of BUILTIN_SENSITIVE_TITLE_PATTERNS) {
    if (titleLower.includes(pattern)) {
      return {
        allowed: false,
        reason: "builtin_sensitive_title",
        matchedRule: pattern,
      };
    }
  }

  for (const userApp of guard.exclusions.blockedApps) {
    const normalized = userApp.trim().toLowerCase();
    if (
      normalized &&
      (appLower === normalized || appLower.includes(normalized))
    ) {
      return {
        allowed: false,
        reason: "user_blocked_app",
        matchedRule: userApp,
      };
    }
  }

  for (const userPattern of guard.exclusions.blockedTitlePatterns) {
    if (matchUserPattern(window.windowTitle, userPattern)) {
      return {
        allowed: false,
        reason: "user_blocked_title",
        matchedRule: userPattern,
      };
    }
  }

  return { allowed: true };
}
