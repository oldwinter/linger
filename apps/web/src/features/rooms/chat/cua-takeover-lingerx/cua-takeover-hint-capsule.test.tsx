import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetOpenKitchenStoreForTests } from "@/features/open-kitchen/open-kitchen-store";
import type {
  CuaHumanTakeoverHintCapsule,
  CuaHumanTakeoverState,
  CuaTakeoverHintEntry,
  OpenKitchenActionResult,
  OpenKitchenBridgeApi,
  OpenKitchenSnapshot,
  OpenKitchenTakeoverInput,
  OpenKitchenWindow,
} from "@/features/open-kitchen/open-kitchen-types";
import { setLanguage } from "@/i18n/language";
import zhTakeoverShard from "@/i18n/locales/lingerx/cua-human-takeover.zh-CN.json";

import { CuaHumanTakeoverBanner } from "./cua-human-takeover-banner";
import {
  CUA_HUMAN_TAKEOVER_SESSION_ID,
  normalizeCuaTakeoverHints,
  resolvePendingTakeoverCapsule,
  shouldShowHumanTakeoverBannerForRoom,
} from "./cua-human-takeover-model";
import { CuaHumanTakeoverSettingsSection } from "./cua-human-takeover-settings-section";
import { CuaTakeoverHintCapsuleStrip } from "./cua-takeover-hint-capsule-strip";

function installBridge(
  options: {
    readonly humanTakeover?: CuaHumanTakeoverState;
    readonly hints?: CuaTakeoverHintEntry[];
    readonly failAction?:
      | "remember"
      | "dismiss"
      | "list"
      | "delete"
      | "clear_all";
  } = {},
) {
  const sentInputs: Array<{
    sessionId: string;
    input: OpenKitchenTakeoverInput;
  }> = [];
  let hints = [...(options.hints ?? [])];
  const snapshot: OpenKitchenSnapshot = {
    available: true,
    packInstalled: true,
    airgapEnabled: false,
    sessions: [],
    humanTakeoverPrefs: { enabled: true, resumeDelaySeconds: 3 },
    ...(options.humanTakeover ? { humanTakeover: options.humanTakeover } : {}),
    updatedAt: "2026-12-25T15:00:00Z",
  };

  const api: OpenKitchenBridgeApi = {
    getState: vi.fn(async () => snapshot),
    subscribe: vi.fn(() => () => {}),
    setWatching: vi.fn(async () => ({ ok: true, snapshot })),
    startTakeover: vi.fn(async () => ({ ok: true, snapshot })),
    resumeTakeover: vi.fn(async () => ({ ok: true, snapshot })),
    stopSession: vi.fn(async () => ({ ok: true, snapshot })),
    listProfileSites: vi.fn(async () => ({ profileIsolated: true, sites: [] })),
    clearSiteSession: vi.fn(async () => ({ ok: true })),
    clearAllSessions: vi.fn(async () => ({ ok: true })),
    sendTakeoverInput: vi.fn(
      async (
        sessionId: string,
        input: OpenKitchenTakeoverInput,
      ): Promise<OpenKitchenActionResult> => {
        sentInputs.push({ sessionId, input });
        if (input.type === "human_takeover_hint_action") {
          if (options.failAction === input.action) {
            return { ok: false, code: "DAEMON_ERROR", error: "Failed" };
          }
          if (input.action === "list") {
            return { ok: true, hints };
          }
          if (input.action === "delete") {
            hints = hints.filter((item) => item.id !== input.hintId);
            return { ok: true };
          }
          if (input.action === "clear_all") {
            hints = [];
            return { ok: true };
          }
          return { ok: true, snapshot };
        }
        return { ok: true, snapshot };
      },
    ),
  };

  (window as OpenKitchenWindow).lingerDesktop = { openKitchen: api };
  return { sentInputs, snapshot };
}

