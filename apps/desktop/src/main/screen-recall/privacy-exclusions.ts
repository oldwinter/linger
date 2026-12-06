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
  "yubico authenticator",
  "tor browser",
  // Localized macOS/desktop password manager names (zh-Hans).
  "\u94a5\u5319\u4e32\u8bbf\u95ee", // zh-Hans: Keychain Access
  "\u5bc6\u7801\u7ba1\u7406\u5668", // zh-Hans: Password Manager
] as const;

const BUILTIN_BLOCKED_EXACT_APP_NAMES = [
  "\u5bc6\u7801", // zh-Hans: Apple Passwords app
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
  "com.enpass.",
  "com.nordpass.",
  "me.proton.pass",
  "com.roboform.",
  "com.authy.",
  "com.yubico.",
  "org.torproject.torbrowser",
] as const;

const BUILTIN_PRIVATE_WINDOW_PATTERNS = [
  "incognito",
  "inprivate",
  "private browsing",
  "private window",
  "private tab",
  "private mode",
  "guest profile",
  "tor browser",
  // Localized incognito / private browsing labels (zh-Hans, ja).
  "\u65e0\u75d5", // zh-Hans: incognito
  "\u9690\u79c1\u6d4f\u89c8", // zh-Hans: private browsing
  "\u79c1\u5bc6\u6d4f\u89c8", // zh-Hans: private browsing (Safari)
  "\u9690\u8eab\u6a21\u5f0f", // zh-Hans: incognito mode
  "プライバシー",
] as const;

const BUILTIN_BRACKETED_PRIVATE_RE = /[[(]\s*private\s*[\])]/i;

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
  "alipay",
  "wechat pay",
  "stripe dashboard",
  "checkout",
  "payment",
  "billing",
  "wire transfer",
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
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  ".ssh/",
  "kubeconfig",
  ".aws/credentials",
  "aws_secret",
  "api_key",
  "access_token",
  ".pem",
  // Localized payment, banking, OTP, and secret labels (zh-Hans).
  "\u7f51\u94f6", // zh-Hans: online bank
  "\u7f51\u4e0a\u94f6\u884c", // zh-Hans: online banking
  "\u624b\u673a\u94f6\u884c", // zh-Hans: mobile banking
  "\u652f\u4ed8\u5b9d", // zh-Hans: Alipay
  "\u5fae\u4fe1\u652f\u4ed8", // zh-Hans: WeChat Pay
  "\u6536\u94f6\u53f0", // zh-Hans: checkout counter
  "\u652f\u4ed8\u5bc6\u7801", // zh-Hans: payment password
  "\u4fe1\u7528\u5361", // zh-Hans: credit card
  "\u94f6\u884c\u5361", // zh-Hans: bank card
  "\u9a8c\u8bc1\u7801", // zh-Hans: verification code
  "\u53cc\u56e0\u7d20", // zh-Hans: two-factor
  "\u52a9\u8bb0\u8bcd", // zh-Hans: seed phrase
  "\u79c1\u94a5", // zh-Hans: private key
] as const;

