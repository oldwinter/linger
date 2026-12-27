// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRuntimePresentationEventRecord,
  TeamHubSideChatSummary,
  TeamHubVoiceCapture,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import * as clipboard from "@/lib/clipboard";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  clearClosedSideChatStack,
  pushClosedSideChat,
} from "../archive-reopen-lingerx/closed-side-chat-stack";
import { ArtifactContentRenderer } from "../files/artifact-content-renderer";
import { MessageFileItem } from "../files/message-file-item";
import * as mermaidAdapter from "../mermaid-preview-adapter";
import { RoomAvatar } from "../members/room-avatar";
import { RoomChatLoading } from "../room-chat-loading";
import {
  buildFailureDiagnosticPackage,
  FailureDiagnosticsPackageButton,
} from "../runtime-status/failure-diagnostics-package";
import { SideChatStrip } from "../side-chat/side-chat-strip";
import { ComposerSlashMenu } from "./composer-slash-menu";
import { extractFollowupChips } from "./followup-lingerx/followup-extractor";
import {
  INLINE_MERMAID_DEBOUNCE_MS,
  InlineMermaidBlock,
} from "./inline-mermaid-block";
import { MessageMeetingNotes } from "./message-meeting-notes";
import { PinnedMessagesControl } from "./message-pins/pinned-messages-control";
import { RoomEventUpgradeBanner } from "./room-event-upgrade-banner";
import { useRoomChatData } from "./use-room-chat-data";
import { teamHubIdentityQueryKey } from "../room-queries";
import { VoiceCallAudioPopover } from "./voice-mode/voice-call-audio-popover";
import VoiceCallShellCapsule from "./voice-mode/voice-call-shell-capsule";
import { VoiceCallSummaryCard } from "./voice-mode/voice-call-summary-card";
import type { VoiceModeSession } from "./voice-mode/voice-mode-session";
import { RoomChromeProvider } from "../room-connectivity";

const voiceSessionMock = vi.hoisted(() => ({
  exit: vi.fn(),
  session: undefined as VoiceModeSession | undefined,
  setMuted: vi.fn(async () => undefined),
  setSoundOff: vi.fn(),
}));

vi.mock("./voice-mode/voice-mode-session", () => ({
  useOptionalVoiceModeSession: () =>
    voiceSessionMock.session
      ? {
          exit: voiceSessionMock.exit,
          session: voiceSessionMock.session,
          setMuted: voiceSessionMock.setMuted,
          setSoundOff: voiceSessionMock.setSoundOff,
        }
      : undefined,
}));

afterEach(() => {
  cleanup();
  clearClosedSideChatStack();
  resetLanguageForTest();
  voiceSessionMock.session = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human",
      tenant_id: "tenant-1",
    },
    created_at: "2026-12-20T09:00:00Z",
    id: "msg-1",
    message_kind: "conversation",
    raw_message: "Ship the release checklist",
    room_id: "room-1",
    room_seq: 1,
    segments: [],
    tenant_id: "tenant-1",
    ...overrides,
  };
}

function makeDirectRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    created_at: "2026-12-20T08:00:00Z",
    created_by: {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human",
      tenant_id: "tenant-1",
    },
    direct_peer: {
      display_name: "Helper",
      id: "actor-helper",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    direct_peer_active: true,
    id: "room-parent-1",
    kind: "direct",
    name: "Main Chat",
    tenant_id: "tenant-1",
    updated_at: "2026-12-20T09:00:00Z",
    ...overrides,
  };
}

