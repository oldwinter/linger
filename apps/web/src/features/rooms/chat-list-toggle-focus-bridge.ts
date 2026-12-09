import { type RefObject, useEffect, useEffectEvent } from "react";

import { isMacLikePlatform } from "@/features/search/search-shortcut";

const TABBABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "summary",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/** Label for the Chat list toggle shortcut; Mac keyboards read ⌘\, others Ctrl \. */
export function chatListToggleShortcutLabel(): string {
  return isMacLikePlatform() ? "⌘\\" : "Ctrl \\";
}

/**
 * Cmd/Ctrl+\ toggles the Room Chat list sidebar when available.
 * An IME composition in flight keeps the keystroke.
 */
export function isChatListToggleShortcut(event: KeyboardEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
    return false;
  }
  if (event.isComposing || event.keyCode === 229) return false;
  return event.key === "\\" || event.code === "Backslash";
}

function isRadioTabbable(input: HTMLInputElement, scope: ParentNode): boolean {
  if (input.type !== "radio" || !input.name) return true;
  if (input.checked) return true;
  const escapedName =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(input.name)
      : input.name.replace(/["\\]/g, "\\$&");
  const radios = Array.from(
    scope.querySelectorAll<HTMLInputElement>(
      `input[type="radio"][name="${escapedName}"]:not([disabled])`,
    ),
  );
  if (radios.some((radio) => radio.checked)) return false;
  return radios[0] === input;
}

function isElementVisibleInShell(
  element: HTMLElement,
  shell: HTMLElement,
): boolean {
  if (element.hasAttribute("disabled") || element.hasAttribute("hidden")) {
    return false;
  }
  let current: HTMLElement | null = element;
  while (current) {
    if (
      current.hasAttribute("inert") ||
      current.inert ||
      current.hasAttribute("hidden")
    ) {
      return false;
    }
    const style = getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    if (current === shell) break;
    current = current.parentElement;
  }
  return true;
}

/**
 * Partitions visible tabbable elements inside `.app-shell` around the visual
 * focus anchor (immediately after `.app-primary-navigation`), excluding the
 * portaled toggle itself.
 */
export function partitionShellTabbablesAroundAnchor(
  shell: HTMLElement,
  anchor: HTMLElement,
  toggle: HTMLElement,
): { afterAnchor: HTMLElement[]; beforeAnchor: HTMLElement[] } {
  const beforeAnchor: HTMLElement[] = [];
  const afterAnchor: HTMLElement[] = [];
  const candidates = Array.from(
    shell.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR),
  );
  for (const candidate of candidates) {
    if (candidate === toggle || candidate === anchor) continue;
    if (candidate.tabIndex < 0) continue;
    if (
      candidate.closest(
        "[aria-hidden='true'], .secondary-navigation-viewport[data-open='false']",
      )
    ) {
      continue;
    }
    if (
      candidate instanceof HTMLInputElement &&
      !isRadioTabbable(candidate, shell)
    ) {
      continue;
    }
    if (!isElementVisibleInShell(candidate, shell)) continue;

    const relation = anchor.compareDocumentPosition(candidate);
    if (relation & Node.DOCUMENT_POSITION_PRECEDING) {
      beforeAnchor.push(candidate);
    } else if (relation & Node.DOCUMENT_POSITION_FOLLOWING) {
      afterAnchor.push(candidate);
    }
  }
  return { afterAnchor, beforeAnchor };
}

/**
 * Restores WCAG 2.1 SC 2.4.3 visual keyboard Tab order for the portaled
 * `[data-testid="chat-list-toggle"]` button while keeping its DOM node inside
 * `.app-shell > .app-shell-top-controls` (after all drag bars so Chromium's
 * DOM-order `-webkit-app-region: drag` pass never covers it).
 */
export function useChatListToggleFocusBridge({
  anchorRef,
  enabled,
  toggleRef,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  toggleRef: RefObject<HTMLButtonElement | null>;
}): void {
  useEffect(() => {
    if (!enabled) return;

    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.key !== "Tab" ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing
      ) {
        return;
      }

      const anchor = anchorRef.current;
      const toggle = toggleRef.current;
      if (!anchor || !toggle) return;

      const shell =
        anchor.closest<HTMLElement>(".app-shell") ??
        toggle.closest<HTMLElement>(".app-shell");
      if (!shell || shell.inert || shell.hasAttribute("inert")) return;
      if (!isElementVisibleInShell(toggle, shell)) return;

      const active =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (!active || !shell.contains(active)) return;
      if (
        active !== toggle &&
        active.closest('[role="dialog"], [role="menu"], dialog[open]')
      ) {
        return;
      }

      const { afterAnchor, beforeAnchor } = partitionShellTabbablesAroundAnchor(
        shell,
        anchor,
        toggle,
      );
      const lastBefore = beforeAnchor.at(-1);
      const firstAfter = afterAnchor[0];

      if (!event.shiftKey) {
        if (lastBefore && active === lastBefore) {
          event.preventDefault();
          toggle.focus();
          return;
        }
        if (active === toggle && firstAfter) {
          event.preventDefault();
          firstAfter.focus();
        }
        return;
      }

      if (firstAfter && active === firstAfter) {
        event.preventDefault();
        toggle.focus();
        return;
      }
      if (active === toggle && lastBefore) {
        event.preventDefault();
        lastBefore.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [anchorRef, enabled, toggleRef]);
}

/**
 * Global Cmd/Ctrl+\ shortcut for toggling the Chat list while on a Room route
 * where the toggle is active.
 */
export function useChatListToggleShortcut(
  onToggle: () => void,
  options?: {
    enabled?: boolean;
    toggleRef?: RefObject<HTMLButtonElement | null>;
  },
): void {
  const enabled = options?.enabled ?? true;
  const toggleRef = options?.toggleRef;
  const toggle = useEffectEvent(onToggle);
  useEffect(() => {
    if (!enabled) return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (!isChatListToggleShortcut(event)) return;
      if (
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      const toggleElement = toggleRef?.current;
      const shell = toggleElement?.closest<HTMLElement>(".app-shell");
      if (shell && (shell.inert || shell.hasAttribute("inert"))) return;
      if (
        typeof window !== "undefined" &&
        window.location.pathname.endsWith("/settings/shortcuts")
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      toggle();
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, toggleRef]);
}