const BUILTIN_SENSITIVE_TITLE_REGEXES = [
  {
    label: ".env",
    pattern: /(?:^|[\s/\\:(['"`])\.env(?:\.[a-z0-9_-]+)?(?:$|[\s/\\:)'"`])/i,
  },
  {
    label: "ssh_session_secret",
    pattern: /\b(?:ssh|scp|sftp)\b.*\b(?:key|secret|token|password|prod)\b/i,
  },
] as const;

const MAX_USER_REGEX_LENGTH = 120;
const MAX_REGEX_INPUT_LENGTH = 2_048;
const MAX_REGEX_BRACE_BOUND = 32;
const MAX_UNBOUNDED_QUANTIFIERS = 2;
const MAX_BOUNDED_REPEATERS = 4;
const ALLOWED_USER_REGEX_FLAGS = new Set(["i", "m", "s", "u"]);
// Strips Unicode Format characters (zero-width spaces/joiners, bidi overrides,
// soft hyphens, BOM) plus CGJ/MVS so obfuscated titles cannot evade privacy rules.
const INVISIBLE_FORMAT_CHARS_RE = /\p{Cf}|\u034F|\u180E/gu;

/**
 * Normalizes window metadata strings with NFKC compatibility folding, stripping
 * zero-width / bidi-override characters and collapsing whitespace so visually
 * confusable variants cannot bypass privacy rules.
 */
export function normalizePrivacyText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(INVISIBLE_FORMAT_CHARS_RE, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

interface RegexGroupFrame {
  hasRepeater: boolean;
  hasAlternation: boolean;
  endsWithUnbounded: boolean;
  outerPrevUnbounded: boolean;
}

/**
 * Validates that a user-supplied regular expression cannot trigger catastrophic
 * exponential or high-order polynomial backtracking (ReDoS).
 */
export function isSafeUserRegex(source: string): boolean {
  if (source.length === 0 || source.length > MAX_USER_REGEX_LENGTH) {
    return false;
  }
  const stack: RegexGroupFrame[] = [];
  let inCharClass = false;
  let prevUnitUnbounded = false;
  let currAtomPrecededByUnbounded = false;
  let lastWasQuantifiableAtom = false;
  let unboundedCount = 0;
  let boundedRepeaterCount = 0;

  const parseQuantifierAt = (
    idx: number,
  ): {
    readonly endIndex: number;
    readonly repeating: boolean;
    readonly unbounded: boolean;
  } | null => {
    const ch = source[idx];
    if (ch === "+" || ch === "*") {
      let end = idx + 1;
      if (source[end] === "?") end += 1;
      return { endIndex: end, repeating: true, unbounded: true };
    }
    if (ch === "?") {
      let end = idx + 1;
      if (source[end] === "?") end += 1;
      return { endIndex: end, repeating: false, unbounded: false };
    }
    if (ch === "{") {
      const match = /^\{(\d{1,6})(?:,(\d{0,6}))?\}/.exec(source.slice(idx));
      if (!match) return null;
      const min = Number(match[1]);
      const hasComma = match[2] !== undefined;
      const max =
        hasComma && match[2] !== ""
          ? Number(match[2])
          : hasComma
            ? Infinity
            : min;
      if (
        !Number.isFinite(min) ||
        min > MAX_REGEX_BRACE_BOUND ||
        (Number.isFinite(max) && (max > MAX_REGEX_BRACE_BOUND || max < min))
      ) {
        return { endIndex: -1, repeating: true, unbounded: true };
      }
      let end = idx + match[0].length;
      if (source[end] === "?") end += 1;
      return {
        endIndex: end,
        repeating: max > 1,
        unbounded: !Number.isFinite(max),
      };
    }
    return null;
  };

  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\\") {
      if (i + 1 >= source.length) return false;
      const next = source[i + 1]!;
      // Disallow backreferences (\1-\9, \k<name>) outside character classes.
      if (!inCharClass && ((next >= "1" && next <= "9") || next === "k")) {
        return false;
      }
      i += 2;
      if (!inCharClass) {
        currAtomPrecededByUnbounded = prevUnitUnbounded;
        prevUnitUnbounded = false;
        lastWasQuantifiableAtom = true;
      }
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        lastWasQuantifiableAtom = true;
      }
      i += 1;
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      currAtomPrecededByUnbounded = prevUnitUnbounded;
      prevUnitUnbounded = false;
      lastWasQuantifiableAtom = false;
      i += 1;
      continue;
    }

    if (ch === "(") {
      if (source[i + 1] === "?") {
        const marker = source[i + 2];
        // Allow only non-capturing groups (?:...) and named groups (?<name>...),
        // rejecting lookaheads/lookbehinds (?=, ?!, ?<=, ?<!).
        if (marker === "=" || marker === "!") {
          return false;
        }
        if (
          marker === "<" &&
          (source[i + 3] === "=" || source[i + 3] === "!")
        ) {
          return false;
        }
      }
      stack.push({
        hasRepeater: false,
        hasAlternation: false,
        endsWithUnbounded: false,
        outerPrevUnbounded: prevUnitUnbounded,
      });
      currAtomPrecededByUnbounded = prevUnitUnbounded;
      lastWasQuantifiableAtom = false;
      i += 1;
      continue;
    }

    if (ch === "|") {
      const top = stack[stack.length - 1];
      if (top) {
        top.hasAlternation = true;
        if (prevUnitUnbounded) top.endsWithUnbounded = true;
        prevUnitUnbounded = top.outerPrevUnbounded;
      } else {
        prevUnitUnbounded = false;
      }
      currAtomPrecededByUnbounded = prevUnitUnbounded;
      lastWasQuantifiableAtom = false;
      i += 1;
      continue;
    }

    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) return false;
      const groupEndsUnbounded = frame.endsWithUnbounded || prevUnitUnbounded;
      const quant = parseQuantifierAt(i + 1);
      if (quant) {
        if (quant.endIndex < 0) return false;
        if (quant.repeating && (frame.hasRepeater || frame.hasAlternation)) {
          return false;
        }
        if (quant.unbounded) {
          unboundedCount += 1;
          if (
            unboundedCount > MAX_UNBOUNDED_QUANTIFIERS ||
            frame.outerPrevUnbounded
          ) {
            return false;
          }
          prevUnitUnbounded = true;
        } else {
          if (quant.repeating) {
            boundedRepeaterCount += 1;
            if (boundedRepeaterCount > MAX_BOUNDED_REPEATERS) return false;
          }
          prevUnitUnbounded = groupEndsUnbounded;
        }
        const parent = stack[stack.length - 1];
        if (parent) {
          if (frame.hasRepeater || quant.repeating || quant.unbounded) {
            parent.hasRepeater = true;
          }
          if (frame.hasAlternation) parent.hasAlternation = true;
        }
        currAtomPrecededByUnbounded = false;
        lastWasQuantifiableAtom = false;
        i = quant.endIndex;
        continue;
      }
      const parent = stack[stack.length - 1];
      if (parent) {
        if (frame.hasRepeater) parent.hasRepeater = true;
        if (frame.hasAlternation) parent.hasAlternation = true;
      }
      lastWasQuantifiableAtom = true;
      currAtomPrecededByUnbounded = frame.outerPrevUnbounded;
      prevUnitUnbounded = groupEndsUnbounded;
      i += 1;
      continue;
    }

    if (ch === "+" || ch === "*" || ch === "?" || ch === "{") {
      const quant = parseQuantifierAt(i);
      if (quant) {
        if (quant.endIndex < 0 || !lastWasQuantifiableAtom) return false;
        if (quant.unbounded) {
          unboundedCount += 1;
          if (
            unboundedCount > MAX_UNBOUNDED_QUANTIFIERS ||
            currAtomPrecededByUnbounded
          ) {
            return false;
          }
          prevUnitUnbounded = true;
        } else {
          if (quant.repeating) {
            boundedRepeaterCount += 1;
            if (boundedRepeaterCount > MAX_BOUNDED_REPEATERS) return false;
          }
          prevUnitUnbounded = false;
        }
        const top = stack[stack.length - 1];
        if (top && (quant.repeating || quant.unbounded || ch === "?")) {
          top.hasRepeater = true;
        }
        currAtomPrecededByUnbounded = false;
        lastWasQuantifiableAtom = false;
        i = quant.endIndex;
        continue;
      }
    }

    // Ordinary literal or anchor.
    lastWasQuantifiableAtom = ch !== "^" && ch !== "$";
    if (ch !== "^" && ch !== "$") {
      currAtomPrecededByUnbounded = prevUnitUnbounded;
      prevUnitUnbounded = false;
    }
    i += 1;
  }

  return !inCharClass && stack.length === 0;
}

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

