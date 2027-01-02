import {
  ArrowRight01Icon,
  Cancel01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { Link, useInRouterContext, useParams } from "react-router";

import {
  desktopPlatform,
  desktopShortcuts,
  invokeBridge,
  isDesktopShell,
  subscribeBridge,
  type DesktopGlobalShortcutBindingState,
  type DesktopQuickNoteShortcutPatch,
  type DesktopQuickNoteShortcutState,
  type DesktopShortcutsApi,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { towerShortcut } from "@/features/agent-tower-lingerx/shortcut.messages";
import { useSendShortcutMode } from "@/features/rooms/chat/composer-writing-ux-lingerx/send-shortcut-preference";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { Message } from "@/i18n/messages";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";

import {
  filterKeyboardShortcutGroups,
  keyboardShortcutGroups,
  modEnterShortcutGroups,
  type KeyboardShortcutGroup,
} from "./keyboard-shortcuts";
import { SettingsPageHeading } from "./settings-page-heading";
import { playedShortcuts, type PlayedShortcut } from "./shortcut-rehearsal";
import { shortcutsSettingsMessages as m } from "./shortcuts-settings.messages";

const QUICK_PANEL_ACTION = "Open Quick Ask Another Me panel from any app";
const QUICK_NOTE_ACTION = "Open Quick Note from any app";
const ENGINEERING_ONLY_SHORTCUT_ACTIONS = new Set(["Toggle Agent Tower"]);

export function detectShortcutPlatform(): "mac" | "other" {
  const desktop = desktopPlatform();
  if (desktop === "darwin") return "mac";
  if (desktop === "win32" || desktop === "linux") return "other";
  if (typeof navigator !== "undefined") {
    const platformHint = `${navigator.platform || ""} ${navigator.userAgent || ""}`;
    if (/(?:mac|iphone|ipad|ipod|darwin)/iu.test(platformHint)) {
      return "mac";
    }
  }
  return "other";
}

const QUICK_ASK_EFFORT_OPTIONS: readonly {
  readonly value: string;
  readonly label: Message<string>;
}[] = [
  { value: "default", label: m.effortDefault },
  { value: "none", label: m.effortNone },
  { value: "minimal", label: m.effortMinimal },
  { value: "low", label: m.effortLow },
  { value: "medium", label: m.effortMedium },
  { value: "high", label: m.effortHigh },
  { value: "xhigh", label: m.effortXhigh },
  { value: "max", label: m.effortMax },
];

type ShortcutRecordTarget = "quickPanel" | "quickNote";

const shortcutTextMessages: Readonly<Record<string, Message<string>>> = {
  Global: m.groupGlobalTitle,
  "Works anywhere in LingerX.": m.groupGlobalDescription,
  "In a Room": m.groupRoomTitle,
  "Works anywhere in a Room.": m.groupRoomDescription,
  "Search dialog": m.groupSearchTitle,
  "Works while the search dialog has focus.": m.groupSearchDescription,
  "Chat composer": m.groupComposerTitle,
  "Works while the message field has focus.": m.groupComposerDescription,
  "Room Document editor": m.groupDocumentTitle,
  "Works while the Room Document editor has focus.": m.groupDocumentDescription,
  "Work Items board": m.groupBoardTitle,
  "Works on the Work Items board when no input or dialog has focus.":
    m.groupBoardDescription,
  "Wiki directory": m.groupWikiTitle,
  "Works in the Wiki directory.": m.groupWikiDescription,
  "Meeting audio player": m.groupMeetingAudioTitle,
  "Works on a Meeting detail page when a recording is ready.":
    m.groupMeetingAudioDescription,
  "Open search": m.actionOpenSearch,
  "Jump to a room, meeting, or library place": m.actionJump,
  "Search in current room": m.actionSearchInRoom,
  "Toggle Action Center": m.actionToggleActionCenter,
  "Toggle Agent Tower": towerShortcut.toggle,
  "Open Settings": m.actionOpenSettings,
  "Toggle sidebar": m.actionToggleSidebar,
  "Go back or forward": m.actionNavigateHistory,
  "Switch to the previous or next Room": m.actionSwitchRoom,
  "Open a new Side Chat in the current direct chat": m.actionOpenSideChat,
  [QUICK_PANEL_ACTION]: m.actionOpenQuickPanel,
  [QUICK_NOTE_ACTION]: m.actionOpenQuickNote,
  "Close the active sidebar tab, or collapse the sidebar": m.actionCloseSidebar,
  "Reopen the last closed sidebar tab": m.actionReopenSidebar,
  "Switch to the previous or next sidebar tab": m.actionSwitchSidebar,
  "Move through search results": m.actionMoveSearchResults,
  "Open the highlighted search result": m.actionOpenSearchResult,
  "Narrow search to the highlighted result type": m.actionNarrowSearch,
  "Return to all search scopes when the query is empty":
    m.actionReturnAllScopes,
  "Remove the highlighted recent search when the query is empty":
    m.actionRemoveRecentSearch,
  "Close the search dialog": m.actionCloseSearchDialog,
  "Send the message": m.actionSendMessage,
  "Queue the message while an Agent is running": m.actionQueueRunningAgent,
  "Expand writing": m.actionExpandWriting,
  "Start a new line": m.actionNewLine,
  "Move through mention and skill suggestions": m.actionMoveSuggestions,
  "Insert the highlighted suggestion": m.actionInsertSuggestion,
  "Dismiss the suggestions": m.actionDismissSuggestions,
  "Select everything in the Document": m.actionSelectAllDocument,
  "Continue a list in a table cell": m.actionContinueTableList,
  "Create a new Work Item": m.actionCreateWorkItem,
  "Select the next Work Item card": m.actionSelectNextCard,
  "Select the previous Work Item card": m.actionSelectPrevCard,
  "Peek the selected Work Item card": m.actionPeekCard,
  "Clear the Work Item card selection": m.actionClearCardSelection,
  "Focus the Wiki page filter": m.actionFocusWikiFilter,
  "Clear and leave the active Wiki page filter": m.actionClearWikiFilter,
  "Play or pause the Meeting recording": m.actionPlayPauseMeeting,
  "Seek backward or forward 5 seconds": m.actionSeekMeeting,
  "Desktop app only — browsers reserve this shortcut to reopen closed tabs.":
    m.noteDesktopOnlyReopenTab,
  "Desktop app only — configurable in Desktop global shortcuts.":
    m.noteDesktopOnlyQuickNote,
};

const BARE_MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Meta",
  "OS",
  "Shift",
]);

