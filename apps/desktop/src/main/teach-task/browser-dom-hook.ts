// Isolated browser DOM semantic event observer generator & parser.
// Zero runtime "electron" imports.
import { z } from "zod";

import {
  TEACH_TASK_MASK_PLACEHOLDER,
  type TeachTaskStepKind,
} from "../../shared/teach-task.js";

export const BROWSER_DOM_HOOK_PREFIX = "__LINGER_TEACH_DOM__:";
export const TEACH_TASK_ISOLATED_WORLD_ID = 9_417;
export const BROWSER_DOM_OBSERVER_SYMBOL_KEY = "linger.teachTask.domObserver";
const MAX_HOOK_MESSAGE_CHARS = 8_192;

const domEventSchema = z
  .object({
    kind: z.enum(["click", "input", "select", "submit"]),
    url: z.string().max(2_048).optional(),
    windowTitle: z.string().max(300).optional(),
    targetLabel: z.string().max(240),
    targetRole: z.string().max(80).optional(),
    targetSelectorHint: z.string().max(240).optional(),
    fieldName: z.string().max(120).optional(),
    fieldId: z.string().max(120).optional(),
    placeholder: z.string().max(160).optional(),
    inputType: z.string().max(40).optional(),
    autocomplete: z.string().max(120).optional(),
    value: z.string().max(320).optional(),
    preMasked: z.boolean().optional(),
    pageHasPasswordInput: z.boolean().optional(),
  })
  .strict();

export type ParsedBrowserDomEvent = z.infer<typeof domEventSchema> & {
  readonly kind: Extract<
    TeachTaskStepKind,
    "click" | "input" | "select" | "submit"
  >;
};