function makeCapsule(
  overrides: Partial<CuaHumanTakeoverHintCapsule> = {},
): CuaHumanTakeoverHintCapsule {
  return {
    capsuleId: "cap-bi-filter-1",
    pauseId: "pause-bi-1",
    roomId: "room-A",
    agentId: "agent-ops",
    appBundleId: "com.acme.bi",
    appName: "BI Report",
    windowTitlePattern: "Monthly Revenue",
    summary: "Opened gear menu and switched filter to Last Month.",
    sensitiveSkipped: false,
    createdAt: "2026-12-25T15:00:00Z",
    expiresAt: "2099-12-25T15:05:00Z",
    ...overrides,
  };
}

function makeResumedState(
  overrides: Partial<CuaHumanTakeoverState> = {},
): CuaHumanTakeoverState {
  return {
    status: "monitoring",
    paused: false,
    manualHold: false,
    remainingMs: 0,
    resumeDelayMs: 3000,
    activeOperations: 1,
    activeRoomIds: ["room-A"],
    updatedAt: "2026-12-25T15:00:05Z",
    ...overrides,
  };
}

const sampleHint: CuaTakeoverHintEntry = {
  id: "local",
  appBundleId: "com.example.inventory",
  windowTitlePattern: "Stock",
  conciseHint: "Choose warehouse",
  createdAt: "2026-12-25T11:00:00Z",
  lastUsedAt: "2026-12-25T11:00:00Z",
  useCount: 0,
};

afterEach(async () => {
  delete (window as OpenKitchenWindow).lingerDesktop;
  resetOpenKitchenStoreForTests();
  await setLanguage("en");
});