const NAMED_CODE_KEYS: Readonly<Record<string, string>> = {
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Backquote: "`",
  Backslash: "\\",
  Backspace: "Backspace",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Delete: "Delete",
  End: "End",
  Enter: "Return",
  Equal: "=",
  Home: "Home",
  Insert: "Insert",
  Minus: "-",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
  Space: "Space",
};

const NAMED_KEY_FALLBACKS: Readonly<Record<string, string>> = {
  " ": "Space",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Backspace: "Backspace",
  Delete: "Delete",
  End: "End",
  Enter: "Return",
  Home: "Home",
  Insert: "Insert",
  PageDown: "PageDown",
  PageUp: "PageUp",
};

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeDesktopShortcutState(
  raw: unknown,
): DesktopQuickNoteShortcutState | null {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as DesktopQuickNoteShortcutState)
    : null;
}

/** Formats an Electron accelerator string into macOS and non-macOS key caps. */
export function formatAcceleratorKeys(accelerator: unknown): {
  mac: string;
  other: string;
} {
  const normalized = normalizeNonEmptyString(accelerator);
  if (!normalized) {
    return { mac: "", other: "" };
  }
  const parts = normalized
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const macParts: string[] = [];
  const otherParts: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "commandorcontrol" || lower === "cmdorctrl") {
      macParts.push("⌘");
      otherParts.push("Ctrl");
    } else if (lower === "command" || lower === "cmd" || lower === "super") {
      macParts.push("⌘");
      otherParts.push("Super");
    } else if (lower === "control" || lower === "ctrl") {
      macParts.push("⌃");
      otherParts.push("Ctrl");
    } else if (lower === "alt" || lower === "option") {
      macParts.push("⌥");
      otherParts.push("Alt");
    } else if (lower === "shift") {
      macParts.push("⇧");
      otherParts.push("Shift");
    } else {
      const displayKey = formatAcceleratorKeyToken(part);
      macParts.push(displayKey);
      otherParts.push(displayKey);
    }
  }
  return {
    mac: macParts.join(""),
    other: otherParts.join(" "),
  };
}