export function parseBrowserDomHookMessage(
  message: string,
  expectedNonce: string,
): ParsedBrowserDomEvent | null {
  if (!expectedNonce || !message || message.length > MAX_HOOK_MESSAGE_CHARS) {
    return null;
  }
  const marker = `${BROWSER_DOM_HOOK_PREFIX}${expectedNonce}:`;
  if (!message.startsWith(marker)) {
    return null;
  }
  const jsonSlice = message.slice(marker.length);
  if (!jsonSlice) return null;
  try {
    const raw: unknown = JSON.parse(jsonSlice);
    const parsed = domEventSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const DOM_SENSITIVE_NAME_RE =
  /(password|passwd|passphrase|passcode|pwd|secret|token|apikey|api_key|otp|totp|2fa|mfa|captcha|pin|cvv|cvc|cvn|ssn|credit.?card|card.?number|verify|verification|auth.?code|security.?code|\u5bc6\u7801|\u9a8c\u8bc1\u7801|\u52a8\u6001\u7801|\u53e3\u4ee4|\u6388\u6743\u7801|\u8eab\u4efd\u8bc1|\u94f6\u884c\u5361)/i;

const DOM_SECRET_VALUE_RES: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{10,}\b/,
  /\bnpm_[A-Za-z0-9]{20,}\b/,
  /\bhf_[A-Za-z0-9]{20,}\b/,
  /\bwhsec_[A-Za-z0-9_-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bASIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\b(?:pk|sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/,
  /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{16,}\b/i,
  /\b[Bb][Aa][Ss][Ii][Cc][ \t]+(?=[A-Za-z0-9._~+/=-]{6,})(?=[A-Za-z0-9._~+/=-]*(?:[a-z][A-Z]|[A-Z]{2,}[a-z]|[0-9+/=]))[A-Za-z0-9._~+/=-]{6,}/,
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:password|passwd|passphrase|passcode|secret|api[_-]?key|access[_-]?token|token)\s*[:=]\s*\S{6,}/i,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:[^@\s/]+@/i,
  /(?<![0-9A-Za-z-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![0-9A-Za-z-])/,
  /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/,
  /(?<![0-9A-Za-z])(?:\+?86[\s-]?)?1[3-9]\d(?:[\s-]?\d{4}){2}(?![0-9A-Za-z])/,
  /(?<![0-9A-Za-z-])(?:3[47]\d{2}[ -]?\d{6}[ -]?\d{5}|(?:4\d{3}|5[1-5]\d{2}|6(?:011|2\d{2}|5\d{2})|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720))[ -]?\d{4}[ -]?\d{4}[ -]?\d{4})(?![0-9A-Za-z-])/,
];

/**
 * Generates an isolated DOM semantic observer script injected ONLY while a
 * Teach-a-Task recording session is attached to a preview WebContentsView.
 * Passwords, OTPs, and secret-shaped fields are replaced with
 * `{{vault_or_user_input}}` inside the page before any event is emitted.
 */
export function buildBrowserDomObserverScript(nonce: string): string {
  const safeNonce = JSON.stringify(nonce);
  const safePrefix = JSON.stringify(BROWSER_DOM_HOOK_PREFIX + nonce + ":");
  const safePlaceholder = JSON.stringify(TEACH_TASK_MASK_PLACEHOLDER);
  const sensitiveNameReLiteral = DOM_SENSITIVE_NAME_RE.toString();
  const secretValueResLiteral =
    "[" + DOM_SECRET_VALUE_RES.map((re) => re.toString()).join(", ") + "]";

  return `(() => {
  const NONCE = ${safeNonce};
  const PREFIX = ${safePrefix};
  const PLACEHOLDER = ${safePlaceholder};
  const REGISTRY_KEY = Symbol.for(${JSON.stringify(BROWSER_DOM_OBSERVER_SYMBOL_KEY)});
  const existing = globalThis[REGISTRY_KEY];
  if (typeof existing === "function") {
    try {
      if (existing("check", NONCE) === true) return true;
    } catch {
      // Ignore foreign handler errors.
    }
    return false;
  }

  const SENSITIVE_NAME_RE = ${sensitiveNameReLiteral};
  const SENSITIVE_AC = new Set(["current-password", "new-password", "one-time-code", "cc-number", "cc-csc", "cc-exp"]);
  const SECRET_VALUE_RES = ${secretValueResLiteral};

  function stripNul(s) {
    if (!s) return "";
    const str = String(s);
    return str.indexOf("\\0") >= 0 ? str.replace(/\\0/g, "") : str;
  }

  function containsSecret(s) {
    if (!s) return false;
    const norm = stripNul(s);
    for (let i = 0; i < SECRET_VALUE_RES.length; i += 1) {
      if (SECRET_VALUE_RES[i].test(norm)) return true;
    }
    return false;
  }

  function trimText(s, max) {
    if (!s) return "";
    const norm = stripNul(s).replace(/\\s+/g, " ").trim();
    return norm.length > max ? norm.slice(0, max - 1) + "\\u2026" : norm;
  }

  function isContentEditableEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable === true) return true;
    if (typeof el.getAttribute === "function") {
      const attr = el.getAttribute("contenteditable");
      if (attr !== null && attr !== undefined && attr.toLowerCase() !== "false") {
        return true;
      }
    }
    return false;
  }

  function isActiveTextSecurity(val) {
    return Boolean(val) && !/^(?:none|initial|inherit|unset)$/i.test(String(val).trim());
  }

  function hasCssTextSecurity(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      const inlineStyle = typeof el.getAttribute === "function" ? el.getAttribute("style") : "";
      if (inlineStyle && /(?:-webkit-)?text-security\\s*:\\s*(?!none\\b|initial\\b|inherit\\b|unset\\b)/i.test(inlineStyle)) {
        return true;
      }
      if (el.style) {
        if (
          isActiveTextSecurity(el.style.webkitTextSecurity) ||
          (typeof el.style.getPropertyValue === "function" &&
            (isActiveTextSecurity(el.style.getPropertyValue("-webkit-text-security")) ||
              isActiveTextSecurity(el.style.getPropertyValue("text-security"))))
        ) {
          return true;
        }
      }
      if (typeof window.getComputedStyle === "function") {
        const cs = window.getComputedStyle(el);
        if (
          cs &&
          (isActiveTextSecurity(cs.webkitTextSecurity) ||
            (typeof cs.getPropertyValue === "function" &&
              (isActiveTextSecurity(cs.getPropertyValue("-webkit-text-security")) ||
                isActiveTextSecurity(cs.getPropertyValue("text-security")))))
        ) {
          return true;
        }
      }
    } catch {
      // Ignore style inspection errors on restricted nodes.
    }
    return false;
  }

  function resolveEventTarget(event) {
    if (event && typeof event.composedPath === "function") {
      const path = event.composedPath();
      if (Array.isArray(path) && path.length > 0) {
        const first = path[0];
        if (first && first.nodeType === 1) return first;
        if (first && first.parentElement) return first.parentElement;
      }
    }
    const target = event ? event.target : null;
    if (target && target.nodeType === 1) return target;
    return target && target.parentElement ? target.parentElement : null;
  }

  function isSensitiveElement(el) {
    if (!el || typeof el.getAttribute !== "function") return false;
    const tag = (el.tagName || "").toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password") return true;
    if (hasCssTextSecurity(el)) return true;
    try {
      if (typeof window.getComputedStyle === "function") {
        const cs = window.getComputedStyle(el);
        if (
          cs &&
          (isActiveTextSecurity(cs.webkitTextSecurity) ||
            (typeof cs.getPropertyValue === "function" &&
              (isActiveTextSecurity(cs.getPropertyValue("-webkit-text-security")) ||
                isActiveTextSecurity(cs.getPropertyValue("text-security")))))
        ) {
          return true;
        }
      }
    } catch {
      // Ignore style inspection errors on restricted nodes.
    }
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
    if (ac.some((token) => SENSITIVE_AC.has(token))) return true;
    const editable = tag === "input" || tag === "textarea" || isContentEditableEl(el);
    const hints = [
      el.getAttribute("name"),
      el.getAttribute("id"),
      el.getAttribute("aria-label"),
      el.getAttribute("placeholder"),
      el.getAttribute("data-testid"),
      el.getAttribute("data-test"),
      el.getAttribute("data-cy"),
      el.getAttribute("title"),
    ].filter(Boolean).join(" ");
    if (editable && SENSITIVE_NAME_RE.test(hints)) {
      return true;
    }
    if (editable) {
      const label = resolveLabel(el);
      if (label && SENSITIVE_NAME_RE.test(label)) {
        return true;
      }
    }
    return false;
  }

  function hasPasswordInputInRoot(root, depth) {
    if (!root || depth > 4 || typeof root.querySelectorAll !== "function") return false;
    if (root.querySelector && root.querySelector('input[type="password"], input[autocomplete*="password"], input[autocomplete*="one-time-code"]')) {
      return true;
    }
    const nodes = root.querySelectorAll("*");
    const limit = Math.min(nodes.length, 400);
    for (let i = 0; i < limit; i += 1) {
      const node = nodes[i];
      if (hasCssTextSecurity(node)) return true;
      if (node.shadowRoot && hasPasswordInputInRoot(node.shadowRoot, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  function resolveLabel(el) {
    if (!el || typeof el.getAttribute !== "function") return "Element";
    const aria = trimText(el.getAttribute("aria-label"), 120);
    if (aria) return aria;
    if (el.id) {
      const root = typeof el.getRootNode === "function" ? el.getRootNode() : document;
      const queryRoot = root && typeof root.querySelector === "function" ? root : document;
      const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(el.id) : el.id.replace(/"/g, '\\\\"');
      const associated = queryRoot.querySelector('label[for="' + escapedId + '"]');
      if (associated) {
        const text = trimText(associated.textContent, 120);
        if (text) return text;
      }
    }
    const wrappingLabel = el.closest ? el.closest("label") : null;
    if (wrappingLabel) {
      const text = trimText(wrappingLabel.textContent, 120);
      if (text) return text;
    }
    const placeholder = trimText(el.getAttribute("placeholder"), 120);
    if (placeholder) return placeholder;
    const title = trimText(el.getAttribute("title"), 120);
    if (title) return title;
    const tag = (el.tagName || "").toLowerCase();
    if (tag !== "input" && tag !== "textarea" && tag !== "select" && !isContentEditableEl(el)) {
      const text = trimText(el.innerText || el.textContent, 100);
      if (text) return text;
    }
    const name = trimText(el.getAttribute("name"), 80);
    if (name) return name;
    return tag || "Element";
  }

  function resolveSelectorHint(el) {
    if (!el || typeof el.getAttribute !== "function") return undefined;
    const testId = el.getAttribute("data-testid");
    if (testId) return '[data-testid="' + trimText(testId, 80) + '"]';
    const role = el.getAttribute("role");
    const name = el.getAttribute("name");
    const tag = (el.tagName || "").toLowerCase();
    if (name) return tag + '[name="' + trimText(name, 80) + '"]';
    if (role) return tag + '[role="' + trimText(role, 40) + '"]';
    if (el.id) return "#" + trimText(el.id, 80);
    return tag || undefined;
  }

  function emit(payload) {
    try {
      console.debug(PREFIX + JSON.stringify(payload));
    } catch {
      // Ignore console errors on restricted pages.
    }
  }

  function findInteractiveTarget(node) {
    let cur = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!cur || !cur.closest) return cur;
    return cur.closest('button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], input, select, textarea, summary, [contenteditable]:not([contenteditable="false"])') || cur;
  }

  function findEditableTarget(node) {
    let cur = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!cur) return null;
    const tag = (cur.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return cur;
    if (cur.closest) {
      const ceHost = cur.closest('[contenteditable]:not([contenteditable="false"])');
      if (ceHost) return ceHost;
    }
    if (isContentEditableEl(cur)) return cur;
    return null;
  }

  const inputTimers = new WeakMap();
  const activeTimerIds = new Set();

  function emitInputLike(el, kind) {
    if (!el || el.nodeType !== 1) return;
    const inputType = (el.getAttribute("type") || "").toLowerCase() || undefined;
    let rawValue;
    if (kind === "select" && el.selectedOptions && el.selectedOptions[0]) {
      rawValue = el.selectedOptions[0].textContent || el.value || "";
    } else if (inputType === "checkbox" || inputType === "radio") {
      rawValue = el.checked ? "checked" : "unchecked";
    } else if (typeof el.value === "string") {
      rawValue = el.value;
    } else if (isContentEditableEl(el)) {
      rawValue = el.textContent || el.innerText || "";
    }
    // Check full untruncated value BEFORE trimming so long JWTs / tokens are masked intact.
    const sensitive = isSensitiveElement(el) || (typeof rawValue === "string" && containsSecret(rawValue));
    let value;
    if (sensitive) {
      value = PLACEHOLDER;
    } else if (typeof rawValue === "string") {
      value = trimText(rawValue, 160);
    }
    emit({
      kind,
      url: location.href,
      windowTitle: trimText(document.title, 180),
      targetLabel: resolveLabel(el),
      targetRole: trimText(el.getAttribute("role") || (el.tagName || "").toLowerCase(), 48),
      targetSelectorHint: resolveSelectorHint(el),
      fieldName: trimText(el.getAttribute("name"), 80) || undefined,
      fieldId: trimText(el.getAttribute("id"), 80) || undefined,
      placeholder: trimText(el.getAttribute("placeholder"), 120) || undefined,
      inputType,
      autocomplete: trimText(el.getAttribute("autocomplete"), 80) || undefined,
      value,
      preMasked: sensitive,
      pageHasPasswordInput: hasPasswordInputInRoot(document, 0),
    });
  }

  const onClick = (event) => {
    const el = findInteractiveTarget(resolveEventTarget(event));
    if (!el || el.nodeType !== 1) return;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const t = (el.getAttribute("type") || "").toLowerCase();
      if (t !== "submit" && t !== "button" && t !== "checkbox" && t !== "radio") {
        return;
      }
    }
    emit({
      kind: "click",
      url: location.href,
      windowTitle: trimText(document.title, 180),
      targetLabel: resolveLabel(el),
      targetRole: trimText(el.getAttribute("role") || tag, 48),
      targetSelectorHint: resolveSelectorHint(el),
      inputType: (el.getAttribute("type") || "").toLowerCase() || undefined,
      preMasked: isSensitiveElement(el),
      pageHasPasswordInput: hasPasswordInputInRoot(document, 0),
    });
  };

  const onInput = (event) => {
    const el = findEditableTarget(resolveEventTarget(event));
    if (!el || el.nodeType !== 1) return;
    const tag = (el.tagName || "").toLowerCase();
    if (tag !== "input" && tag !== "textarea" && !isContentEditableEl(el)) return;
    const prev = inputTimers.get(el);
    if (prev) {
      clearTimeout(prev);
      activeTimerIds.delete(prev);
    }
    const timer = setTimeout(() => {
      activeTimerIds.delete(timer);
      inputTimers.delete(el);
      emitInputLike(el, "input");
    }, 450);
    activeTimerIds.add(timer);
    inputTimers.set(el, timer);
  };

  const onChange = (event) => {
    const el = findEditableTarget(resolveEventTarget(event));
    if (!el || el.nodeType !== 1) return;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "select") {
      emitInputLike(el, "select");
      return;
    }
    if (tag === "input" || tag === "textarea" || isContentEditableEl(el)) {
      const prev = inputTimers.get(el);
      if (prev) {
        clearTimeout(prev);
        activeTimerIds.delete(prev);
        inputTimers.delete(el);
      }
      emitInputLike(el, "input");
    }
  };

  const onSubmit = (event) => {
    const form = resolveEventTarget(event);
    if (!form || form.nodeType !== 1) return;
    emit({
      kind: "submit",
      url: location.href,
      windowTitle: trimText(document.title, 180),
      targetLabel: resolveLabel(form) || "Form submission",
      targetRole: "form",
      targetSelectorHint: resolveSelectorHint(form),
      pageHasPasswordInput: hasPasswordInputInRoot(document, 0),
    });
  };

  document.addEventListener("click", onClick, true);
  document.addEventListener("input", onInput, true);
  document.addEventListener("change", onChange, true);
  document.addEventListener("submit", onSubmit, true);

  const control = (action, candidateNonce) => {
    if (candidateNonce !== NONCE) return false;
    if (action === "check") return true;
    if (action === "teardown") {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("change", onChange, true);
      document.removeEventListener("submit", onSubmit, true);
      for (const timer of activeTimerIds) clearTimeout(timer);
      activeTimerIds.clear();
      delete globalThis[REGISTRY_KEY];
      return true;
    }
    return false;
  };
  Object.defineProperty(globalThis, REGISTRY_KEY, {
    value: control,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return true;
})();`;
}

export function buildBrowserPasswordFieldCheckScript(): string {
  return `(() => {
  function isActiveTextSecurity(val) {
    return Boolean(val) && !/^(?:none|initial|inherit|unset)$/i.test(String(val).trim());
  }
  function hasCssTextSecurity(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      const inlineStyle = typeof el.getAttribute === "function" ? el.getAttribute("style") : "";
      if (inlineStyle && /(?:-webkit-)?text-security\\s*:\\s*(?!none\\b|initial\\b|inherit\\b|unset\\b)/i.test(inlineStyle)) {
        return true;
      }
      if (typeof window.getComputedStyle === "function") {
        const cs = window.getComputedStyle(el);
        if (
          cs &&
          (isActiveTextSecurity(cs.webkitTextSecurity) ||
            (typeof cs.getPropertyValue === "function" &&
              (isActiveTextSecurity(cs.getPropertyValue("-webkit-text-security")) ||
                isActiveTextSecurity(cs.getPropertyValue("text-security")))))
        ) {
          return true;
        }
      }
    } catch {
      // Ignore style inspection errors.
    }
    return false;
  }
  function scan(root, depth) {
    if (!root || depth > 4 || typeof root.querySelectorAll !== "function") return false;
    if (root.querySelector && root.querySelector('input[type="password"], input[autocomplete*="password"], input[autocomplete*="one-time-code"]')) {
      return true;
    }
    const nodes = root.querySelectorAll("*");
    const limit = Math.min(nodes.length, 400);
    for (let i = 0; i < limit; i += 1) {
      const node = nodes[i];
      if (hasCssTextSecurity(node)) return true;
      if (node.shadowRoot && scan(node.shadowRoot, depth + 1)) return true;
    }
    return false;
  }
  return { __lingerTeachPasswordCheck: true, hasPassword: scan(document, 0) };
})();`;
}

export function buildBrowserDomTeardownScript(nonce: string): string {
  const safeNonce = JSON.stringify(nonce);
  return `(() => {
  const REGISTRY_KEY = Symbol.for(${JSON.stringify(BROWSER_DOM_OBSERVER_SYMBOL_KEY)});
  const control = globalThis[REGISTRY_KEY];
  if (typeof control === "function") return Boolean(control("teardown", ${safeNonce}));
  return false;
})();`;
}
