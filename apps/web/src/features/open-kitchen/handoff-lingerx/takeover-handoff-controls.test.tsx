import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast";
import { getToastsSnapshot } from "@/components/ui/toast-store";
import { RoomExecutionDock } from "@/features/rooms/chat/agent-streaming-status-dock";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";

import {
  dismissOpenKitchenError,
  isOpenKitchenSessionVisibleState,
  resetOpenKitchenStoreForTests,
  selectOpenKitchenSession,
} from "../open-kitchen-store";
import type {
  OpenKitchenBridgeApi,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  OpenKitchenWindow,
} from "../open-kitchen-types";
import { OpenKitchenInlineViewport } from "../open-kitchen-viewport";
import { TakeoverElapsedPill } from "./takeover-handoff-controls";

function makeSession(
  overrides: Partial<OpenKitchenSessionView> = {},
): OpenKitchenSessionView {
  return {
    sessionId: "ok-handoff-1",
    agentId: "agent-ops",
    roomId: "room-1",
    runRef: "run-1",
    state: "user_taking_over",
    pageTitle: "Workspace Billing",
    displayUrl: "https://billing.acme-cloud.example/invoices",
    domain: "billing.acme-cloud.example",
    stepKind: "takeover",
    stepSummary: "Waiting for two-factor confirmation",
    cursor: {
      x: 500,
      y: 300,
      viewportWidth: 1280,
      viewportHeight: 800,
      action: "click",
      label: "Continue",
      seq: 3,
    },
    frameSeq: 2,
    frameDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    frameWidth: 1280,
    frameHeight: 800,
    canTakeOver: false,
    interactive: true,
    isolated: true,
    updatedAt: "2026-12-20T08:00:00.000Z",
    takeoverCount: 2,
    ...overrides,
  };
}

function makeSnapshot(
  sessions: readonly OpenKitchenSessionView[],
  overrides: Partial<OpenKitchenSnapshot> = {},
): OpenKitchenSnapshot {
  return {
    available: true,
    packInstalled: true,
    airgapEnabled: false,
    activeSessionId: sessions[0]?.sessionId,
    sessions,
    updatedAt: "2026-12-20T08:00:00.000Z",
    ...overrides,
  };
}

function installMockBridge(
  initial: OpenKitchenSnapshot,
  extra?: Partial<OpenKitchenBridgeApi>,
) {
  let subscriber: ((snap: OpenKitchenSnapshot) => void) | null = null;
  let current = initial;

  const bridge: OpenKitchenBridgeApi = {
    getState: vi.fn(async () => current),
    subscribe: vi.fn((cb) => {
      subscriber = cb;
      cb(current);
      return () => {
        if (subscriber === cb) subscriber = null;
      };
    }),
    setWatching: vi.fn(async () => ({ ok: true, snapshot: current })),
    startTakeover: vi.fn(async (sessionId) => {
      current = {
        ...current,
        sessions: current.sessions.map((s) =>
          s.sessionId === sessionId
            ? {
                ...s,
                state: "user_taking_over" as const,
                interactive: true,
                canTakeOver: false,
              }
            : s,
        ),
      };
      subscriber?.(current);
      return { ok: true, snapshot: current };
    }),
    resumeTakeover: vi.fn(async (sessionId) => {
      current = {
        ...current,
        sessions: current.sessions.map((s) =>
          s.sessionId === sessionId
            ? {
                ...s,
                state: "resuming" as const,
                interactive: false,
                canTakeOver: false,
              }
            : s,
        ),
      };
      subscriber?.(current);
      return { ok: true, snapshot: current };
    }),
    sendTakeoverInput: vi.fn(async () => ({ ok: true, snapshot: current })),
    stopSession: vi.fn(async (sessionId) => {
      current = {
        ...current,
        sessions: current.sessions.map((s) =>
          s.sessionId === sessionId ? { ...s, state: "stopped" as const } : s,
        ),
      };
      subscriber?.(current);
      return { ok: true, snapshot: current };
    }),
    listProfileSites: vi.fn(async () => ({ profileIsolated: true, sites: [] })),
    clearSiteSession: vi.fn(async () => ({ ok: true })),
    clearAllSessions: vi.fn(async () => ({ ok: true })),
    ...extra,
  };

  (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };

  return {
    bridge,
    push(next: OpenKitchenSnapshot) {
      current = next;
      subscriber?.(next);
    },
  };
}

