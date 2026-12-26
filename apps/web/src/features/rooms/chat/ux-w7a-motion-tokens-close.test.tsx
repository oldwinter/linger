// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as developerModeContext from "@/features/developer-mode/developer-mode-context";
import { OpenKitchenSessionsSection } from "@/features/open-kitchen/open-kitchen-sessions-section";
import { resetOpenKitchenStoreForTests } from "@/features/open-kitchen/open-kitchen-store";
import type {
  OpenKitchenBridgeApi,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  OpenKitchenWindow,
} from "@/features/open-kitchen/open-kitchen-types";
import { OpenKitchenViewportCard } from "@/features/open-kitchen/open-kitchen-viewport";
import type {
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
} from "@/features/teamhub/teamhub-types";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import { MessageRow } from "./message-row";
import { ReplyTelemetryFooter } from "./reply-telemetry-lingerx/reply-telemetry-footer";

const webSrcRoot = path.resolve(import.meta.dirname, "../../..");

function readSource(relPath: string): string {
  return readFileSync(path.join(webSrcRoot, relPath), "utf8");
}

function hasLoneUtf16Surrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function assertUnicodeIntact(value: string): void {
  expect(hasLoneUtf16Surrogate(value)).toBe(false);
  expect(value).not.toContain("\uFFFD");
}

function makeOpenKitchenSession(
  overrides: Partial<OpenKitchenSessionView> = {},
): OpenKitchenSessionView {
  return {
    agentId: "agent-1",
    canTakeOver: true,
    displayUrl: "https://example.org/workspace",
    domain: "example.org",
    frameDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    frameHeight: 800,
    frameSeq: 1,
    frameWidth: 1280,
    interactive: false,
    isolated: true,
    pageTitle: "Workspace Preview",
    roomId: "room-1",
    runRef: "run-1",
    sessionId: "sess-w7a-1",
    state: "browsing",
    stepKind: "browse",
    stepSummary: "Reviewing dashboard",
    updatedAt: "2026-12-26T00:00:00.000Z",
    ...overrides,
  };
}

function makeMockDevMode(
  openTraceTarget: NonNullable<
    ReturnType<typeof developerModeContext.useOptionalDeveloperMode>
  >["openTraceTarget"],
): NonNullable<
  ReturnType<typeof developerModeContext.useOptionalDeveloperMode>
> {
  return {
    activeTab: "traces",
    closeDebugPanel: vi.fn(),
    debugPanelOpen: false,
    error: null,
    openDebugPanel: vi.fn(),
    openDevTools: vi.fn(),
    openTraceTarget,
    recentTraces: [],
    retryLoad: vi.fn(),
    saving: false,
    selectTraceTarget: vi.fn(),
    selectedTrace: null,
    setActiveTab: vi.fn(),
    setCdpEnabled: vi.fn(async () => true),
    setCdpPort: vi.fn(async () => true),
    setEnabled: vi.fn(async () => true),
    state: {
      cdpEnabled: false,
      cdpPort: 9222,
      cdpRuntime: {
        active: false,
        bindState: "inactive",
        host: "127.0.0.1",
        source: "disabled",
      },
      clientId: "test-client",
      devToolsAvailable: false,
      enabled: true,
      isDesktop: false,
      loadStatus: "ready",
      restartRequired: false,
      savedCdpAddress: "127.0.0.1:9222",
    },
  };
}

function makeEmojiMessage(rawMessage: string): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "🚀📌✅🛡️👨‍👩‍👧‍👦 Helper",
      id: "agent-emoji-1",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    created_at: "2026-12-26T00:00:00.000Z",
    id: "msg-emoji-1",
    message_kind: "conversation",
    raw_message: rawMessage,
    room_id: "room-1",
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: "tenant-1",
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetOpenKitchenStoreForTests();
  delete (window as OpenKitchenWindow).lingerDesktop;
});