describe("CUA takeover workaround capsule privacy & room isolation (#44)", () => {
  it("renders ZERO DOM nodes when sensitiveSkipped is true (even if summary text were present)", () => {
    const sensitiveCapsule = makeCapsule({
      sensitiveSkipped: true,
      summary: "SHOULD NEVER RENDER",
    });
    const state = makeResumedState({
      roomStates: {
        "room-A": {
          status: "monitoring",
          paused: false,
          manualHold: false,
          remainingMs: 0,
          activeOperations: 1,
          pendingCapsule: sensitiveCapsule,
          lastCapsuleOutcome: {
            pauseId: "pause-bi-1",
            roomId: "room-A",
            sensitiveSkipped: true,
            hasCapsule: false,
          },
        },
      },
    });

    expect(resolvePendingTakeoverCapsule(state, "room-A")).toBeNull();
    expect(
      shouldShowHumanTakeoverBannerForRoom(
        {
          available: true,
          packInstalled: true,
          airgapEnabled: false,
          sessions: [],
          humanTakeover: state,
          updatedAt: state.updatedAt,
        },
        "room-A",
        true,
      ),
    ).toBe(false);

    const { container } = render(
      <CuaHumanTakeoverBanner roomId="room-A" stateOverride={state} />,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText(/SHOULD NEVER RENDER/i)).toBeNull();
  });

  it("blocks cross-room capsule leakage and hides expired capsules", () => {
    const roomACapsule = makeCapsule({ roomId: "room-A" });
    const state = makeResumedState({
      pendingCapsule: roomACapsule,
      roomStates: {
        "room-A": {
          status: "monitoring",
          paused: false,
          manualHold: false,
          remainingMs: 0,
          activeOperations: 1,
          pendingCapsule: roomACapsule,
        },
      },
    });

    expect(resolvePendingTakeoverCapsule(state, "room-B")).toBeNull();
    const { container: roomBContainer } = render(
      <CuaHumanTakeoverBanner roomId="room-B" stateOverride={state} />,
    );
    expect(roomBContainer.firstChild).toBeNull();

    const expiredState = makeResumedState({
      pendingCapsule: makeCapsule({
        roomId: "room-A",
        expiresAt: "2020-01-01T00:00:00Z",
      }),
    });
    expect(resolvePendingTakeoverCapsule(expiredState, "room-A")).toBeNull();
  });

  it("renders calm workaround strip after resume, remembers only on explicit click, and localizes zh-CN", async () => {
    await setLanguage("zh-CN");
    const capsule = makeCapsule();
    const state = makeResumedState({
      roomStates: {
        "room-A": {
          status: "monitoring",
          paused: false,
          manualHold: false,
          remainingMs: 0,
          activeOperations: 1,
          pendingCapsule: capsule,
        },
      },
    });
    const { sentInputs } = installBridge({ humanTakeover: state });

    render(<CuaHumanTakeoverBanner roomId="room-A" />);
    const strip = await screen.findByTestId("cua-takeover-hint-capsule");
    expect(strip).toHaveAttribute("data-capsule-id", "cap-bi-filter-1");
    expect(screen.getByTestId("cua-takeover-hint-app")).toHaveTextContent(
      "BI Report",
    );
    expect(screen.getByTestId("cua-takeover-hint-summary")).toHaveTextContent(
      "Opened gear menu and switched filter to Last Month.",
    );

    const rememberBtn = screen.getByTestId("cua-takeover-hint-remember");
    expect(rememberBtn).toHaveAttribute("data-voice-risk", "confirm");
    expect(rememberBtn).toHaveTextContent(
      zhTakeoverShard.cuaHumanTakeover.capsuleRememberAction,
    );
    expect(screen.getByTestId("cua-takeover-hint-dismiss")).toHaveTextContent(
      zhTakeoverShard.cuaHumanTakeover.capsuleDismissAction,
    );

    // Zero silent writes before explicit user click.
    expect(sentInputs).toHaveLength(0);

    fireEvent.click(rememberBtn);
    await waitFor(() =>
      expect(screen.queryByTestId("cua-takeover-hint-capsule")).toBeNull(),
    );
    expect(sentInputs).toEqual([
      {
        sessionId: CUA_HUMAN_TAKEOVER_SESSION_ID,
        input: {
          type: "human_takeover_hint_action",
          action: "remember",
          capsuleId: "cap-bi-filter-1",
          roomId: "room-A",
          agentId: "agent-ops",
        },
      },
    ]);
  });

  it("dismisses cleanly and surfaces honest error when daemon rejects save", async () => {
    const capsule = makeCapsule();
    const state = makeResumedState({ pendingCapsule: capsule });
    const { sentInputs } = installBridge({
      humanTakeover: state,
      failAction: "remember",
    });

    render(<CuaHumanTakeoverBanner roomId="room-A" />);
    await screen.findByTestId("cua-takeover-hint-capsule");

    fireEvent.click(screen.getByTestId("cua-takeover-hint-remember"));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Could not update this workaround right now. Try again.",
      ),
    );
    // Strip remains visible after failed save so user can retry or dismiss.
    expect(screen.getByTestId("cua-takeover-hint-capsule")).toBeVisible();

    fireEvent.click(screen.getByTestId("cua-takeover-hint-dismiss"));
    await waitFor(() =>
      expect(screen.queryByTestId("cua-takeover-hint-capsule")).toBeNull(),
    );
    expect(sentInputs.at(-1)).toEqual({
      sessionId: CUA_HUMAN_TAKEOVER_SESSION_ID,
      input: {
        type: "human_takeover_hint_action",
        action: "dismiss",
        capsuleId: "cap-bi-filter-1",
        roomId: "room-A",
        agentId: "agent-ops",
      },
    });
  });

  it("isolates action state when the next capsule replaces a pending one", async () => {
    let finish!: (r: { ok: boolean }) => void;
    const pending = new Promise<{ ok: boolean }>((resolve) => {
      finish = resolve;
    });
    const banner = (id: string) => (
      <CuaHumanTakeoverBanner
        roomId="room-A"
        onRememberCapsule={() => pending}
        stateOverride={makeResumedState({
          pendingCapsule: makeCapsule({ capsuleId: id }),
        })}
      />
    );
    const { rerender } = render(banner("first"));
    fireEvent.click(screen.getByTestId("cua-takeover-hint-remember"));
    expect(screen.getByTestId("cua-takeover-hint-remember")).toBeDisabled();
    rerender(banner("next"));
    const next = screen.getByTestId("cua-takeover-hint-remember");
    expect(next).toBeEnabled();
    await act(async () => {
      finish({ ok: false });
      await pending;
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("drops the local list when the host changes and reloads on demand", async () => {
    const { sentInputs } = installBridge({ hints: [sampleHint] });
    const { rerender } = render(
      <CuaHumanTakeoverSettingsSection hostAvailability="local" />,
    );
    const toggle = await screen.findByTestId("cua-takeover-hints-toggle");
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    const row = "cua-takeover-hint-row-" + sampleHint.id;
    expect(await screen.findByTestId(row)).toBeVisible();
    rerender(<CuaHumanTakeoverSettingsSection hostAvailability="remote" />);
    expect(screen.queryByTestId(row)).toBeNull();
    rerender(<CuaHumanTakeoverSettingsSection hostAvailability="local" />);
    expect(screen.queryByTestId(row)).toBeNull();
    fireEvent.click(screen.getByTestId("cua-takeover-hints-toggle"));
    expect(await screen.findByTestId(row)).toBeVisible();
    expect(sentInputs).toHaveLength(2);
  });

  it.each(["disconnect", "restart"])(
    "drops a pending list on daemon %s",
    async (event) => {
      const { snapshot } = installBridge();
      const api = (window as OpenKitchenWindow).lingerDesktop!.openKitchen!;
      let finish!: (result: OpenKitchenActionResult) => void;
      const pending = new Promise<OpenKitchenActionResult>((resolve) => {
        finish = resolve;
      });
      vi.mocked(api.sendTakeoverInput).mockReturnValueOnce(pending);
      render(<CuaHumanTakeoverSettingsSection hostAvailability="local" />);
      const toggle = await screen.findByTestId("cua-takeover-hints-toggle");
      await waitFor(() => expect(toggle).toBeEnabled());
      const notify = vi.mocked(api.subscribe).mock.calls.at(-1)![0];
      act(() =>
        notify({ ...snapshot, daemonInstanceId: "first", stateSeq: 3 }),
      );
      fireEvent.click(screen.getByTestId("cua-takeover-hints-toggle"));
      expect(screen.getByTestId("cua-takeover-hints-panel")).toBeVisible();
      if (event === "disconnect") {
        act(() => notify({ ...snapshot, available: false }));
        expect(screen.queryByTestId("cua-takeover-hints-panel")).toBeNull();
        act(() =>
          notify({ ...snapshot, daemonInstanceId: "first", stateSeq: 4 }),
        );
      } else {
        act(() =>
          notify({ ...snapshot, daemonInstanceId: "second", stateSeq: 1 }),
        );
      }
      await act(async () => {
        finish({ ok: true, hints: [sampleHint] });
        await pending;
      });
      expect(screen.queryByTestId("cua-takeover-hints-panel")).toBeNull();
      expect(screen.getByTestId("cua-takeover-hints-toggle")).toBeEnabled();
    },
  );

  it("uses the returned list if a new hint arrives during removal", async () => {
    installBridge({ hints: [sampleHint] });
    const api = (window as OpenKitchenWindow).lingerDesktop!.openKitchen!;
    render(<CuaHumanTakeoverSettingsSection hostAvailability="local" />);
    const toggle = await screen.findByTestId("cua-takeover-hints-toggle");
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    const button = await screen.findByTestId(
      "cua-takeover-hint-delete-" + sampleHint.id,
    );
    vi.mocked(api.sendTakeoverInput).mockResolvedValueOnce({
      ok: true,
      hints: [{ ...sampleHint, id: "latest" }],
    });
    fireEvent.click(button);
    expect(
      await screen.findByTestId("cua-takeover-hint-row-latest"),
    ).toBeVisible();
  });

  it("lists, deletes individually, and clears remembered workarounds inside Settings on demand", async () => {
    const { sentInputs } = installBridge({
      hints: [
        {
          id: "hint-1",
          appBundleId: "com.acme.bi",
          appName: "BI Report",
          windowTitlePattern: "Monthly Revenue",
          conciseHint: "Use top-right gear menu for Last Month filter.",
          createdAt: "2026-12-25T10:00:00Z",
          lastUsedAt: "2026-12-25T14:00:00Z",
          useCount: 2,
        },
        {
          id: "hint-2",
          appBundleId: "com.acme.erp",
          appName: "ERP Portal",
          windowTitlePattern: "Invoice Export",
          conciseHint: "Click Advanced before Download CSV.",
          createdAt: "2026-12-25T11:00:00Z",
          lastUsedAt: "2026-12-25T11:00:00Z",
          useCount: 0,
        },
        {
          id: "hint-3",
          appBundleId: "com.acme.crm",
          appName: "CRM Desk",
          windowTitlePattern: "Leads",
          conciseHint: "Dismiss banner via top-right close button.",
          createdAt: "2026-12-25T12:00:00Z",
          lastUsedAt: "2026-12-25T12:00:00Z",
          useCount: 1,
        },
      ],
    });

    render(<CuaHumanTakeoverSettingsSection hostAvailability="local" />);
    const toggle = await screen.findByTestId("cua-takeover-hints-toggle");
    await waitFor(() => expect(toggle).toBeEnabled());

    // Zero eager IPC noise before expanding.
    expect(sentInputs).toHaveLength(0);

    fireEvent.click(toggle);
    expect(
      await screen.findByTestId("cua-takeover-hint-row-hint-1"),
    ).toHaveTextContent("Reused 2\u00d7");
    expect(
      screen.getByTestId("cua-takeover-hint-row-hint-2"),
    ).toHaveTextContent("Click Advanced before Download CSV.");

    fireEvent.click(screen.getByTestId("cua-takeover-hint-delete-hint-1"));
    await waitFor(() =>
      expect(screen.queryByTestId("cua-takeover-hint-row-hint-1")).toBeNull(),
    );
    expect(screen.getByTestId("cua-takeover-hint-row-hint-2")).toBeVisible();
    expect(
      sentInputs.some(
        (entry) =>
          entry.input.type === "human_takeover_hint_action" &&
          entry.input.action === "delete" &&
          entry.input.hintId === "hint-1",
      ),
    ).toBe(true);

    fireEvent.click(screen.getByTestId("cua-takeover-hints-clear-all"));
    expect(await screen.findByTestId("cua-takeover-hints-empty")).toBeVisible();
    expect(
      sentInputs.some(
        (entry) =>
          entry.input.type === "human_takeover_hint_action" &&
          entry.input.action === "clear_all",
      ),
    ).toBe(true);
  });
});

describe("Issue #2696 StrictMode null-payload defense & 390px mobile containment", () => {
  it("normalizes malformed hints arrays by dropping null/primitives/empty-id/duplicates and coercing nullable fields", () => {
    expect(normalizeCuaTakeoverHints(null)).toEqual([]);
    expect(normalizeCuaTakeoverHints(undefined)).toEqual([]);
    expect(normalizeCuaTakeoverHints("corrupt")).toEqual([]);
    expect(normalizeCuaTakeoverHints({ not: "array" })).toEqual([]);

    const normalized = normalizeCuaTakeoverHints([
      null,
      undefined,
      42,
      "bad",
      ["nested"],
      { id: "" },
      { id: "   " },
      { id: 123 },
      {
        id: "h-valid",
        appName: "Safari",
        conciseHint: "Click allow",
        useCount: 1,
      },
      {
        id: "h-valid",
        appName: "Duplicate Should Drop",
        conciseHint: "Ignored",
        useCount: 99,
      },
      {
        id: "h-null-fields",
        appBundleId: null,
        appName: null,
        windowTitlePattern: null,
        conciseHint: null,
        createdAt: null,
        lastUsedAt: null,
        useCount: null,
      },
      {
        id: "h-negative-count",
        bundleId: "com.acme.fallback",
        conciseHint: "Use fallback bundle id",
        useCount: -5,
      },
    ]);

    expect(normalized).toEqual([
      {
        id: "h-valid",
        appBundleId: "",
        appName: "Safari",
        windowTitlePattern: "",
        conciseHint: "Click allow",
        createdAt: "",
        lastUsedAt: "",
        useCount: 1,
      },
      {
        id: "h-null-fields",
        appBundleId: "",
        windowTitlePattern: "",
        conciseHint: "",
        createdAt: "",
        lastUsedAt: "",
        useCount: 0,
      },
      {
        id: "h-negative-count",
        appBundleId: "com.acme.fallback",
        windowTitlePattern: "",
        conciseHint: "Use fallback bundle id",
        createdAt: "",
        lastUsedAt: "",
        useCount: 0,
      },
    ]);
  });

  it("renders valid hints without crashing under StrictMode when daemon returns null and malformed entries, and deletes cleanly", async () => {
    const rawHints = [
      null,
      {
        id: "h-valid",
        appName: "Safari",
        conciseHint: "Click allow",
        useCount: 1,
      },
      { id: "" },
      {
        id: "h-null-fields",
        appName: null,
        conciseHint: null,
        useCount: null,
      },
    ] as unknown as CuaTakeoverHintEntry[];

    installBridge();
    const api = (window as OpenKitchenWindow).lingerDesktop!.openKitchen!;
    vi.mocked(api.sendTakeoverInput).mockImplementation(async (_sid, input) => {
      if (input.type === "human_takeover_hint_action") {
        if (input.action === "list") {
          return { ok: true, hints: rawHints };
        }
        if (input.action === "delete") {
          return {
            ok: true,
            hints: [
              null,
              {
                id: "h-null-fields",
                appName: null,
                conciseHint: null,
                useCount: null,
              },
            ] as unknown as CuaTakeoverHintEntry[],
          };
        }
      }
      return { ok: true };
    });

    render(
      <StrictMode>
        <CuaHumanTakeoverSettingsSection hostAvailability="local" />
      </StrictMode>,
    );

    const toggle = await screen.findByTestId("cua-takeover-hints-toggle");
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);

    const validRow = await screen.findByTestId("cua-takeover-hint-row-h-valid");
    expect(validRow).toHaveTextContent("Safari");
    expect(validRow).toHaveTextContent("Click allow");
    expect(validRow).toHaveTextContent("Reused 1\u00d7");
    expect(
      screen.getByTestId("cua-takeover-hint-row-h-null-fields"),
    ).toBeVisible();

    fireEvent.click(screen.getByTestId("cua-takeover-hint-delete-h-valid"));
    await waitFor(() =>
      expect(screen.queryByTestId("cua-takeover-hint-row-h-valid")).toBeNull(),
    );
    expect(
      screen.getByTestId("cua-takeover-hint-row-h-null-fields"),
    ).toBeVisible();
  });

  it.each([null, "corrupt-string", { broken: true }])(
    "renders empty state gracefully under StrictMode when hints payload is %o",
    async (badHintsPayload) => {
      installBridge();
      const api = (window as OpenKitchenWindow).lingerDesktop!.openKitchen!;
      vi.mocked(api.sendTakeoverInput).mockResolvedValueOnce({
        ok: true,
        hints: badHintsPayload as unknown as CuaTakeoverHintEntry[],
      });

      render(
        <StrictMode>
          <CuaHumanTakeoverSettingsSection hostAvailability="local" />
        </StrictMode>,
      );

      const toggle = await screen.findByTestId("cua-takeover-hints-toggle");
      await waitFor(() => expect(toggle).toBeEnabled());
      fireEvent.click(toggle);

      expect(
        await screen.findByTestId("cua-takeover-hints-empty"),
      ).toBeVisible();
    },
  );

  it("enforces mobile overflow containment classes on settings card rows and delete button under StrictMode", async () => {
    installBridge({
      hints: [
        {
          id: "h-mobile-long",
          appBundleId:
            "com.example.superlongunbrokenbundleidentifier.withoutspaces.v2",
          windowTitlePattern: "UnbrokenWindowTitlePatternWithoutSpaces",
          conciseHint:
            "Click_UnbrokenLongActionIdentifier_https://example.test/very/long/path",
          createdAt: "2026-12-27T09:00:00Z",
          lastUsedAt: "2026-12-27T09:00:00Z",
          useCount: 2,
        },
      ],
    });

    render(
      <StrictMode>
        <CuaHumanTakeoverSettingsSection hostAvailability="local" />
      </StrictMode>,
    );

    const toggle = await screen.findByTestId("cua-takeover-hints-toggle");
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);

    const card = screen.getByTestId("cua-takeover-hints-settings");
    expect(card.className).toContain("min-w-0");
    expect(card.className).toContain("max-w-full");
    expect(card.className).toContain("overflow-hidden");

    const row = await screen.findByTestId(
      "cua-takeover-hint-row-h-mobile-long",
    );
    expect(row.className).toContain("min-w-0");
    expect(row.className).toContain("max-w-full");

    const bundleBadge = screen.getByText(
      "com.example.superlongunbrokenbundleidentifier.withoutspaces.v2",
    );
    expect(bundleBadge.className).toContain("max-w-full");
    expect(bundleBadge.className).toContain("[overflow-wrap:anywhere]");

    const hintCopy = screen.getByText(
      "Click_UnbrokenLongActionIdentifier_https://example.test/very/long/path",
    );
    expect(hintCopy.className).toContain("max-w-full");
    expect(hintCopy.className).toContain("[overflow-wrap:anywhere]");

    const deleteBtn = screen.getByTestId(
      "cua-takeover-hint-delete-h-mobile-long",
    );
    expect(deleteBtn.className).toContain("shrink-0");
    expect(deleteBtn.className).toContain("self-start");
  });

  it("enforces mobile containment classes on capsule strip and tolerates null/malformed capsule payloads under StrictMode", () => {
    const nullResult = render(
      <StrictMode>
        <CuaTakeoverHintCapsuleStrip
          capsule={null as unknown as CuaHumanTakeoverHintCapsule}
          controlsAvailable
        />
      </StrictMode>,
    );
    expect(nullResult.container.firstChild).toBeNull();
    nullResult.unmount();

    const malformedFieldsResult = render(
      <StrictMode>
        <CuaTakeoverHintCapsuleStrip
          capsule={
            {
              capsuleId: 123,
              appName: null,
              summary: null,
              expiresAt: 999999,
              sensitiveSkipped: false,
            } as unknown as CuaHumanTakeoverHintCapsule
          }
          controlsAvailable
        />
      </StrictMode>,
    );
    expect(malformedFieldsResult.container.firstChild).toBeNull();
    malformedFieldsResult.unmount();

    const longAppName =
      "EnterpriseFinancialReportingWorkbench_UnbrokenApplicationDisplayName_2026";
    const longSummary =
      "Switched_FilterDropdown_To_LastQuarter_https://portal.example.test/exports/unbroken-token";
    render(
      <StrictMode>
        <CuaTakeoverHintCapsuleStrip
          capsule={makeCapsule({
            appName: longAppName,
            summary: longSummary,
          })}
          controlsAvailable
        />
      </StrictMode>,
    );

    const capsuleEl = screen.getByTestId("cua-takeover-hint-capsule");
    expect(capsuleEl.className).toContain("min-w-0");
    expect(capsuleEl.className).toContain("max-w-full");
    expect(capsuleEl.className).toContain("overflow-hidden");

    const appEl = screen.getByTestId("cua-takeover-hint-app");
    expect(appEl.className).toContain("min-w-0");
    expect(appEl.className).toContain("max-w-full");
    expect(appEl.className).toContain("truncate");
    expect(appEl.className).not.toContain("shrink-0");
    expect(appEl).toHaveAttribute("title", longAppName);

    const summaryEl = screen.getByTestId("cua-takeover-hint-summary");
    expect(summaryEl.className).toContain("min-w-0");
    expect(summaryEl.className).toContain("max-w-full");
    expect(summaryEl.className).toContain("[overflow-wrap:anywhere]");
  });
});