describe("UX Polish Wave 8B — Core Chat P1 & P2 regressions", () => {
  describe("P1-1: Simple Mode RoomChatLoading skeleton width", () => {
    it("applies full width on RoomChatLoading and room-chat-column so skeleton never collapses", () => {
      const { container } = render(
        <div className="app-shell" data-interface="simple">
          <RoomChatLoading />
        </div>,
      );
      const column = container.querySelector(".room-chat-column");
      expect(column).not.toBeNull();
      expect(column).toHaveClass("w-full", "min-w-0");

      const css = readFileSync(
        resolve(import.meta.dirname, "../../../app/room-chat-surface.css"),
        "utf8",
      );
      expect(css).toMatch(
        /\.room-chat-column\s*\{[^}]*container-type:\s*inline-size;[^}]*width:\s*100%;/su,
      );
      expect(css).toMatch(
        /\.app-shell\[data-interface="simple"\]\s+\.room-chat-column\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*52rem;[^}]*margin-inline:\s*auto;/su,
      );
    });
  });

  describe("P1-3: VoiceCallAudioPopover Portal, viewport clamp, Escape yield & focus return", () => {
    it("portals outside overflow-hidden island, clamps to viewport, yields Escape to top-most modal, and restores opener focus", async () => {
      const originalInnerWidth = window.innerWidth;
      const originalInnerHeight = window.innerHeight;
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: 390,
      });
      defineGlobalProperty(window, "innerHeight", {
        configurable: true,
        value: 844,
      });

      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      try {
        render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <div
                  className="overflow-hidden"
                  data-testid="clipped-voice-island"
                >
                  <VoiceCallAudioPopover tenantId="tenant-1" />
                </div>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        const trigger = screen.getByTestId("voice-call-audio-settings-trigger");
        vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(
          new DOMRect(360, 12, 36, 36),
        );

        trigger.focus();
        fireEvent.click(trigger, { detail: 0 });
        const popover = await screen.findByTestId("voice-call-audio-popover");
        expect(popover.contains(document.activeElement)).toBe(true);

        // Rendered via createPortal outside the overflow-hidden voice island.
        expect(
          popover.closest('[data-testid="clipped-voice-island"]'),
        ).toBeNull();
        expect(document.body.contains(popover)).toBe(true);

        // Viewport clamped inside 390px mobile bounds.
        const leftPx = Number.parseFloat(popover.style.left);
        expect(leftPx).toBeGreaterThanOrEqual(8);
        expect(leftPx).toBeLessThanOrEqual(390 - 8);

        // Escape yields when a top-most native <dialog open> is above it.
        const topDialog = document.createElement("dialog");
        topDialog.open = true;
        document.body.appendChild(topDialog);
        try {
          fireEvent.keyDown(document, { key: "Escape" });
          expect(screen.getByTestId("voice-call-audio-popover")).toBeVisible();
        } finally {
          topDialog.remove();
        }

        // Escape closes when top-most and restores focus to opener via microtask.
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.queryByTestId("voice-call-audio-popover")).toBeNull();
        await waitFor(() => expect(trigger).toHaveFocus());

        // Reopen and verify click-outside dismissal.
        fireEvent.click(trigger);
        expect(
          await screen.findByTestId("voice-call-audio-popover"),
        ).toBeVisible();
        fireEvent.pointerDown(document.body);
        expect(screen.queryByTestId("voice-call-audio-popover")).toBeNull();
      } finally {
        defineGlobalProperty(window, "innerWidth", {
          configurable: true,
          value: originalInnerWidth,
        });
        defineGlobalProperty(window, "innerHeight", {
          configurable: true,
          value: originalInnerHeight,
        });
      }
    });
  });

  describe("P1-4: Room switch resets transient modals & upgrade banner state", () => {
    it("resets useRoomChatData forwardMessage and createIssueMessage when roomId changes", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/rooms/{roomId}", ({ params }) =>
        makeDirectRoom({ id: params.roomId! }),
      );
      runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
        items: [],
        page: { has_more: false },
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
        items: [],
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/documents", () => ({
        items: [],
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/skill-manifests",
        () => ({
          items: [],
        }),
      );
      runtime.server.on("GET", "/v0/tenants/{tenantId}/actors", () => ({
        items: [],
      }));

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const staleClose: Array<() => void> = [];
      function Probe() {
        const data = useRoomChatData();
        return (
          <div>
            <output data-testid="probe-room">{data.roomId}</output>
            <output data-testid="probe-forward">
              {data.forwardMessage?.id ?? "none"}
            </output>
            <output data-testid="probe-issue">
              {data.createIssueMessage?.id ?? "none"}
            </output>
            <button
              data-testid="open-modals"
              onClick={() => {
                staleClose.push(() => data.setForwardMessage(null));
                data.setForwardMessage(makeMessage({ id: "fwd-1" }));
                data.setCreateIssueMessage(makeMessage({ id: "issue-1" }));
              }}
              type="button"
            >
              Open
            </button>
            <button
              data-testid="switch-room"
              onClick={() =>
                void data.navigate(
                  data.roomId === "room-1"
                    ? "/t/tenant-1/rooms/room-2/chat"
                    : "/t/tenant-1/rooms/room-1/chat",
                )
              }
              type="button"
            >
              Switch
            </button>
          </div>
        );
      }

      const outletValue = {
        focusPanelMessageId: null,
        lastAppliedRoomSeq: 0,
        messagePresentations: {},
        openPanelTab: vi.fn(),
        openProfile: vi.fn(),
        prefetchPanel: vi.fn(),
        recordMessagePresentation: vi.fn(),
        registerComposerDraftInserter: vi.fn(),
        registerComposerFocuser: vi.fn(),
        status: "connected" as const,
      };

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoomChromeProvider value={outletValue}>
              <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-1/chat"]}>
                <Routes>
                  <Route
                    element={
                      <Suspense fallback={null}>
                        <Probe />
                      </Suspense>
                    }
                    path="/t/:tenantId/rooms/:roomId/chat"
                  />
                </Routes>
              </MemoryRouter>
            </RoomChromeProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByTestId("probe-room")).toHaveTextContent(
        "room-1",
      );
      fireEvent.click(screen.getByTestId("open-modals"));
      expect(screen.getByTestId("probe-forward")).toHaveTextContent("fwd-1");
      expect(screen.getByTestId("probe-issue")).toHaveTextContent("issue-1");

      fireEvent.click(screen.getByTestId("switch-room"));
      await waitFor(() => {
        expect(screen.getByTestId("probe-room")).toHaveTextContent("room-2");
      });
      expect(screen.getByTestId("probe-forward")).toHaveTextContent("none");
      expect(screen.getByTestId("probe-issue")).toHaveTextContent("none");
      fireEvent.click(screen.getByTestId("switch-room"));
      await waitFor(() => {
        expect(screen.getByTestId("probe-room")).toHaveTextContent("room-1");
      });
      expect(screen.getByTestId("probe-forward")).toHaveTextContent("none");
      expect(screen.getByTestId("probe-issue")).toHaveTextContent("none");
      fireEvent.click(screen.getByTestId("open-modals"));
      act(() => staleClose[0]!());
      expect(screen.getByTestId("probe-forward")).toHaveTextContent("fwd-1");
    });

    it("collapses mobile RoomEventUpgradeBanner automatically when roomId changes", async () => {
      const originalMatchMedia = window.matchMedia;
      defineGlobalProperty(window, "matchMedia", {
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          addEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
          matches: query.includes("639px"),
          media: query,
          removeEventListener: vi.fn(),
        })),
      });

      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", ({ params }) => ({
        items: [
          {
            created_at: "2026-12-20T08:00:00Z",
            enabled: true,
            event_upgrade_suggestion: {
              confidence: "high",
              current_interval_seconds: 300,
              reason: "Webhook ready",
              recommended_source: "github",
              source_label: "GitHub",
            },
            id: `routine-${params.roomId}`,
            name: `Sync ${params.roomId}`,
            room_id: params.roomId!,
            schedule: { kind: "interval", every_seconds: 300 },
            tenant_id: "tenant-1",
            updated_at: "2026-12-20T08:00:00Z",
          },
        ],
      }));
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      try {
        const { rerender } = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RoomEventUpgradeBanner
                client={runtime.client}
                roomId="room-1"
                tenantId="tenant-1"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        const expandBtn = await screen.findByTestId(
          "room-event-upgrade-banner-toggle",
        );
        expect(expandBtn).toHaveAttribute("aria-expanded", "false");
        fireEvent.click(expandBtn);
        expect(
          screen.getByTestId("room-event-upgrade-banner-toggle"),
        ).toHaveAttribute("aria-expanded", "true");

        rerender(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RoomEventUpgradeBanner
                client={runtime.client}
                roomId="room-2"
                tenantId="tenant-1"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        await waitFor(() => {
          expect(
            screen.getByTestId("room-event-upgrade-banner-toggle"),
          ).toHaveAttribute("aria-expanded", "false");
        });
        rerender(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <RoomEventUpgradeBanner
                client={runtime.client}
                roomId="room-1"
                tenantId="tenant-1"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );
        expect(
          await screen.findByTestId("room-event-upgrade-banner-toggle"),
        ).toHaveAttribute("aria-expanded", "false");
      } finally {
        defineGlobalProperty(window, "matchMedia", {
          configurable: true,
          value: originalMatchMedia,
        });
      }
    });
  });

  describe("P1-5: Attachment card hover chevron semantic tokens", () => {
    it("uses semantic card surface and border tokens instead of hardcoded bg-white/95", () => {
      const { container } = render(
        <MessageFileItem
          detail="2 KB"
          mediaType="application/pdf"
          name="spec.pdf"
          onOpen={vi.fn()}
        />,
      );
      const chevronWrap = container.querySelector(
        ".card-file-float-actions > span",
      );
      expect(chevronWrap).not.toBeNull();
      expect(chevronWrap).toHaveClass(
        "bg-card/95",
        "text-app-ink",
        "border",
        "border-border",
      );
      expect(chevronWrap?.className).not.toContain("bg-white");
    });
  });

  describe("P1-6: MermaidPreview recovery & ImagePreview zoom reset", () => {
    it("recovers MermaidPreview after error on source change and guards stale async renders", async () => {
      let resolveStale!: (svg: string) => void;
      vi.spyOn(mermaidAdapter, "renderMermaidSvg")
        .mockRejectedValueOnce(new Error("Bad syntax"))
        .mockImplementationOnce(
          () =>
            new Promise<string>((resolve) => {
              resolveStale = resolve;
            }),
        )
        .mockResolvedValueOnce(
          '<svg viewBox="0 0 80 40"><rect data-version="newest" width="80" height="40" /></svg>',
        );

      const { rerender } = render(
        <ArtifactContentRenderer
          filename="flow.mmd"
          kind="mermaid"
          textContent="broken %%"
        />,
      );

      expect(await screen.findByText("Bad syntax")).toBeVisible();

      // Switch to second diagram (slow) then immediately to third diagram (fast).
      rerender(
        <ArtifactContentRenderer
          filename="flow.mmd"
          kind="mermaid"
          textContent="graph TD\nA-->B"
        />,
      );
      // Error is cleared immediately without staying stuck.
      expect(screen.queryByText("Bad syntax")).toBeNull();

      rerender(
        <ArtifactContentRenderer
          filename="flow.mmd"
          kind="mermaid"
          textContent="graph TD\nA-->C"
        />,
      );

      await waitFor(() => {
        const iframe = screen.getByTitle("Preview flow.mmd");
        expect(iframe.getAttribute("srcdoc")).toContain(
          'data-version="newest"',
        );
      });

      // Resolving the older stale render must NOT overwrite the newer diagram.
      await act(async () => {
        resolveStale(
          '<svg viewBox="0 0 80 40"><rect data-version="stale" width="80" height="40" /></svg>',
        );
      });
      const iframe = screen.getByTitle("Preview flow.mmd");
      expect(iframe.getAttribute("srcdoc")).toContain('data-version="newest"');
      expect(iframe.getAttribute("srcdoc")).not.toContain(
        'data-version="stale"',
      );
    });

    it("resets ImagePreview zoom to 100% when switching images", () => {
      const { rerender } = render(
        <ArtifactContentRenderer
          filename="first.png"
          kind="image"
          objectUrl="blob:first"
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Zoom image in" }));
      expect(
        screen.getByRole("button", { name: "Reset image zoom" }),
      ).toHaveTextContent("110%");

      rerender(
        <ArtifactContentRenderer
          filename="second.png"
          kind="image"
          objectUrl="blob:second"
        />,
      );
      expect(
        screen.getByRole("button", { name: "Reset image zoom" }),
      ).toHaveTextContent("100%");
    });
  });

  describe("P1-7: FailureDiagnosticsPackage zh-CN localization & semantic tokens", () => {
    it("localizes diagnostic timeline, summaries, and uses semantic surface tokens in zh-CN", async () => {
      await setLanguage("zh-CN");
      const records: TeamHubRuntimePresentationEventRecord[] = [
        {
          event: { type: "status.changed", status: "working" },
          event_ordinal: "1",
          segment_id: "seg-1",
        },
        {
          event: {
            activity_id: "tool-1",
            kind: "tool",
            title: "Read config",
            type: "activity.started",
          },
          event_ordinal: "2",
          segment_id: "seg-1",
        },
      ];

      const pkg = buildFailureDiagnosticPackage(records, {
        failure: { code: "interrupted", detail: "timeout" },
        runId: "run-42",
      });
      expect(pkg.unknowns.some((line) => /[\u4e00-\u9fff]/u.test(line))).toBe(
        true,
      );
      expect(pkg.next_steps[0]).toMatch(/[\u4e00-\u9fff]/u);

      render(
        <FailureDiagnosticsPackageButton
          metadata={{
            failure: { code: "interrupted", detail: "timeout" },
            runId: "run-42",
          }}
          records={records}
        />,
      );

      fireEvent.click(screen.getByTestId("open-failure-diagnostics-package"));
      const summary = screen.getByTestId("failure-diagnostics-summary");
      expect(summary.textContent).not.toContain("Unknown from recorded events");
      expect(summary.textContent).not.toContain("unfinished operation(s)");
      expect(summary.textContent).toMatch(/[\u4e00-\u9fff]/u);

      const preview = screen.getByTestId("failure-diagnostics-preview");
      expect(preview).toHaveClass("bg-app-surface-soft", "text-foreground");
      expect(preview.className).not.toContain("bg-slate-950");
      expect(preview.className).not.toContain("text-slate-100");
    });
  });

  describe("P2-1a + #2167/#2168: SideChatStrip consolidation", () => {
    function renderStrip({
      currentRoom = makeDirectRoom(),
      parentRoomKind = "direct",
      sideChats,
    }: {
      currentRoom?: TeamHubRoom;
      parentRoomKind?: "direct" | "group";
      sideChats: TeamHubSideChatSummary[];
    }) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
        items: sideChats,
      }));
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      queryClient.setQueryData(teamHubIdentityQueryKey, {
        account: { id: "acct-w8b" },
      });
      return render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={[`/t/tenant-1/rooms/${currentRoom.id}/chat`]}
            >
              <Routes>
                <Route
                  element={
                    <SideChatStrip
                      canCreate
                      creating={false}
                      currentRoom={currentRoom}
                      directRoomId="room-parent-1"
                      mainChatLabel="Main Chat"
                      onCreateSideChat={vi.fn()}
                      parentRoomKind={parentRoomKind}
                      runningRoomIds={[]}
                      tenantId="tenant-1"
                    />
                  }
                  path="/t/:tenantId/rooms/:roomId/chat"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
    }

    it("collapses empty strip when activeItems=0 & closedStack=0, but preserves N2 reopen strip when closedStack>0", async () => {
      const { unmount } = renderStrip({
        parentRoomKind: "group",
        sideChats: [],
      });
      await waitFor(() => {
        expect(screen.queryByTestId("side-chat-strip")).not.toBeInTheDocument();
      });
      unmount();

      // Seed N2 closed stack: strip stays mounted so Reopen action remains accessible.
      pushClosedSideChat(
        {
          accountId: "acct-w8b",
          parentRoomId: "room-parent-1",
          tenantId: "tenant-1",
        },
        { sideChatId: "sc-closed-1", title: "Closed Analysis" },
      );

      renderStrip({
        parentRoomKind: "direct",
        sideChats: [],
      });
      expect(await screen.findByTestId("side-chat-strip")).toBeVisible();
      expect(
        screen.getByTestId("side-chat-strip-overflow-trigger"),
      ).toBeVisible();
    });

    it("adds target-scoped aria-labels (#2168) and restricts data-voice-risk='never' strictly to destructive controls (#2167)", async () => {
      const activeSideChat: TeamHubSideChatSummary = {
        created_at: "2026-12-20T08:00:00Z",
        id: "sc-active",
        run_state: "idle",
        side_chat_kind: "standard",
        side_chat_of_room_id: "room-parent-1",
        tenant_id: "tenant-1",
        title: "API Audit",
        unread_message_count: 0,
        updated_at: "2026-12-20T09:00:00Z",
      };
      const archivedSideChat: TeamHubSideChatSummary = {
        archived_at: "2026-12-20T08:30:00Z",
        created_at: "2026-12-20T07:00:00Z",
        id: "sc-archived",
        run_state: "idle",
        side_chat_kind: "standard",
        side_chat_of_room_id: "room-parent-1",
        tenant_id: "tenant-1",
        title: "Old Thread",
        unread_message_count: 0,
        updated_at: "2026-12-20T08:30:00Z",
      };

      renderStrip({
        currentRoom: makeDirectRoom({
          id: "sc-active",
          name: "API Audit",
          side_chat_of_room_id: "room-parent-1",
        }),
        sideChats: [activeSideChat, archivedSideChat],
      });

      const archivedToggle = await screen.findByTestId(
        "side-chat-archived-toggle",
      );
      // Pure expand toggle & pure tab-switch controls must NOT be marked data-voice-risk="never".
      expect(archivedToggle).not.toHaveAttribute("data-voice-risk");
      expect(screen.getByTestId("side-chat-tab-sc-active")).not.toHaveAttribute(
        "data-voice-risk",
      );

      // Destructive archive/close buttons ARE marked data-voice-risk="never" and target-scoped.
      const archiveBtn = screen.getByTestId("side-chat-archive-button");
      expect(archiveBtn).toHaveAttribute("data-voice-risk", "never");
      expect(archiveBtn).toHaveAttribute("aria-label", "Archive API Audit");
      expect(screen.getByTestId("side-chat-rename-button")).toHaveAttribute(
        "aria-label",
        "Rename API Audit",
      );
      expect(screen.getByTestId("side-chat-recap-button")).toHaveAttribute(
        "aria-label",
        "Recap API Audit",
      );
      expect(
        screen.getByTestId("side-chat-tab-close-sc-active"),
      ).toHaveAttribute("data-voice-risk", "never");

      // Repeated archived restore buttons have target-scoped aria-label without destructive voice-risk.
      fireEvent.click(archivedToggle);
      const restoreBtn = screen.getByRole("button", {
        name: "Restore Old Thread",
      });
      expect(restoreBtn).toBeVisible();
      expect(restoreBtn).not.toHaveAttribute("data-voice-risk");
    });
  });

  describe("P2-1b: RoomAvatar 2-member diagonal collage & deterministic ordering", () => {
    it("renders identical deterministic diagonal square collage regardless of member input order", () => {
      const alpha = {
        display_name: "Alpha",
        id: "actor-a",
        kind: "human" as const,
      };
      const beta = {
        display_name: "Beta",
        id: "actor-b",
        kind: "agent" as const,
      };

      const first = render(<RoomAvatar members={[beta, alpha]} />);
      const firstLabels = [
        ...first.container.querySelectorAll(".room-avatar-tile [aria-label]"),
      ].map((node) => node.getAttribute("aria-label"));
      const firstPositions = [
        ...first.container.querySelectorAll(".room-avatar-tile"),
      ].map((node) => node.getAttribute("data-position"));
      expect(first.container.querySelector(".room-avatar")).toHaveAttribute(
        "data-mosaic",
        "diagonal",
      );
      first.unmount();

      const second = render(<RoomAvatar members={[alpha, beta]} />);
      const secondLabels = [
        ...second.container.querySelectorAll(".room-avatar-tile [aria-label]"),
      ].map((node) => node.getAttribute("aria-label"));
      const secondPositions = [
        ...second.container.querySelectorAll(".room-avatar-tile"),
      ].map((node) => node.getAttribute("data-position"));

      expect(firstLabels).toEqual(["Alpha avatar", "Beta avatar"]);
      expect(secondLabels).toEqual(firstLabels);
      expect(firstPositions).toEqual(["tl", "br"]);
      expect(secondPositions).toEqual(["tl", "br"]);
    });
  });

  describe("P2-2: Narrow-screen composer popovers & 390px mobile action bar rules", () => {
    it("clamps ComposerSlashMenu width to container & calc(100vw-2rem) bounds", () => {
      const { container } = render(
        <ComposerSlashMenu
          activeIndex={0}
          availableSources={["all"]}
          items={[
            {
              command: {
                command: "/btw",
                description: "Open a quick side cabin",
                id: "btw",
                onSelect: vi.fn(),
                title: "Side cabin",
              },
              kind: "command",
            },
          ]}
          listId="slash-list"
          onSelectCommand={vi.fn()}
          onSelectSkill={vi.fn()}
          onSelectionChange={vi.fn()}
          onSourceFilterChange={vi.fn()}
          skillQuery={null}
          sourceFilter="all"
          templateTarget={null}
          tokenMap={new Map()}
        />,
      );
      const menu = container.querySelector('[data-composer-slash-menu="true"]');
      expect(menu).not.toBeNull();
      expect(menu?.className).toContain("calc(100vw-2rem)");
      expect(menu?.className).toContain("max-w-full");

      const css = readFileSync(
        resolve(import.meta.dirname, "../../../app/room-chat-surface.css"),
        "utf8",
      );
      expect(css).toContain("@media (max-width: 430px)");
      expect(css).toContain("flex-wrap: wrap;");
    });
  });

  describe("P2-3: InlineMermaidBlock zero-flicker streaming updates", () => {
    it("keeps previous valid SVG visible while streaming updates re-render without loading flash", async () => {
      vi.useFakeTimers();
      let resolveSecond!: (svg: string) => void;
      vi.spyOn(mermaidAdapter, "renderMermaidSvg")
        .mockResolvedValueOnce(
          '<svg viewBox="0 0 100 40"><rect data-step="1" width="100" height="40" /></svg>',
        )
        .mockImplementationOnce(
          () =>
            new Promise<string>((resolve) => {
              resolveSecond = resolve;
            }),
        );

      const { container, rerender } = render(
        <InlineMermaidBlock
          code={"graph TD\n  A-->B"}
          copied={false}
          copyLabel="Copy"
          lineCount={2}
          onCopy={vi.fn()}
        />,
      );

      await act(async () => {
        vi.advanceTimersByTime(INLINE_MERMAID_DEBOUNCE_MS + 10);
      });
      expect(container.querySelector('[data-step="1"]')).not.toBeNull();

      // Stream next token into Mermaid source.
      rerender(
        <InlineMermaidBlock
          code={"graph TD\n  A-->B\n  B-->C"}
          copied={false}
          copyLabel="Copy"
          lineCount={3}
          onCopy={vi.fn()}
        />,
      );

      // Previous SVG stays visible and NO loading flicker banner appears.
      expect(container.querySelector('[data-step="1"]')).not.toBeNull();
      expect(container.querySelector(".message-mermaid-loading")).toBeNull();
      expect(
        container.querySelector(".message-mermaid-canvas"),
      ).not.toHaveClass("hidden");

      await act(async () => {
        vi.advanceTimersByTime(INLINE_MERMAID_DEBOUNCE_MS + 10);
      });
      await act(async () => {
        resolveSecond(
          '<svg viewBox="0 0 100 60"><rect data-step="2" width="100" height="60" /></svg>',
        );
      });
      expect(container.querySelector('[data-step="2"]')).not.toBeNull();
    });
  });

  describe("P2-4 + #2168: PinnedMessagesControl auto-close on room switch & target-scoped labels", () => {
    it("closes expanded panel on roomId switch and labels repeated row buttons with pin preview", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/rooms/{roomId}/pins", ({ params }) => ({
        items: [
          {
            message: makeMessage({
              id: `msg-${params.roomId}`,
              raw_message: `Pinned note for ${params.roomId}`,
              room_id: params.roomId!,
            }),
            pinned_at: "2026-12-20T09:00:00Z",
            pinned_by_actor_id: "actor-alice",
          },
        ],
      }));
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const view = (roomId: string) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <PinnedMessagesControl
                onJump={vi.fn()}
                roomId={roomId}
                roomName="Core Chat"
                tenantId="tenant-1"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );

      const { rerender } = render(view("room-1"));
      fireEvent.click(screen.getByRole("button", { name: "Pinned messages" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Pinned messages",
      });
      expect(
        await within(dialog).findByRole("button", {
          name: "Go to message: Pinned note for room-1",
        }),
      ).toBeVisible();
      expect(
        within(dialog).getByRole("button", {
          name: "Unpin: Pinned note for room-1",
        }),
      ).toHaveAttribute("data-voice-risk", "never");

      // Switching rooms immediately closes the expanded panel.
      rerender(view("room-2"));
      expect(
        screen.queryByRole("dialog", { name: "Pinned messages" }),
      ).toBeNull();
      rerender(view("room-1"));
      expect(
        screen.queryByRole("dialog", { name: "Pinned messages" }),
      ).toBeNull();
    });
  });

  describe("P2-5: followup-extractor tightening, clipboard & unmount safety, localized fallback", () => {
    it("rejects status recap summaries and bare URL lists while preserving real action follow-ups", () => {
      const statusRecapBadges = [
        "Release summary:",
        "",
        "1. \u2705 Migrated surface tokens to Town palette",
        "2. \u2705 Verified dark and OLED contrast ratios",
        "3. \u2705 Captured before/after screenshots",
      ].join("\n");
      expect(extractFollowupChips(statusRecapBadges)).toEqual([]);

      const statusRecapKeyValue = [
        "Verification progress:",
        "",
        "1. **Build**: 16/16 checks passing",
        "2. **Bundle**: 54.2 kB Br under budget",
        "3. **Tests**: 48/48 green",
      ].join("\n");
      expect(extractFollowupChips(statusRecapKeyValue)).toEqual([]);

      const bracketTagRecap = [
        "Summary:",
        "",
        "1. [DONE] Updated room-chat-surface.css",
        "2. [DONE] Added regression suite",
      ].join("\n");
      expect(extractFollowupChips(bracketTagRecap)).toEqual([]);

      const bareUrlList = [
        "Reference links:",
        "",
        "1. https://github.com/oldwinter/linger/issues/2162",
        "2. https://github.com/oldwinter/linger/pull/2257",
        "3. [https://docs.example.com/guide](https://docs.example.com/guide)",
      ].join("\n");
      expect(extractFollowupChips(bareUrlList)).toEqual([]);

      const numberedProse = [
        "Here is what we can tackle next:",
        "",
        "1. Run the typecheck and lint gates",
        "2. Verify mobile 390px screenshot contrast",
        "3. Open the pull request for gate review",
      ].join("\n");
      expect(extractFollowupChips(numberedProse)).toEqual([]);

      const explicitChecklist = [
        "Next steps:",
        "",
        "- [ ] Run typecheck and lint",
        "- [ ] Verify mobile 390px layout",
        "- [ ] Open pull request",
      ].join("\n");
      expect(
        extractFollowupChips(explicitChecklist).map((c) => c.label),
      ).toEqual([
        "Run typecheck and lint",
        "Verify mobile 390px layout",
        "Open pull request",
      ]);
    });

    it("handles VoiceCallSummaryCard clipboard rejection gracefully and cleans up timer on unmount", async () => {
      vi.useFakeTimers();
      const copySpy = vi
        .spyOn(clipboard, "writeClipboardText")
        .mockRejectedValueOnce(new Error("Clipboard denied"))
        .mockResolvedValueOnce(undefined);

      const { unmount } = render(
        <MemoryRouter>
          <VoiceCallSummaryCard
            summary={{
              actionItems: [],
              assistantName: "Another Me",
              callId: "call-1",
              durationMs: 65_000,
              endedAt: "2026-12-20T09:05:00Z",
              mode: "live",
              roomId: "room-1",
              roomName: "Another Me",
              startedAt: "2026-12-20T09:04:00Z",
              tenantId: "tenant-1",
              transcript: [
                {
                  id: "t-1",
                  speaker: "user",
                  speakerName: "You",
                  text: "Hello",
                  timestampMs: 1_000,
                },
              ],
            }}
          />
        </MemoryRouter>,
      );

      const copyBtn = screen.getByTestId("voice-call-copy-transcript");
      fireEvent.click(copyBtn);
      await act(async () => {
        await Promise.resolve();
      });
      expect(copySpy).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Could not copy transcript. Try again.",
      );

      // Second click succeeds, schedules 2s reset timer, and unmount clears it cleanly.
      fireEvent.click(copyBtn);
      await act(async () => {
        await Promise.resolve();
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("handles MessageMeetingNotes export failure with alert and cleans up timer on unmount", async () => {
      const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
      const runtime = createTestTeamHubRuntime();
      const readyCapture: TeamHubVoiceCapture = {
        created_at: "2026-12-20T08:00:00Z",
        gap_count: 0,
        gap_duration_ms: 0,
        id: "cap-1",
        quick_notes: {
          sections: [{ bullets: ["Ship patch"], heading: "Actions" }],
          state: "ready",
          title: "Standup",
        },
        requested_start_offset_ms: 0,
        room_id: "room-1",
        status: "finalized",
        updated_at: "2026-12-20T08:15:00Z",
        voice_session_id: "vs-1",
      };
      runtime.server.on(
        "GET",
        "/v0/voice-captures/{captureSessionId}",
        () => readyCapture,
      );
      runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
        items: [],
      }));
      vi.spyOn(runtime.client, "uploadPersonalWikiDocument").mockRejectedValue(
        new Error("Upload failed"),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const { unmount } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <MessageMeetingNotes
                segment={{
                  capture_id: "cap-1",
                  content: "Summary",
                  type: "meeting_notes",
                }}
                tenantId="tenant-1"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const createBtn = await screen.findByTestId(
        "quick-notes-create-live-page",
      );
      fireEvent.click(createBtn);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not create Live Page right now.",
      );
      clearTimeoutSpy.mockClear();
      unmount();
      expect(clearTimeoutSpy).toHaveBeenCalled();
    });

    it("uses localized fallback label in VoiceCallShellCapsule when roomName and recipient are absent", async () => {
      await setLanguage("zh-CN");
      voiceSessionMock.session = {
        closing: false,
        entered: true,
        muted: false,
        prefix: { body: "", documentReferences: [], mentions: [] },
        replySoundOff: false,
        sourceId: "call-1",
        startedAt: "2026-12-20T09:00:00Z",
        state: {
          flushing: false,
          microphoneActive: true,
          sending: false,
          status: "listening",
          text: "",
        },
        target: {
          accountId: "acct-w8b",
          roomId: "room-1",
          roomName: "",
          tenantId: "tenant-1",
        },
      };

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-2/chat"]}>
            <VoiceCallShellCapsule />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      expect(screen.getByTestId("voice-call-shell-capsule")).toHaveTextContent(
        "Another Me",
      );
    });
  });
});
