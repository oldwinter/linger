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
  if (
    element.hasAttribute("disabled") ||
    ("disabled" in element &&
      Boolean((element as HTMLButtonElement).disabled)) ||
    element.hasAttribute("hidden")
  ) {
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
 * portaled topbar control(s) themselves.
 */
export function partitionShellTabbablesAroundAnchor(
  shell: HTMLElement,
  anchor: HTMLElement,
  excluded: HTMLElement | readonly HTMLElement[],
): { afterAnchor: HTMLElement[]; beforeAnchor: HTMLElement[] } {
  const excludedSet = new Set(Array.isArray(excluded) ? excluded : [excluded]);
  const beforeAnchor: HTMLElement[] = [];
  const afterAnchor: HTMLElement[] = [];
  const candidates = Array.from(
    shell.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR),
  );
  for (const candidate of candidates) {
    if (excludedSet.has(candidate) || candidate === anchor) continue;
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
 * Restores WCAG 2.1 SC 2.4.3 visual keyboard Tab order for portaled topbar
 * controls (sidebar toggle + Back/Forward navigation buttons) right after
 * `.app-primary-navigation` while keeping their DOM nodes in `.app-shell`'s
 * trailing overlay or browser topbar container.
 */
export function useChatListToggleFocusBridge({
  anchorRef,
  controlRefs,
  enabled,
  toggleRef,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  /**
   * Ordered refs for the portaled topbar control group bridged at `anchorRef`.
   * Defaults to `[toggleRef]` when omitted so single-toggle callers stay intact.
   */
  controlRefs?: readonly RefObject<HTMLElement | null>[];
  enabled: boolean;
  toggleRef?: RefObject<HTMLButtonElement | null>;
}): void {
  const readBridgeTargets = useEffectEvent(() => {
    const refs = controlRefs ?? (toggleRef ? [toggleRef] : []);
    const unique: HTMLElement[] = [];
    for (const ref of refs) {
      const node = ref.current;
      if (node && !unique.includes(node)) {
        unique.push(node);
      }
    }
    return { anchor: anchorRef.current, rawControls: unique };
  });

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

      const { anchor, rawControls } = readBridgeTargets();
      if (!anchor || rawControls.length === 0) return;

      const shell =
        anchor.closest<HTMLElement>(".app-shell") ??
        rawControls[0]!.closest<HTMLElement>(".app-shell");
      if (!shell || shell.inert || shell.hasAttribute("inert")) return;

      const controls = rawControls.filter((control) =>
        isElementVisibleInShell(control, shell),
      );
      if (controls.length === 0) return;

      const active =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (!active || !shell.contains(active)) return;
      const activeIndex = controls.indexOf(active);
      if (
        activeIndex === -1 &&
        active.closest('[role="dialog"], [role="menu"], dialog[open]')
      ) {
        return;
      }

      const { afterAnchor, beforeAnchor } = partitionShellTabbablesAroundAnchor(
        shell,
        anchor,
        rawControls,
      );
      const lastBefore = beforeAnchor.at(-1);
      const firstAfter = afterAnchor[0];

      if (!event.shiftKey) {
        if (lastBefore && active === lastBefore) {
          event.preventDefault();
          controls[0]!.focus();
          return;
        }
        if (activeIndex >= 0) {
          if (activeIndex < controls.length - 1) {
            event.preventDefault();
            controls[activeIndex + 1]!.focus();
            return;
          }
          if (firstAfter) {
            event.preventDefault();
            firstAfter.focus();
          }
        }
        return;
      }

      if (firstAfter && active === firstAfter) {
        event.preventDefault();
        controls.at(-1)!.focus();
        return;
      }
      if (activeIndex >= 0) {
        if (activeIndex > 0) {
          event.preventDefault();
          controls[activeIndex - 1]!.focus();
          return;
        }
        if (lastBefore) {
          event.preventDefault();
          lastBefore.focus();
        }
      }
    }

    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [enabled]);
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