function matchUserPattern(
  normalizedTitle: string,
  rawPattern: string,
): boolean {
  const trimmed = rawPattern.trim();
  if (!trimmed) return false;
  const regexMatch = /^\/(.+)\/([gimsuy]*)$/.exec(trimmed);
  if (regexMatch) {
    const source = regexMatch[1]!;
    if (!isSafeUserRegex(source)) {
      return false;
    }
    const rawFlags = regexMatch[2]!;
    const filteredFlags = [...new Set(rawFlags)]
      .filter((flag) => ALLOWED_USER_REGEX_FLAGS.has(flag))
      .join("");
    const flags = filteredFlags.includes("i")
      ? filteredFlags
      : `${filteredFlags}i`;
    try {
      const boundedTitle = normalizedTitle.slice(0, MAX_REGEX_INPUT_LENGTH);
      return new RegExp(source, flags).test(boundedTitle);
    } catch {
      return false;
    }
  }
  const normalizedPattern = normalizePrivacyText(trimmed);
  if (!normalizedPattern) return false;
  return normalizedTitle.includes(normalizedPattern);
}

export interface PrivacyGuardInput {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly exclusions: PrivacyExclusionConfig;
}

/**
 * Evaluates hardcoded security exclusions and user-editable blocklists before
 * a window is ever captured or sent to the local VLM/OCR indexer.
 * Fails closed when foreground application metadata is missing.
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

  const appLower = normalizePrivacyText(window.appName);
  const bundleLower = normalizePrivacyText(window.bundleId ?? "");
  const titleLower = normalizePrivacyText(window.windowTitle);

  // Fail closed when foreground app identity cannot be determined.
  if (!appLower && !bundleLower) {
    return {
      allowed: false,
      reason: "missing_metadata",
      matchedRule: "empty_app_metadata",
    };
  }

  for (const exactApp of BUILTIN_BLOCKED_EXACT_APP_NAMES) {
    if (appLower === exactApp) {
      return {
        allowed: false,
        reason: "builtin_app",
        matchedRule: exactApp,
      };
    }
  }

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

  if (BUILTIN_BRACKETED_PRIVATE_RE.test(titleLower)) {
    return {
      allowed: false,
      reason: "builtin_private_window",
      matchedRule: "[private]",
    };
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

  for (const { label, pattern } of BUILTIN_SENSITIVE_TITLE_REGEXES) {
    if (pattern.test(titleLower.slice(0, MAX_REGEX_INPUT_LENGTH))) {
      return {
        allowed: false,
        reason: "builtin_sensitive_title",
        matchedRule: label,
      };
    }
  }

  for (const userApp of guard.exclusions.blockedApps) {
    const normalized = normalizePrivacyText(userApp);
    if (
      normalized &&
      (appLower === normalized ||
        appLower.includes(normalized) ||
        (bundleLower.length > 0 &&
          (bundleLower === normalized || bundleLower.includes(normalized))))
    ) {
      return {
        allowed: false,
        reason: "user_blocked_app",
        matchedRule: userApp,
      };
    }
  }

  for (const userPattern of guard.exclusions.blockedTitlePatterns) {
    if (matchUserPattern(titleLower, userPattern)) {
      return {
        allowed: false,
        reason: "user_blocked_title",
        matchedRule: userPattern,
      };
    }
  }

  return { allowed: true };
}