function formatAcceleratorKeyToken(token: string): string {
  const lower = token.toLowerCase();
  if (lower === "up") return "↑";
  if (lower === "down") return "↓";
  if (lower === "left") return "←";
  if (lower === "right") return "→";
  if (lower === "return") return "Enter";
  if (token.length === 1) return token.toUpperCase();
  return token;
}

/**
 * Converts a keyboard event into a valid Electron global accelerator string.
 * Returns null if the press has no primary modifier (Cmd/Ctrl/Alt) or no
 * supported key token.
 */
export function keyboardEventToAccelerator(
  event: Pick<
    KeyboardEvent,
    "altKey" | "code" | "ctrlKey" | "key" | "metaKey" | "shiftKey"
  >,
): string | null {
  if (BARE_MODIFIER_KEYS.has(event.key)) return null;
  if (event.key === "Escape" || event.key === "Tab") return null;
  const keyToken = acceleratorKeyFromEvent(event);
  if (!keyToken) return null;
  const modifiers: string[] = [];
  if (event.metaKey) {
    modifiers.push("CommandOrControl");
    if (event.ctrlKey) modifiers.push("Control");
  } else if (event.ctrlKey) {
    modifiers.push(
      desktopPlatform() === "darwin" ? "Control" : "CommandOrControl",
    );
  }
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");
  const hasPrimaryModifier = modifiers.some(
    (mod) => mod === "CommandOrControl" || mod === "Control" || mod === "Alt",
  );
  if (!hasPrimaryModifier) return null;
  return [...modifiers, keyToken].join("+");
}