function ModeWrapper({
  children,
  simple,
}: {
  readonly children: ReactNode;
  readonly simple: boolean;
}) {
  const value = {
    simple,
    ComposerTools: () => null,
    Invitation: () => null,
    rooms: [],
    pending: 0,
    busy: false,
    openSearch: () => {},
    openActions: () => {},
    openSettings: () => {},
    createRoom: () => {},
    direct: true,
    inChat: true,
  } as never;
  return (
    <InterfaceContext.Provider value={value}>
      {children}
    </InterfaceContext.Provider>
  );
}

afterEach(() => {
  cleanup();
  clearToasts();
  resetOpenKitchenStoreForTests();
  delete (window as OpenKitchenWindow).lingerDesktop;
  vi.useRealTimers();
});

describe("Open Kitchen error visibility and RAM dismissal (Bug 1)", () => {
  it("keeps error sessions visible, allows Check again and RAM-only Dismiss, and resurfaces on updatedAt or active transition", async () => {
    expect(isOpenKitchenSessionVisibleState("error")).toBe(true);

    const localStorageSetSpy = vi.spyOn(Storage.prototype, "setItem");
    const { bridge, push } = installMockBridge(
      makeSnapshot([
        makeSession({
          state: "error",
          errorMessage:
            "Browser process exited unexpectedly\n    at ChildProcess.onExit (node:internal:12:4)",
          updatedAt: "2026-12-20T08:00:00.000Z",
        }),
      ]),
    );

    render(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport roomId="room-1" variant="dock" />
      </ModeWrapper>,
    );

    const card = await screen.findByTestId("open-kitchen-error-card");
    expect(card).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("open-kitchen-error-detail")).toHaveTextContent(
      "Browser process exited unexpectedly",
    );
    expect(
      screen.getByTestId("open-kitchen-error-detail"),
    ).not.toHaveTextContent("ChildProcess.onExit");

    fireEvent.click(screen.getByTestId("open-kitchen-error-retry"));
    await waitFor(() => {
      expect(bridge.getState).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByTestId("open-kitchen-error-dismiss"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("open-kitchen-error-card"),
      ).not.toBeInTheDocument();
    });
    expect(localStorageSetSpy).not.toHaveBeenCalled();

    // Same updatedAt remains suppressed.
    act(() => {
      push(
        makeSnapshot([
          makeSession({
            state: "error",
            errorMessage: "Browser process exited unexpectedly",
            updatedAt: "2026-12-20T08:00:00.000Z",
          }),
        ]),
      );
    });
    expect(
      screen.queryByTestId("open-kitchen-error-card"),
    ).not.toBeInTheDocument();

    // Advancing updatedAt clears suppression automatically.
    act(() => {
      push(
        makeSnapshot([
          makeSession({
            state: "error",
            errorMessage: "Second interruption",
            updatedAt: "2026-12-20T08:01:00.000Z",
          }),
        ]),
      );
    });
    expect(await screen.findByTestId("open-kitchen-error-card")).toBeVisible();
    expect(screen.getByTestId("open-kitchen-error-detail")).toHaveTextContent(
      "Second interruption",
    );

    // Dismissing then returning to active browsing clears suppression for future errors.
    fireEvent.click(screen.getByTestId("open-kitchen-error-dismiss"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("open-kitchen-error-card"),
      ).not.toBeInTheDocument();
    });
    act(() => {
      push(
        makeSnapshot([
          makeSession({
            state: "browsing",
            updatedAt: "2026-12-20T08:02:00.000Z",
          }),
        ]),
      );
    });
    expect(await screen.findByTestId("open-kitchen-viewport")).toBeVisible();

    act(() => {
      push(
        makeSnapshot([
          makeSession({
            state: "error",
            errorMessage: "Third interruption",
            updatedAt: "2026-12-20T08:01:00.000Z",
          }),
        ]),
      );
    });
    expect(await screen.findByTestId("open-kitchen-error-card")).toBeVisible();
    localStorageSetSpy.mockRestore();
  });

  it("hides technical errorMessage detail in Simple mode and supports direct store dismissal", () => {
    const errorSession = makeSession({
      state: "error",
      errorMessage: "ECONNRESET",
      updatedAt: "2026-12-20T08:00:00.000Z",
    });
    const snap = makeSnapshot([errorSession]);
    expect(selectOpenKitchenSession(snap, { roomId: "room-1" })).not.toBeNull();
    dismissOpenKitchenError("ok-handoff-1", "2026-12-20T08:00:00.000Z");
    expect(selectOpenKitchenSession(snap, { roomId: "room-1" })).toBeNull();

    resetOpenKitchenStoreForTests();
    installMockBridge(snap);
    render(
      <ModeWrapper simple>
        <OpenKitchenInlineViewport roomId="room-1" variant="dock" />
      </ModeWrapper>,
    );
    expect(screen.getByTestId("open-kitchen-error-card")).toBeVisible();
    expect(
      screen.queryByTestId("open-kitchen-error-detail"),
    ).not.toBeInTheDocument();
  });
});