describe("UX Wave 7A (#2170 finale): motion, Town tokens, non-BMP emoji safety, and tabular-nums", () => {
  it("locks all 8 target files from #2170 section 1 at zero non-skeleton animate-pulse occurrences", () => {
    const section1Targets = [
      "features/rooms/primary-navigation/ambient-status-bar.tsx",
      "features/rooms/action-center/live-center-ui.ts",
      "features/rooms/action-center/live-center-rows.tsx",
      "features/herdr-core/status-pill.tsx",
      "features/herdr-core/lazy-xterm-view.tsx",
      "features/crew/crew-analysis-progress.tsx",
      "features/crew/crew-background-pill.tsx",
      "features/settings/point-chat-settings-page.tsx",
    ] as const;

    expect(section1Targets).toHaveLength(8);
    for (const file of section1Targets) {
      const content = readSource(file);
      expect(
        content,
        `${file} must keep zero non-skeleton animate-pulse occurrences`,
      ).not.toContain("animate-pulse");
    }
  });

  it("migrates Open Kitchen viewport and sessions status/surface regions off hardcoded raw Tailwind colors onto Town semantic tokens", async () => {
    const rawPalettePattern =
      /\b(?:bg|text|border|ring)-(?:zinc|slate|gray|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?\b/u;

    const viewportSource = readSource(
      "features/open-kitchen/open-kitchen-viewport.tsx",
    );
    expect(viewportSource).not.toMatch(rawPalettePattern);
    expect(viewportSource).toContain("bg-app-success");
    expect(viewportSource).toContain("bg-app-warning");
    expect(viewportSource).toContain("text-(--app-status-warning-text)");

    const sessionsSource = readSource(
      "features/open-kitchen/open-kitchen-sessions-section.tsx",
    );
    expect(sessionsSource).not.toMatch(rawPalettePattern);
    expect(sessionsSource).toContain("bg-app-success");

    // Render OpenKitchenViewportCard across browsing, needs_takeover, and airgap_blocked states.
    const { container, rerender } = render(
      <OpenKitchenViewportCard
        airgapEnabled={false}
        session={makeOpenKitchenSession({ state: "browsing" })}
        variant="dock"
      />,
    );
    expect(container.querySelector(".bg-app-success")).not.toBeNull();
    expect(container.querySelector(".bg-emerald-500")).toBeNull();

    rerender(
      <OpenKitchenViewportCard
        airgapEnabled={false}
        session={makeOpenKitchenSession({
          blocker: {
            detectedAt: "2026-12-26T00:00:00.000Z",
            displayUrl: "https://example.org/verify",
            domain: "example.org",
            kind: "captcha",
            reasonCode: "captcha:check",
          },
          state: "needs_takeover",
        })}
        variant="panel"
      />,
    );
    expect(container.querySelector(".bg-app-warning")).not.toBeNull();
    expect(container.querySelector(".bg-amber-500")).toBeNull();

    rerender(
      <OpenKitchenViewportCard
        airgapEnabled
        session={makeOpenKitchenSession({
          frameDataUrl: undefined,
          state: "airgap_blocked",
        })}
        variant="dock"
      />,
    );
    expect(
      screen.getByTestId("open-kitchen-airgap-blocked-card").innerHTML,
    ).not.toContain("bg-amber-500");

    // Render OpenKitchenSessionsSection with an active isolated session badge.
    const snap: OpenKitchenSnapshot = {
      airgapEnabled: false,
      available: true,
      packInstalled: true,
      sessions: [],
      updatedAt: "2026-12-26T00:00:00.000Z",
    };
    const bridge: OpenKitchenBridgeApi = {
      clearAllSessions: vi.fn(async () => ({
        ok: true,
        profileSites: { profileIsolated: true, sites: [] },
      })),
      clearSiteSession: vi.fn(async () => ({
        ok: true,
        profileSites: { profileIsolated: true, sites: [] },
      })),
      getState: vi.fn(async () => snap),
      listProfileSites: vi.fn(async () => ({
        profileIsolated: true,
        sites: [
          {
            activeSession: true,
            cookieCount: 2,
            domain: "example.org",
            origin: "https://example.org",
          },
        ],
      })),
      resumeTakeover: vi.fn(async () => ({ ok: true, snapshot: snap })),
      sendTakeoverInput: vi.fn(async () => ({ ok: true, snapshot: snap })),
      setWatching: vi.fn(async () => ({ ok: true, snapshot: snap })),
      startTakeover: vi.fn(async () => ({ ok: true, snapshot: snap })),
      stopSession: vi.fn(async () => ({ ok: true, snapshot: snap })),
      subscribe: vi.fn((cb) => {
        cb(snap);
        return () => {};
      }),
    };
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };

    const sessionsView = render(<OpenKitchenSessionsSection />);
    expect(await screen.findByText("example.org")).toBeVisible();
    expect(
      sessionsView.container.querySelector(".bg-app-success"),
    ).not.toBeNull();
    expect(sessionsView.container.querySelector(".bg-emerald-500")).toBeNull();
  });

  it("keeps all 3 chat files safe for non-BMP and ZWJ emojis with zero lone surrogates or U+FFFD", async () => {
    const emojiFiles = [
      "features/rooms/chat/room-chat-timeline-section.tsx",
      "features/rooms/chat/message-row.tsx",
      "features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-footer.tsx",
    ] as const;

    for (const file of emojiFiles) {
      const content = readSource(file);
      expect(
        content,
        `${file} must import shared sliceUnicodeCodePoints`,
      ).toContain("@/lib/unicode-slice");
      expect(
        content,
        `${file} must not use raw UTF-16 .slice(0, ...) on message text`,
      ).not.toMatch(/\b(?:text|rawMessage|raw_message|html)\.slice\(/u);
    }

    // Boundary stress test: UTF-16 index 36 and 72 land inside non-BMP / ZWJ clusters.
    const emojiCluster = "🚀📌✅🛡️👨‍👩‍👧‍👦";
    const boundary36 = `${"a".repeat(35)}${emojiCluster} tail`;
    const boundary72 = `${"b".repeat(71)}${emojiCluster} tail`;
    const pureEmoji = emojiCluster.repeat(20);

    for (const candidate of [
      sliceUnicodeCodePoints(boundary36, 36).trim(),
      sliceUnicodeCodePoints(boundary72, 72),
      sliceUnicodeCodePoints(pureEmoji, 36),
      sliceUnicodeCodePoints(pureEmoji, 72),
    ]) {
      assertUnicodeIntact(candidate);
    }
    expect(sliceUnicodeCodePoints(boundary36, 36)).toBe(`${"a".repeat(35)}🚀`);
    expect(sliceUnicodeCodePoints(boundary72, 72)).toBe(`${"b".repeat(71)}🚀`);
    expect(sliceUnicodeCodePoints(`${"c".repeat(67)}${emojiCluster}`, 72)).toBe(
      `${"c".repeat(67)}🚀📌✅🛡️👨‍👩‍👧‍👦`,
    );

    // Behavioral check 1: ReplyTelemetryFooter trace title keeps ZWJ & non-BMP emojis intact.
    const openTraceTarget = vi.fn();
    vi.spyOn(developerModeContext, "useOptionalDeveloperMode").mockReturnValue(
      makeMockDevMode(openTraceTarget),
    );

    const telemetry: TeamHubMessageReplyTelemetry = {
      duration_ms: 1200,
      final: true,
      input_tokens: 120,
      output_tokens: 48,
      total_tokens: 168,
    };
    const traceMessageText = `${"x".repeat(67)}${emojiCluster} trailing summary`;
    const msg = makeEmojiMessage(traceMessageText);

    render(
      <ReplyTelemetryFooter
        message={msg}
        telemetry={telemetry}
        visibility="always"
      />,
    );

    fireEvent.click(screen.getByTestId("reply-telemetry-trigger"));
    fireEvent.click(await screen.findByTestId("reply-telemetry-view-trace"));

    expect(openTraceTarget).toHaveBeenCalledTimes(1);
    const telemetryTraceTitle = String(
      openTraceTarget.mock.calls[0]?.[0]?.title ?? "",
    );
    assertUnicodeIntact(telemetryTraceTitle);
    expect(telemetryTraceTitle).toBe(`${"x".repeat(67)}${emojiCluster}`);

    // Behavioral check 2: MessageRow trace action keeps emojis intact at boundary 72.
    cleanup();
    openTraceTarget.mockClear();

    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <MessageRow
            actorDisplayNames={{}}
            currentActorId="actor-human-1"
            documentMetadata={{}}
            documentTitles={{}}
            message={msg}
            onCardDecision={() => undefined}
            onOpenArtifact={() => undefined}
            onOpenMessageFile={() => undefined}
            onOpenProfile={() => undefined}
            tenantId="tenant-1"
            workspaceAgentIds={new Set<string>()}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const actionsTrigger = screen.getByRole("button", {
      name: /More message actions/i,
    });
    fireEvent.click(actionsTrigger);
    const inspectItem = await screen.findByRole("menuitem", {
      name: /Inspect trace/i,
    });
    fireEvent.click(inspectItem);

    expect(openTraceTarget).toHaveBeenCalledTimes(1);
    const rowTraceTitle = String(
      openTraceTarget.mock.calls[0]?.[0]?.title ?? "",
    );
    assertUnicodeIntact(rowTraceTitle);
    expect(rowTraceTitle).toBe(`${"x".repeat(67)}${emojiCluster}`);
  });

  it("locks tabular-nums across all 8 remaining dynamic metric, countdown, and storage progress files", () => {
    const tabularTargets = [
      "features/work-items/work-item-detail-drawer.tsx",
      "features/wiki-garden-share/shared-wiki-garden-page.tsx",
      "features/vault-recovery/vault-recovery-page.tsx",
      "features/vault-recovery/recovery-timeline-panel.tsx",
      "features/skills/rehearsal/skill-rehearsal.tsx",
      "features/storage-manager-lingerx/storage-overview-header.tsx",
      "features/resource-manager/minimal-resource-view.tsx",
      "features/resource-manager/expert-process-tree.tsx",
    ] as const;

    expect(tabularTargets).toHaveLength(8);
    for (const file of tabularTargets) {
      const content = readSource(file);
      expect(
        content,
        `${file} must apply tabular-nums to dynamic numeric readouts`,
      ).toContain("tabular-nums");
    }

    // Verify specific newly hardened numeric surfaces stay locked.
    const drawerSrc = readSource(
      "features/work-items/work-item-detail-drawer.tsx",
    );
    expect(drawerSrc).toMatch(
      /tabular-nums[\s\S]{0,120}formatWorkItemDate\(item\.created_at/u,
    );
    expect(drawerSrc).toMatch(
      /tabular-nums[\s\S]{0,120}formatWorkItemDate\(item\.updated_at/u,
    );

    const wikiGardenSrc = readSource(
      "features/wiki-garden-share/shared-wiki-garden-page.tsx",
    );
    expect(wikiGardenSrc).toMatch(
      /tabular-nums[\s\S]{0,120}snapshot\.page_count/u,
    );

    const timelineSrc = readSource(
      "features/vault-recovery/recovery-timeline-panel.tsx",
    );
    expect(timelineSrc).toMatch(
      /tabular-nums[\s\S]{0,120}snapshotDiffFilesChanged/u,
    );

    const rehearsalSrc = readSource(
      "features/skills/rehearsal/skill-rehearsal.tsx",
    );
    expect(rehearsalSrc).toMatch(/tabular-nums[\s\S]{0,120}trial\.elapsed_ms/u);
    expect(rehearsalSrc).toMatch(/tabular-nums[\s\S]{0,120}t\(m\.comparing/u);

    const minimalResourceSrc = readSource(
      "features/resource-manager/minimal-resource-view.tsx",
    );
    expect(minimalResourceSrc).toMatch(
      /tabular-nums[\s\S]{0,160}reclaimablePreview/u,
    );
  });
});