function acceleratorKeyFromEvent(
  event: Pick<KeyboardEvent, "code" | "key">,
): string | null {
  if (event.code) {
    if (/^Key[A-Z]$/u.test(event.code)) return event.code.slice(3);
    if (/^Digit[0-9]$/u.test(event.code)) return event.code.slice(5);
    if (/^F(?:[1-9]|1[0-9]|2[0-4])$/u.test(event.code)) return event.code;
    const mappedCode = NAMED_CODE_KEYS[event.code];
    if (mappedCode) return mappedCode;
  }
  const mappedKey = NAMED_KEY_FALLBACKS[event.key];
  if (mappedKey) return mappedKey;
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/iu.test(event.key)) {
    return event.key.toUpperCase();
  }
  if (event.key.length === 1 && /^[a-z0-9.,/\-=[\]`\\;']$/iu.test(event.key)) {
    return event.key.toUpperCase();
  }
  return null;
}

export function ShortcutsSettingsPage() {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(interfaceMode);
  const isEveryday = layoutPolicy.layoutKind === "everyday";
  const inRouter = useInRouterContext();
  const { tenantId } = useParams();
  const currentPlatform = detectShortcutPlatform();
  const catalog =
    useSendShortcutMode() === "mod-enter"
      ? modEnterShortcutGroups
      : keyboardShortcutGroups;
  const desktopBridge = desktopShortcuts();
  const [desktopShortcutState, setDesktopShortcutState] =
    useState<DesktopQuickNoteShortcutState | null>(null);
  const [recordingTarget, setRecordingTarget] =
    useState<ShortcutRecordTarget | null>(null);
  const shortcutRevisionRef = useRef(0);

  const handleDesktopShortcutStateChange = useCallback(
    (next: DesktopQuickNoteShortcutState) => {
      shortcutRevisionRef.current += 1;
      setDesktopShortcutState(next);
    },
    [],
  );

  useEffect(() => {
    if (!desktopBridge) return;
    let active = true;
    const reqRev = shortcutRevisionRef.current;
    const unsubscribe = subscribeBridge(() =>
      desktopBridge.onChange?.((state) => {
        if (!active) return;
        const normalized = normalizeDesktopShortcutState(state);
        if (normalized) {
          shortcutRevisionRef.current += 1;
          setDesktopShortcutState(normalized);
        }
      }),
    );
    void invokeBridge(() => desktopBridge.get())
      .then((state) => {
        if (!active || shortcutRevisionRef.current !== reqRev) return;
        const normalized = normalizeDesktopShortcutState(state);
        if (normalized) {
          shortcutRevisionRef.current += 1;
          setDesktopShortcutState(normalized);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [desktopBridge]);

  const translateShortcutText = (text: string) => {
    const message = shortcutTextMessages[text];
    return message ? t(message) : text;
  };
  const liveQuickPanelAccelerator =
    desktopShortcutState?.quickPanel &&
    typeof desktopShortcutState.quickPanel === "object"
      ? normalizeNonEmptyString(desktopShortcutState.quickPanel.accelerator)
      : null;
  const liveQuickNoteAccelerator = normalizeNonEmptyString(
    desktopShortcutState?.accelerator,
  );
  const liveQuickPanelKeys = liveQuickPanelAccelerator
    ? formatAcceleratorKeys(liveQuickPanelAccelerator)
    : undefined;
  const liveQuickNoteKeys = liveQuickNoteAccelerator
    ? formatAcceleratorKeys(liveQuickNoteAccelerator)
    : undefined;
  const localizedGroups: readonly KeyboardShortcutGroup[] = catalog
    .map((group) => ({
      description: translateShortcutText(group.description),
      shortcuts: group.shortcuts
        .filter(
          (shortcut) =>
            layoutPolicy.showEngineeringNavItems ||
            !ENGINEERING_ONLY_SHORTCUT_ACTIONS.has(shortcut.action),
        )
        .map((shortcut) => ({
          ...shortcut,
          action: translateShortcutText(shortcut.action),
          keys:
            shortcut.action === QUICK_PANEL_ACTION && liveQuickPanelKeys
              ? liveQuickPanelKeys
              : shortcut.action === QUICK_NOTE_ACTION && liveQuickNoteKeys
                ? liveQuickNoteKeys
                : shortcut.keys,
          note: shortcut.note
            ? translateShortcutText(shortcut.note)
            : undefined,
        })),
      title: translateShortcutText(group.title),
    }))
    .filter((group) => group.shortcuts.length > 0);
  const [query, setQuery] = useState("");
  const [played, setPlayed] = useState<PlayedShortcut[]>([]);
  const groups = filterKeyboardShortcutGroups(query, localizedGroups);
  const pointChatHref = tenantId
    ? `/t/${encodeURIComponent(tenantId)}/settings/point-chat`
    : "../point-chat";

  useEffect(() => {
    if (recordingTarget !== null) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      if (
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          "input, textarea, select, [contenteditable]:not([contenteditable='false'])",
        )
      ) {
        return;
      }
      const matches = playedShortcuts(event, catalog);
      if (matches.length === 0) return;
      if (event.key !== "Tab") {
        event.preventDefault();
        event.stopPropagation();
      }
      setPlayed(matches);
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [catalog, recordingTarget]);

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-8 pb-4">
      <SettingsPageHeading description={t(m.description)} title={t(m.title)} />

      <label className="flex w-full cursor-text items-center gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:ring-2 focus-within:ring-ring">
        <Icon
          icon={Search01Icon}
          className="shrink-0 text-muted-foreground"
          size={16}
        />
        <input
          aria-label={t(m.filterShortcuts)}
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-app-placeholder"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key !== "Escape" || !query) return;
            event.preventDefault();
            setQuery("");
          }}
          placeholder={t(m.filterPlaceholder)}
          role="searchbox"
          type="text"
          value={query}
        />
        {query ? (
          <button
            aria-label={t(m.clearFilter)}
            className="flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setQuery("")}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        ) : null}
      </label>

      {desktopBridge && desktopShortcutState ? (
        <DesktopGlobalShortcutsSection
          bridge={desktopBridge}
          onRecordingTargetChange={setRecordingTarget}
          onStateChange={handleDesktopShortcutStateChange}
          recordingTarget={recordingTarget}
          revisionRef={shortcutRevisionRef}
          state={desktopShortcutState}
        />
      ) : null}

      {isDesktopShell() && inRouter && !isEveryday ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/70 bg-card px-5 py-3.5 shadow-outline"
          data-testid="shortcuts-point-chat-link-row"
        >
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">
              {t(dm.shortcutsPointChatLinkTitle)}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(dm.shortcutsPointChatLinkDescription)}
            </p>
          </div>
          <Link
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={pointChatHref}
          >
            <span>{t(dm.shortcutsPointChatOpen)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Link>
        </div>
      ) : null}

      <ShortcutStage played={played} />

      {groups.length === 0 ? (
        <p
          className="rounded-2xl border border-border/70 bg-card p-5 text-sm text-muted-foreground shadow-outline sm:p-6"
          role="status"
        >
          {t(m.noMatching)}
        </p>
      ) : (
        groups.map((group: KeyboardShortcutGroup, index) => {
          const headingId = `shortcuts-group-${index}`;
          return (
            <section
              aria-labelledby={headingId}
              className="rounded-2xl border border-border/70 bg-card p-4 shadow-outline sm:p-6"
              key={group.title}
            >
              <h2
                className="text-sm font-medium text-foreground"
                id={headingId}
              >
                {group.title}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {group.description}
              </p>
              <dl className="mt-4 divide-y divide-border">
                {group.shortcuts.map((shortcut) => (
                  <div
                    className="flex flex-col gap-1.5 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:py-2.5"
                    key={shortcut.action}
                  >
                    <dt className="min-w-0 text-sm text-foreground">
                      <span>{shortcut.action}</span>
                      {shortcut.note ? (
                        <span className="mt-0.5 block text-xs text-muted-foreground">
                          {shortcut.note}
                        </span>
                      ) : null}
                    </dt>
                    <dd className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                      {shortcut.keys.alternatives &&
                      shortcut.keys.alternatives.length > 0 ? (
                        shortcut.keys.alternatives.map((keyLabel, idx) => (
                          <span
                            className="inline-flex items-center gap-1.5"
                            key={keyLabel}
                          >
                            {idx > 0 ? (
                              <span className="text-xs text-muted-foreground">
                                {t(m.or)}
                              </span>
                            ) : null}
                            <KeyCap>{keyLabel}</KeyCap>
                          </span>
                        ))
                      ) : (
                        <KeyCap>
                          {currentPlatform === "mac"
                            ? shortcut.keys.mac
                            : (shortcut.keys.other ?? shortcut.keys.mac)}
                        </KeyCap>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          );
        })
      )}
    </div>
  );
}

function DesktopGlobalShortcutsSection({
  bridge,
  onRecordingTargetChange,
  onStateChange,
  recordingTarget,
  revisionRef,
  state,
}: {
  bridge: DesktopShortcutsApi;
  onRecordingTargetChange: (target: ShortcutRecordTarget | null) => void;
  onStateChange: (state: DesktopQuickNoteShortcutState) => void;
  recordingTarget: ShortcutRecordTarget | null;
  revisionRef: MutableRefObject<number>;
  state: DesktopQuickNoteShortcutState;
}) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const platform = desktopPlatform();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      savingRef.current = false;
    };
  }, []);

  const applyPatch = useCallback(
    async (patch: DesktopQuickNoteShortcutPatch) => {
      if (savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      setError(null);
      const before = revisionRef.current;
      try {
        const next = await invokeBridge(() => bridge.set(patch));
        const normalized = normalizeDesktopShortcutState(next);
        if (
          mountedRef.current &&
          normalized &&
          revisionRef.current === before
        ) {
          onStateChange(normalized);
        }
      } catch {
        if (mountedRef.current) {
          setError(t(m.desktopShortcutSaveFailed));
        }
      } finally {
        savingRef.current = false;
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    },
    [bridge, onStateChange, revisionRef, t],
  );

  useEffect(() => {
    if (!recordingTarget) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setError(null);
        onRecordingTargetChange(null);
        return;
      }
      if (BARE_MODIFIER_KEYS.has(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const accelerator = keyboardEventToAccelerator(event);
      if (!accelerator) {
        setError(t(m.desktopShortcutRequiresModifier));
        return;
      }
      const target = recordingTarget;
      onRecordingTargetChange(null);
      const patch: DesktopQuickNoteShortcutPatch =
        target === "quickPanel"
          ? { quickPanel: { accelerator, enabled: true } }
          : { accelerator, enabled: true };
      void applyPatch(patch);
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [applyPatch, onRecordingTargetChange, recordingTarget, t]);

  const renderBindingRow = ({
    binding,
    label,
    onReset,
    onToggle,
    target,
    toggleAriaLabel,
  }: {
    binding: DesktopGlobalShortcutBindingState;
    label: string;
    onReset: () => void;
    onToggle: () => void;
    target: ShortcutRecordTarget;
    toggleAriaLabel: string;
  }) => {
    const isEnabled = Boolean(binding.enabled);
    const resolvedAccelerator =
      normalizeNonEmptyString(binding.accelerator) ??
      normalizeNonEmptyString(binding.defaultAccelerator);
    const formatted = formatAcceleratorKeys(resolvedAccelerator);
    const currentCap = platform === "darwin" ? formatted.mac : formatted.other;
    const defaultAccelerator = normalizeNonEmptyString(
      binding.defaultAccelerator,
    );
    const isCustom =
      !isEnabled ||
      (defaultAccelerator !== null &&
        normalizeNonEmptyString(binding.accelerator) !== defaultAccelerator);
    const isRecording = recordingTarget === target;
    return (
      <div className="mt-4 border-t border-border pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <button
              aria-checked={isEnabled}
              aria-label={toggleAriaLabel}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                isEnabled
                  ? "border-primary bg-primary"
                  : "border-border bg-muted"
              }`}
              disabled={saving}
              onClick={() => {
                onRecordingTargetChange(null);
                onToggle();
              }}
              role="switch"
              type="button"
            >
              <span
                aria-hidden="true"
                className={`pointer-events-none block size-3.5 rounded-full bg-background shadow-xs transition-transform ${
                  isEnabled ? "translate-x-4" : "translate-x-0.5"
                }`}
              />
            </button>
            <span className="text-sm text-foreground">{label}</span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isEnabled && currentCap ? (
              <KeyCap>{currentCap}</KeyCap>
            ) : (
              <span className="text-xs text-muted-foreground">
                {t(m.desktopShortcutDisabled)}
              </span>
            )}
            <Button
              aria-label={t(
                isRecording
                  ? a11y.cancelShortcutTarget
                  : a11y.changeShortcutTarget,
                { action: label },
              )}
              disabled={saving}
              onClick={() => {
                setError(null);
                onRecordingTargetChange(isRecording ? null : target);
              }}
              size="compact"
              tone="secondary"
            >
              {isRecording
                ? t(m.desktopShortcutCancel)
                : t(m.desktopShortcutChange)}
            </Button>
            {isCustom ? (
              <Button
                aria-label={t(a11y.resetShortcutTarget, { action: label })}
                data-voice-risk="confirm"
                disabled={saving}
                onClick={() => {
                  onRecordingTargetChange(null);
                  onReset();
                }}
                size="compact"
                tone="ghost"
              >
                {t(m.desktopShortcutReset)}
              </Button>
            ) : null}
          </div>
        </div>

        {isRecording ? (
          <p className="mt-3 text-xs text-muted-foreground" role="status">
            {t(m.desktopShortcutRecordPrompt)}
          </p>
        ) : null}

        {isEnabled && binding.conflict ? (
          <p
            className="mt-3 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-foreground"
            role="alert"
          >
            {t(m.desktopShortcutConflict)}
          </p>
        ) : null}
      </div>
    );
  };

  const quickPanelBinding =
    state.quickPanel !== null && typeof state.quickPanel === "object"
      ? state.quickPanel
      : null;
  const currentEffort =
    typeof state.quickAskReasoningEffort === "string"
      ? state.quickAskReasoningEffort
      : "low";

  return (
    <section
      aria-labelledby="desktop-global-shortcuts-heading"
      className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline"
    >
      <h2
        className="text-sm font-medium text-foreground"
        id="desktop-global-shortcuts-heading"
      >
        {t(m.desktopGlobalTitle)}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {t(m.desktopGlobalDescription)}
      </p>

      {quickPanelBinding ? (
        <>
          {renderBindingRow({
            binding: quickPanelBinding,
            label: t(m.desktopQuickPanelLabel),
            onReset: () =>
              void applyPatch({
                quickPanel: { accelerator: null, enabled: true },
              }),
            onToggle: () =>
              void applyPatch({
                quickPanel: { enabled: !quickPanelBinding.enabled },
              }),
            target: "quickPanel",
            toggleAriaLabel: t(m.desktopQuickPanelToggle),
          })}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <div className="min-w-0 flex-1">
              <label
                className="text-sm text-foreground"
                htmlFor="quick-ask-reasoning-effort"
              >
                {t(m.desktopQuickAskEffortLabel)}
              </label>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.desktopQuickAskEffortDescription)}
              </p>
            </div>
            <Select
              aria-label={t(m.desktopQuickAskEffortLabel)}
              className="h-9 shrink-0 rounded-lg border border-input bg-background px-2.5 text-sm hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent sm:min-w-36"
              disabled={saving}
              id="quick-ask-reasoning-effort"
              onValueChange={(next) => {
                onRecordingTargetChange(null);
                void applyPatch({
                  quickAskReasoningEffort: next,
                });
              }}
              value={currentEffort}
              variant="field"
            >
              {QUICK_ASK_EFFORT_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </SelectItem>
              ))}
            </Select>
          </div>
        </>
      ) : null}

      {renderBindingRow({
        binding: state,
        label: t(m.desktopQuickNoteLabel),
        onReset: () => void applyPatch({ accelerator: null, enabled: true }),
        onToggle: () => void applyPatch({ enabled: !state.enabled }),
        target: "quickNote",
        toggleAriaLabel: t(m.desktopQuickNoteToggle),
      })}

      {error ? (
        <p
          className="mt-3 text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}

function ShortcutStage({ played }: { played: PlayedShortcut[] }) {
  const t = useT();
  return (
    <section
      aria-label={t(m.stageLabel)}
      aria-live="polite"
      className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline"
    >
      {played.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t(m.pressPrompt)}</p>
      ) : (
        <>
          <p className="font-mono text-3xl text-foreground">
            {played[0]?.chord}
          </p>
          <ul className="mt-4 flex flex-col gap-3">
            {played.map((item) => {
              const actionMsg = shortcutTextMessages[item.action];
              const whereMsg = shortcutTextMessages[item.where];
              return (
                <li key={`${item.where}\n${item.action}`}>
                  <p className="text-sm text-foreground">
                    {actionMsg ? t(actionMsg) : item.action}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {whereMsg ? t(whereMsg) : item.where}
                  </p>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

function KeyCap({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-md border border-border bg-muted px-1.5 py-0.5 font-sans text-xs text-foreground">
      {children}
    </kbd>
  );
}