describe("Open Kitchen resuming transition and calm visual hygiene (Bug 2)", () => {
  it("renders TakeoverResumingBanner without flashing Take over in both Dock and Expanded Modal while keeping Stop reachable", async () => {
    installMockBridge(
      makeSnapshot([
        makeSession({
          state: "resuming",
          canTakeOver: true,
          interactive: false,
        }),
      ]),
    );

    const { container } = render(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport roomId="room-1" variant="dock" />
      </ModeWrapper>,
    );

    expect(
      await screen.findByTestId("open-kitchen-resuming-banner"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("open-kitchen-voluntary-takeover"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("open-kitchen-takeover-start"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("open-kitchen-emergency-stop")).toBeVisible();

    // Open expanded modal and confirm resuming banner also shows with zero Take over flash.
    fireEvent.click(screen.getByTestId("open-kitchen-pip-expand"));
    const modal = await screen.findByTestId("open-kitchen-expanded-modal");
    expect(
      modal.querySelector('[data-testid="open-kitchen-resuming-banner"]'),
    ).not.toBeNull();
    expect(
      screen.getByTestId("open-kitchen-modal-emergency-stop"),
    ).toBeVisible();
    expect(container.innerHTML).not.toContain("animate-pulse");
    expect(container.innerHTML).not.toContain("animate-ping");
    expect(modal.innerHTML).not.toContain("animate-pulse");
    expect(modal.innerHTML).not.toContain("animate-ping");
  });

  it("removes animate-pulse and animate-ping across active browsing and needs_takeover states", async () => {
    const { push } = installMockBridge(
      makeSnapshot([
        makeSession({
          state: "browsing",
          canTakeOver: true,
          interactive: false,
        }),
      ]),
    );

    const { container } = render(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport roomId="room-1" variant="dock" />
      </ModeWrapper>,
    );
    expect(await screen.findByTestId("open-kitchen-viewport")).toBeVisible();
    expect(container.innerHTML).not.toContain("animate-pulse");
    expect(container.innerHTML).not.toContain("animate-ping");

    act(() => {
      push(
        makeSnapshot([
          makeSession({
            state: "needs_takeover",
            blocker: {
              kind: "two_factor",
              domain: "billing.acme-cloud.example",
              displayUrl: "https://billing.acme-cloud.example/2fa",
              reasonCode: "two_factor",
              detectedAt: "2026-12-20T08:00:00.000Z",
            },
          }),
        ]),
      );
    });
    expect(
      await screen.findByTestId("open-kitchen-takeover-card"),
    ).toBeVisible();
    expect(container.innerHTML).not.toContain("animate-pulse");
    expect(container.innerHTML).not.toContain("animate-ping");
  });
});

describe("TakeoverElapsedPill ticking and timer cleanup", () => {
  it("ticks once per second with aria-live off and clears its interval on unmount", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T08:01:00.000Z"));

    const { unmount } = render(
      <TakeoverElapsedPill
        anchorIso="2026-12-20T08:00:00.000Z"
        mode="waiting"
      />,
    );

    const pill = screen.getByTestId("open-kitchen-elapsed-pill");
    expect(pill).toHaveAttribute("aria-live", "off");
    expect(pill).toHaveClass("tabular-nums");
    expect(pill).toHaveTextContent("Waiting · 1m 00s");

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(pill).toHaveTextContent("Waiting · 1m 05s");

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("TakeoverHandoffBar atomic handoff, keyboard shortcuts, and dual modes", () => {
  it("submits empty handoff without calling onSendHandoffNote and shows 3000ms toast", async () => {
    const onSendHandoffNote = vi.fn();
    const { bridge } = installMockBridge(makeSnapshot([makeSession()]));

    render(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport
          onSendHandoffNote={onSendHandoffNote}
          roomId="room-1"
          variant="dock"
        />
      </ModeWrapper>,
    );

    fireEvent.click(await screen.findByTestId("open-kitchen-takeover-resume"));
    await waitFor(() => {
      expect(bridge.resumeTakeover).toHaveBeenCalledWith("ok-handoff-1");
    });
    expect(onSendHandoffNote).not.toHaveBeenCalled();
    expect(getToastsSnapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          durationMs: 3000,
          message: "Handed control back to the assistant.",
        }),
      ]),
    );
  });

  it("calls resumeTakeover before onSendHandoffNote, supports Cmd/Ctrl+Enter, ignores IME, and shows 4000ms toast", async () => {
    const order: string[] = [];
    const onSendHandoffNote = vi.fn(async (note: string) => {
      order.push(`note:${note}`);
    });
    installMockBridge(makeSnapshot([makeSession()]), {
      resumeTakeover: vi.fn(async (sessionId) => {
        order.push(`resume:${sessionId}`);
        return { ok: true };
      }),
    });

    render(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport
          onSendHandoffNote={onSendHandoffNote}
          roomId="room-1"
          variant="dock"
        />
      </ModeWrapper>,
    );

    const input = await screen.findByTestId("open-kitchen-handoff-note-input");
    fireEvent.change(input, {
      target: { value: "  Switched to work account, pick April invoice  " },
    });

    // IME composition must NOT submit.
    fireEvent.keyDown(input, {
      key: "Enter",
      metaKey: true,
      isComposing: true,
      keyCode: 229,
    });
    expect(order).toEqual([]);

    // Cmd+Enter submits atomically in strict order.
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await waitFor(() => {
      expect(order).toEqual([
        "resume:ok-handoff-1",
        "note:Switched to work account, pick April invoice",
      ]);
    });
    expect(getToastsSnapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          durationMs: 4000,
          message: "Handed back with your note.",
        }),
      ]),
    );
  });

  it("keeps draft intact and shows alert when resumeTakeover fails, and shows compensation toast when note send fails", async () => {
    const onSendHandoffNote = vi.fn(async () => {
      throw new Error("Network unavailable");
    });
    const resumeTakeover = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: "IPC failed" })
      .mockResolvedValueOnce({ ok: true });

    installMockBridge(makeSnapshot([makeSession()]), { resumeTakeover });

    render(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport
          onSendHandoffNote={onSendHandoffNote}
          roomId="room-1"
          variant="dock"
        />
      </ModeWrapper>,
    );

    const input = await screen.findByTestId("open-kitchen-handoff-note-input");
    fireEvent.change(input, { target: { value: "Use EU billing profile" } });

    // First attempt fails resume -> draft preserved, note not sent, alert shown.
    fireEvent.click(screen.getByTestId("open-kitchen-takeover-resume"));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(input).toHaveValue("Use EU billing profile");
    expect(onSendHandoffNote).not.toHaveBeenCalled();

    // Second attempt succeeds resume, fails note -> compensation toast shown, resume stands.
    fireEvent.click(screen.getByTestId("open-kitchen-takeover-resume"));
    await waitFor(() => {
      expect(onSendHandoffNote).toHaveBeenCalledWith("Use EU billing profile");
    });
    expect(getToastsSnapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message:
            "Control handed back, but your note could not be sent. You can reply in chat instead.",
        }),
      ]),
    );
  });

  it("clears and blurs input on Escape inside modal without closing the modal", async () => {
    const onSendHandoffNote = vi.fn();
    installMockBridge(makeSnapshot([makeSession()]));

    render(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport
          onSendHandoffNote={onSendHandoffNote}
          roomId="room-1"
          variant="dock"
        />
      </ModeWrapper>,
    );

    fireEvent.click(await screen.findByTestId("open-kitchen-pip-expand"));
    const modal = await screen.findByTestId("open-kitchen-expanded-modal");
    const modalInput = modal.querySelector<HTMLInputElement>(
      '[data-testid="open-kitchen-handoff-note-input"]',
    )!;
    modalInput.focus();
    fireEvent.change(modalInput, { target: { value: "Temporary draft" } });
    fireEvent.keyDown(modalInput, { key: "Escape" });

    expect(modalInput).toHaveValue("");
    expect(document.activeElement).not.toBe(modalInput);
    expect(screen.getByTestId("open-kitchen-expanded-modal")).toBeVisible();
  });

  it("adapts header and handoff input density between Simple and Expert modes", async () => {
    const onSendHandoffNote = vi.fn();
    installMockBridge(makeSnapshot([makeSession({ takeoverCount: 3 })]));

    const { rerender } = render(
      <ModeWrapper simple>
        <OpenKitchenInlineViewport
          onSendHandoffNote={onSendHandoffNote}
          roomId="room-1"
          variant="dock"
        />
      </ModeWrapper>,
    );

    expect(
      await screen.findByTestId("open-kitchen-handoff-note-toggle"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("open-kitchen-handoff-note-input"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("open-kitchen-sanitized-url"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("open-kitchen-takeover-count"),
    ).not.toBeInTheDocument();

    // Clicking "Add a quick note" reveals the 1-line input in Simple mode.
    fireEvent.click(screen.getByTestId("open-kitchen-handoff-note-toggle"));
    expect(
      await screen.findByTestId("open-kitchen-handoff-note-input"),
    ).toBeVisible();

    // Expert mode shows sanitized URL, takeoverCountBadge, and inline note input directly.
    rerender(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport
          onSendHandoffNote={onSendHandoffNote}
          roomId="room-1"
          variant="dock"
        />
      </ModeWrapper>,
    );
    expect(screen.getByTestId("open-kitchen-sanitized-url")).toBeVisible();
    expect(screen.getByTestId("open-kitchen-takeover-count")).toHaveTextContent(
      "3 handoffs",
    );
    expect(screen.getByTestId("open-kitchen-handoff-note-input")).toBeVisible();
  });

  it("formats group-room handoff notes with @displayName and mentions via RoomExecutionDock", async () => {
    const onSendSteer = vi.fn(async () => {});
    installMockBridge(makeSnapshot([makeSession()]));

    render(
      <ModeWrapper simple={false}>
        <RoomExecutionDock
          liveRunControls={{
            client: {} as never,
            onSendSteer,
            roomId: "room-1",
            roomKind: "room",
            tenantId: "tenant-1",
          }}
          runStatuses={[
            {
              id: "rs-1",
              run_id: "run-1",
              room_id: "room-1",
              status: "active",
              replied: false,
              revision: 1,
              created_at: "2026-12-20T08:00:00.000Z",
              updated_at: "2026-12-20T08:00:00.000Z",
              agent: {
                id: "agent-ops",
                display_name: "Billing Bot",
                kind: "agent",
              },
            } as never,
          ]}
        />
      </ModeWrapper>,
    );

    const input = await screen.findByTestId("open-kitchen-handoff-note-input");
    fireEvent.change(input, { target: { value: "Download the April PDF" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });

    await waitFor(() => {
      expect(onSendSteer).toHaveBeenCalledWith({
        body: "@Billing Bot Download the April PDF",
        deliveryMode: "steer",
        files: [],
        mentions: [
          {
            display_name: "Billing Bot",
            id: "agent-ops",
            kind: "agent",
            tenant_id: "tenant-1",
          },
        ],
      });
    });
  });

  it("blocks same-tick double submit and resets draft state when sessionId changes", async () => {
    const resumeTakeover = vi.fn(() => new Promise<{ ok: boolean }>(() => {}));
    const { push } = installMockBridge(makeSnapshot([makeSession()]), {
      resumeTakeover,
    });

    render(
      <ModeWrapper simple={false}>
        <OpenKitchenInlineViewport
          onSendHandoffNote={vi.fn()}
          roomId="room-1"
          variant="dock"
        />
      </ModeWrapper>,
    );

    const input = await screen.findByTestId("open-kitchen-handoff-note-input");
    fireEvent.change(input, { target: { value: "First session note" } });

    const submitBtn = screen.getByTestId("open-kitchen-takeover-resume");
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    expect(resumeTakeover).toHaveBeenCalledTimes(1);

    // Switching to a new session resets draft and unlocks submission.
    act(() => {
      push(
        makeSnapshot([
          makeSession({
            sessionId: "ok-handoff-2",
            state: "user_taking_over",
          }),
        ]),
      );
    });
    const nextInput = await screen.findByTestId(
      "open-kitchen-handoff-note-input",
    );
    expect(nextInput).toHaveValue("");
  });
});
