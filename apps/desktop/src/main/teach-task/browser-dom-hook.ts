// Isolated browser DOM semantic event observer generator & parser.
// Zero runtime "electron" imports.
import { z } from "zod";

import {
  TEACH_TASK_MASK_PLACEHOLDER,
  type TeachTaskStepKind,
} from "../../shared/teach-task.js";

export const BROWSER_DOM_HOOK_PREFIX = "__LINGER_TEACH_DOM__:";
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

/**
 * Generates an isolated DOM semantic observer script injected ONLY while a
 * Teach-a-Task recording session is attached to a preview WebContentsView.
 * Passwords, OTPs, and secret-shaped fields are replaced with
 * `{{vault_or_user_input}}` inside the page before any event is emitted.
 */
export function buildBrowserDomObserverScript(nonce: string): string {
  const safeNonce = JSON.stringify(nonce);
  const safePrefix = JSON.stringify(`${BROWSER_DOM_HOOK_PREFIX}${nonce}:`);
  const safePlaceholder = JSON.stringify(TEACH_TASK_MASK_PLACEHOLDER);

  return `(() => {
  const NONCE = ${safeNonce};
  const PREFIX = ${safePrefix};
  const PLACEHOLDER = ${safePlaceholder};
  const KEY = "__lingerTeachDomObserver_" + NONCE;
  if (window[KEY]) return true;

  const SENSITIVE_NAME_RE = /(password|passwd|passphrase|pwd|secret|token|apikey|api_key|otp|totp|2fa|mfa|captcha|pin|cvv|cvc|verify|verification|\\u5bc6\\u7801|\\u9a8c\\u8bc1\\u7801|\\u52a8\\u6001\\u7801|\\u53e3\\u4ee4|\\u6388\\u6743\\u7801)/i;
  const SENSITIVE_AC = new Set(["current-password", "new-password", "one-time-code", "cc-number", "cc-csc"]);

  function trimText(s, max) {
    if (!s) return "";
    const norm = String(s).replace(/\\s+/g, " ").trim();
    return norm.length > max ? norm.slice(0, max - 1) + "\\u2026" : norm;
  }

  function isSensitiveElement(el) {
    if (!el || typeof el.getAttribute !== "function") return false;
    const tag = (el.tagName || "").toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
    if (ac.some((token) => SENSITIVE_AC.has(token))) return true;
    const hints = [
      el.getAttribute("name"),
      el.getAttribute("id"),
      el.getAttribute("aria-label"),
      el.getAttribute("placeholder"),
    ].filter(Boolean).join(" ");
    if ((tag === "input" || tag === "textarea") && SENSITIVE_NAME_RE.test(hints)) {
      return true;
    }
    return false;
  }

  function resolveLabel(el) {
    if (!el || typeof el.getAttribute !== "function") return "Element";
    const aria = trimText(el.getAttribute("aria-label"), 120);
    if (aria) return aria;
    if (el.id) {
      const associated = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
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
    if (tag !== "input" && tag !== "textarea" && tag !== "select") {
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
    return cur.closest('button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], input, select, textarea, summary') || cur;
  }

  const inputTimers = new WeakMap();

  function emitInputLike(el, kind) {
    if (!el || el.nodeType !== 1) return;
    const sensitive = isSensitiveElement(el);
    const inputType = (el.getAttribute("type") || "").toLowerCase() || undefined;
    let value;
    if (sensitive) {
      value = PLACEHOLDER;
    } else if (kind === "select" && el.selectedOptions && el.selectedOptions[0]) {
      value = trimText(el.selectedOptions[0].textContent || el.value, 160);
    } else if (inputType === "checkbox" || inputType === "radio") {
      value = el.checked ? "checked" : "unchecked";
    } else if (typeof el.value === "string") {
      value = trimText(el.value, 160);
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
    });
  }

  const onClick = (event) => {
    const el = findInteractiveTarget(event.target);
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
    });
  };

  const onInput = (event) => {
    const el = event.target;
    if (!el || el.nodeType !== 1) return;
    const tag = (el.tagName || "").toLowerCase();
    if (tag !== "input" && tag !== "textarea") return;
    const prev = inputTimers.get(el);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      inputTimers.delete(el);
      emitInputLike(el, "input");
    }, 450);
    inputTimers.set(el, timer);
  };

  const onChange = (event) => {
    const el = event.target;
    if (!el || el.nodeType !== 1) return;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "select") {
      emitInputLike(el, "select");
      return;
    }
    if (tag === "input" || tag === "textarea") {
      const prev = inputTimers.get(el);
      if (prev) {
        clearTimeout(prev);
        inputTimers.delete(el);
      }
      emitInputLike(el, "input");
    }
  };

  const onSubmit = (event) => {
    const form = event.target;
    if (!form || form.nodeType !== 1) return;
    emit({
      kind: "submit",
      url: location.href,
      windowTitle: trimText(document.title, 180),
      targetLabel: resolveLabel(form) || "Form submission",
      targetRole: "form",
      targetSelectorHint: resolveSelectorHint(form),
    });
  };

  document.addEventListener("click", onClick, true);
  document.addEventListener("input", onInput, true);
  document.addEventListener("change", onChange, true);
  document.addEventListener("submit", onSubmit, true);

  window[KEY] = () => {
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("change", onChange, true);
    document.removeEventListener("submit", onSubmit, true);
    delete window[KEY];
  };
  return true;
})();`;
}

export function buildBrowserDomTeardownScript(nonce: string): string {
  const safeNonce = JSON.stringify(nonce);
  return `(() => {
  const key = "__lingerTeachDomObserver_" + ${safeNonce};
  const cleanup = window[key];
  if (typeof cleanup === "function") cleanup();
})();`;
}
