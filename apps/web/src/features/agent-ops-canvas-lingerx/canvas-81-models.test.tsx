import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { lazy, useEffect, type ComponentProps } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setFigureOverride } from "@/features/agent-tower-lingerx/preferences";
import { createTurntable } from "@/features/agent-tower-lingerx/pocket/album/turntable";
import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import { LiveStudioPage } from "@/features/live-studio/live-studio-page";
import type { StudioApprovalDrawer } from "@/features/live-studio/studio-approval-drawer";
import {
  buildCanvasHash,
  createStudioSelectionStore,
  parseStudioHash,
} from "@/features/live-studio/studio-hash";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  figureNumberForId,
  findNodeIdForStudioSelection,
  resolveCanvasAgentFigure,
} from "./canvas-figure-sync";
import { CanvasTurntableBoundary } from "./canvas-turntable-shell";
import CanvasTurntableStage from "./canvas-turntable-stage";
import type { OpsCanvasSnapshotResponse } from "./ops-canvas-types";
import OpsCanvasView from "./ops-canvas-view";

interface MockTurntableRecord {
  readonly id: number;
  readonly showCalls: Array<{ readonly id: string; readonly yaw: number }>;
  readonly rotateCalls: number[];
  disposed: boolean;
}

const mockTurntables: MockTurntableRecord[] = [];

vi.mock("@/features/agent-tower-lingerx/pocket/album/turntable", () => ({
  createTurntable: vi.fn((_canvas: HTMLCanvasElement, _onLost: () => void) => {
    const rec: MockTurntableRecord = {
      disposed: false,
      id: mockTurntables.length + 1,
      rotateCalls: [],
      showCalls: [],
    };
    mockTurntables.push(rec);
    return {
      clear: vi.fn(),
      dispose: vi.fn(() => {
        rec.disposed = true;
      }),
      rotate: vi.fn((yaw: number) => {
        rec.rotateCalls.push(yaw);
      }),
      show: vi.fn(async (id: string, yaw: number) => {
        rec.showCalls.push({ id, yaw });
      }),
    };
  }),
}));

vi.mock("@/features/agent-tower-lingerx/stage-controller", () => ({
  AgentTowerStageController: class {
    bind = vi.fn();
    dispose = vi.fn();
    highlight = vi.fn();
    interact = vi.fn();
    preview = vi.fn();
    reset = vi.fn();
    treat = vi.fn();
    updateScene = vi.fn();
  },
  nextApprovalKey: () => false,
}));

function makeAgentCanvasSnapshot(
  overrides: Partial<OpsCanvasSnapshotResponse> = {},
): OpsCanvasSnapshotResponse {
  return {
    conflicts: [],
    edges: [
      {
        fromNodeId: "room:room-design",
        id: "e-room-lyra",
        kind: "contains",
        toNodeId: "agent:agent-lyra",
      },
      {
        fromNodeId: "room:room-launch",
        id: "e-room-echo",
        kind: "contains",
        toNodeId: "agent:agent-echo",
      },
    ],
    generatedAt: "2027-01-01T10:00:00Z",
    handoffWires: [],
    layout: {
      groups: [],
      nodes: {
        "agent:agent-echo": { height: 156, width: 300, x: 400, y: 240 },
        "agent:agent-lyra": { height: 156, width: 300, x: 400, y: 20 },
        "room:room-design": { height: 144, width: 300, x: 20, y: 20 },
        "room:room-launch": { height: 144, width: 300, x: 20, y: 240 },
      },
      updatedAt: "2027-01-01T10:00:00Z",
      version: 1,
      viewMode: "topology",
      viewport: { x: 40, y: 40, zoom: 1 },
    },
    nodes: [
      {
        blockedBy: [],
        id: "room:room-design",
        kind: "room",
        roomId: "room-design",
        status: "working",
        summary: "Active studio room",
        title: "Design Studio",
        triggers: [],
        updatedAt: "2027-01-01T10:00:00Z",
      },
      {
        blockedBy: [],
        id: "room:room-launch",
        kind: "room",
        roomId: "room-launch",
        status: "waiting",
        summary: "Launch coordination room",
        title: "Launch Desk",
        triggers: [],
        updatedAt: "2027-01-01T10:00:00Z",
      },
      {
        agentId: "agent-lyra",
        blockedBy: [],
        id: "agent:agent-lyra",
        kind: "agent",
        roomId: "room-design",
        status: "working",
        summary: "Curating showcase cards",
        title: "Lyra",
        triggers: [],
        updatedAt: "2027-01-01T10:00:00Z",
      },
      {
        agentId: "agent-echo",
        blockedBy: [],
        id: "agent:agent-echo",
        kind: "agent",
        roomId: "room-launch",
        status: "waiting",
        summary: "Preparing morning digest",
        title: "Echo",
        triggers: [],
        updatedAt: "2027-01-01T10:00:00Z",
      },
    ],
    queueRules: [],
    revision: "rev_81_001",
    zones: [],
    ...overrides,
  };
}

function StubApprovalDrawer({
  onClose,
}: ComponentProps<typeof StudioApprovalDrawer>) {
  return (
    <div data-testid="stub-approval-drawer" role="dialog">
      <button onClick={onClose} type="button">
        Close
      </button>
    </div>
  );
}

function LocationProbe({ onChange }: { onChange: (hash: string) => void }) {
  const location = useLocation();
  useEffect(() => {
    onChange(location.hash);
  }, [location.hash, onChange]);
  return null;
}

function setupRuntime(
  snapshotOverrides: Partial<OpsCanvasSnapshotResponse> = {},
) {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const now = "2027-01-01T10:00:00Z";
  runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
    makeAgentCanvasSnapshot(snapshotOverrides),
  );
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: [
      {
        actor: {
          created_at: now,
          display_name: "Lyra",
          handle: "@lyra",
          id: "agent-lyra",
          kind: "agent",
          tenant_id: tenantId,
        },
        agent_management_id: "mgmt-lyra",
        agent_type: "general",
        availability: {
          active_task_count: 1,
          label: "Online",
          status: "online",
        },
        avatar_key: "figure:band_06:C5AFDC",
        configuration_revision: 1,
        created_at: now,
        created_by: {
          display_name: "Owner",
          id: "human-1",
          kind: "human",
          tenant_id: tenantId,
        },
        description: "Design lead",
        direct_room_id: "room-design",
        runtime: { placement: { runtime_type: "claude" } },
        skill_bindings: [],
        status: "active",
        updated_at: now,
        visibility_scope: "sponsor",
      },
      {
        actor: {
          created_at: now,
          display_name: "Echo",
          handle: "@echo",
          id: "agent-echo",
          kind: "agent",
          tenant_id: tenantId,
        },
        agent_management_id: "mgmt-echo",
        agent_type: "general",
        availability: {
          active_task_count: 0,
          label: "Online",
          status: "online",
        },
        avatar_key: "",
        configuration_revision: 1,
        created_at: now,
        created_by: {
          display_name: "Owner",
          id: "human-1",
          kind: "human",
          tenant_id: tenantId,
        },
        description: "Digest assistant",
        direct_room_id: "room-launch",
        runtime: { placement: { runtime_type: "codex" } },
        skill_bindings: [],
        status: "active",
        updated_at: now,
        visibility_scope: "sponsor",
      },
    ],
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
    items: [
      {
        created_at: now,
        id: "room-design",
        kind: "room",
        member_preview: [
          { display_name: "Lyra", id: "agent-lyra", kind: "agent" },
        ],
        name: "Design Studio",
        tenant_id: tenantId,
        updated_at: now,
        visibility: "private",
      },
      {
        created_at: now,
        id: "room-launch",
        kind: "room",
        member_preview: [
          { display_name: "Echo", id: "agent-echo", kind: "agent" },
        ],
        name: "Launch Desk",
        tenant_id: tenantId,
        updated_at: now,
        visibility: "private",
      },
    ],
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
    agents: [
      {
        actor_id: "agent-lyra",
        avatar_key: "figure:band_06:C5AFDC",
        compacting: false,
        display_name: "Lyra",
        error_streak: 0,
        room_id: "room-design",
        state: "working",
        updated_at: now,
      },
      {
        actor_id: "agent-echo",
        avatar_key: "",
        compacting: false,
        display_name: "Echo",
        error_streak: 0,
        room_id: "room-launch",
        state: "idle",
        updated_at: now,
      },
    ],
    generated_at: now,
    handoff_edges: [],
    studio_lighting: "day",
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
    events: [],
    generated_at: now,
    redacted: true,
    summary: {
      active_duration_sec: 0,
      approvals_pending: 0,
      completed_count: 0,
      errors_count: 0,
      waiting_quota_count: 0,
    },
    window_hours: 12,
  }));
  return { runtime, tenantId };
}

function mockBrowserApis(options?: { reducedMotion?: boolean }) {
  const reducedMotion = Boolean(options?.reducedMotion);
  defineGlobalProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
  defineGlobalProperty(window, "WebGL2RenderingContext", {
    configurable: true,
    value: function MockWebGL2RenderingContext() {},
  });
}

describe("2D Ops Canvas 81 Music Minis, Lazy Single-WebGL2 Turntable & 3D<->Canvas Handoff", () => {
  beforeEach(() => {
    mockTurntables.length = 0;
    vi.clearAllMocks();
    clearLocalAuthenticatedStorage();
    window.localStorage.removeItem("linger.agent-avatar-keys");
    mockBrowserApis({ reducedMotion: false });
  });

  afterEach(() => {
    clearLocalAuthenticatedStorage();
    window.localStorage.removeItem("linger.agent-avatar-keys");
    vi.restoreAllMocks();
  });

  it("resolves canonical 81 figures identically to 3D Tower and maintains strict zero static 3D imports", () => {
    expect(figureNumberForId("band_01")).toEqual({
      family: "band",
      index: 1,
      number: "01",
    });
    expect(figureNumberForId("beat_12")).toEqual({
      family: "beat",
      index: 39,
      number: "39",
    });
    expect(figureNumberForId("note_27")).toEqual({
      family: "note",
      index: 81,
      number: "81",
    });

    const serverResolved = resolveCanvasAgentFigure({
      actorId: "agent-lyra",
      avatarKey: "figure:band_06:C5AFDC",
      name: "Lyra",
      overrides: {},
    });
    expect(serverResolved?.figure).toBe("band_06");
    expect(serverResolved?.number).toBe("06");
    expect(serverResolved?.hasOverride).toBe(false);

    const overridden = resolveCanvasAgentFigure({
      actorId: "agent-lyra",
      avatarKey: "figure:band_06:C5AFDC",
      name: "Lyra",
      overrides: { "agent-lyra": "note_14" },
    });
    expect(overridden?.figure).toBe("note_14");
    expect(overridden?.number).toBe("68");
    expect(overridden?.hasOverride).toBe(true);

    const photoUnoverridden = resolveCanvasAgentFigure({
      actorId: "agent-photo",
      avatarKey: "image:AABBCC",
      name: "Photo Agent",
      overrides: {},
    });
    expect(photoUnoverridden).toBeUndefined();

    const photoOverridden = resolveCanvasAgentFigure({
      actorId: "agent-photo",
      avatarKey: "image:AABBCC",
      name: "Photo Agent",
      overrides: { "agent-photo": "note_03" },
    });
    expect(photoOverridden?.figure).toBe("note_03");
    expect(photoOverridden?.hasOverride).toBe(true);

    expect(
      buildCanvasHash({ actorId: "agent-lyra", roomId: "room-design" }),
    ).toBe("#canvas?actor=agent-lyra&room=room-design");
    expect(
      parseStudioHash("#canvas?actor=agent-lyra&room=room-design"),
    ).toEqual({
      hasSelectionParams: true,
      rawView: "#canvas",
      selection: { actorId: "agent-lyra", roomId: "room-design" },
      view: "#canvas",
    });
    expect(
      findNodeIdForStudioSelection(makeAgentCanvasSnapshot().nodes, {
        actorId: "agent-lyra",
        roomId: "room-design",
      }),
    ).toBe("agent:agent-lyra");

    // Static boundary verification: ZERO static 3D imports in non-lazy shell/canvas files.
    const webSrc = path.resolve(import.meta.dirname, "../..");
    const forbiddenStaticImports = [
      "ops-canvas-view.tsx",
      "ops-canvas-node-card.tsx",
      "ops-canvas-hud.tsx",
      "ops-canvas-stage.tsx",
      "ops-canvas-view-state.ts",
      "canvas-figure-badge.tsx",
      "canvas-figure-sync.ts",
      "canvas-turntable-shell.tsx",
      "../live-studio/live-studio-page.tsx",
      "../live-studio/studio-hash.ts",
      "../rooms/room-shell.tsx",
    ];
    for (const rel of forbiddenStaticImports) {
      const fullPath = path.resolve(import.meta.dirname, rel);
      const src = readFileSync(fullPath, "utf8");
      const staticLines = src
        .split("\n")
        .filter((line) => /^\s*import\s+/.test(line))
        .join("\n");
      expect(
        staticLines,
        `${rel} must not statically import three`,
      ).not.toMatch(/from\s+["']three(?:\/|["'])/);
      expect(
        staticLines,
        `${rel} must not statically import GLTFLoader/MeshoptDecoder/turntable/figure-model`,
      ).not.toMatch(
        /(?:GLTFLoader|meshopt_decoder|pocket\/album\/turntable|pocket\/figure-model)/,
      );
      expect(webSrc).toBeTruthy();
    }
  });

  it("renders zero-WebGL 81 sprite badges on agent cards in detail and compact zoom tiers, lazy-opens single-WebGL2 Turntable, swaps agents inside 1 context, and disposes synchronously (0/8 leaks)", async () => {
    const { runtime, tenantId } = setupRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: true } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/t/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Agent cards render calibrated sprite badges with ZERO WebGL contexts mounted.
    const lyraBadge = await screen.findByTestId(
      "ops-canvas-figure-badge-agent:agent-lyra",
    );
    await waitFor(() => {
      expect(lyraBadge).toHaveAttribute("data-figure-id", "band_06");
      expect(lyraBadge).toHaveAttribute("data-figure-number", "#06");
    });
    const echoBadge = screen.getByTestId(
      "ops-canvas-figure-badge-agent:agent-echo",
    );
    const echoDefaultFigure = echoBadge.getAttribute("data-figure-id");
    expect(echoDefaultFigure).toMatch(/^(?:band|beat|note)_\d{2}$/);
    expect(createTurntable).toHaveBeenCalledTimes(0);
    expect(mockTurntables).toHaveLength(0);

    // 2. Clicking Lyra's figure badge lazy-opens the single-WebGL2 Turntable inspector.
    fireEvent.click(lyraBadge);
    const popover = await screen.findByTestId("ops-canvas-turntable-popover");
    expect(popover).toHaveAttribute("data-agent-id", "agent-lyra");
    expect(popover).toHaveAttribute("data-figure-id", "band_06");
    await waitFor(() => {
      expect(mockTurntables).toHaveLength(1);
      expect(mockTurntables[0]!.showCalls.at(-1)?.id).toBe("band_06");
      expect(mockTurntables[0]!.disposed).toBe(false);
    });

    // Voice safety: close button has data-voice-close="" and NO data-voice-risk="never".
    const closeBtn = screen.getByTestId("ops-canvas-turntable-close");
    expect(closeBtn).toHaveAttribute("data-voice-close", "");
    expect(closeBtn).not.toHaveAttribute("data-voice-risk", "never");
    expect(lyraBadge).not.toHaveAttribute("data-voice-risk", "never");

    // 3. Clicking Echo's badge while popover is open swaps inside the SAME single WebGL2 instance.
    fireEvent.click(echoBadge);
    await waitFor(() => {
      expect(popover).toHaveAttribute("data-agent-id", "agent-echo");
      expect(mockTurntables).toHaveLength(1);
      expect(mockTurntables[0]!.disposed).toBe(false);
      expect(mockTurntables[0]!.showCalls.at(-1)?.id).toBe(echoDefaultFigure);
    });

    // 4. Inline 81 picker writes ONLY to tenant-scoped preferences (NEVER linger.agent-avatar-keys!),
    //    updates both Turntable & 2D card badge live, and Default reset restores original derived figure.
    fireEvent.click(screen.getByTestId("tower-figure-family-band"));
    const grid = screen.getByTestId("tower-figure-grid");
    const acousticGuitarTile = within(grid).getByRole("button", {
      name: /Acoustic Guitar #01/i,
    });
    fireEvent.click(acousticGuitarTile);

    await waitFor(() => {
      expect(echoBadge).toHaveAttribute("data-figure-id", "band_01");
      expect(popover).toHaveAttribute("data-figure-id", "band_01");
      expect(mockTurntables[0]!.showCalls.at(-1)?.id).toBe("band_01");
    });
    expect(
      localStorage.getItem(`lingerx:tower:outfits:figures:${tenantId}`),
    ).toBe(JSON.stringify({ "agent-echo": "band_01" }));
    expect(localStorage.getItem("linger.agent-avatar-keys")).toBeNull();

    // Clicking Default restores Echo's exact original derived figure and removes storage entry.
    fireEvent.click(within(popover).getByRole("button", { name: "Default" }));
    await waitFor(() => {
      expect(echoBadge).toHaveAttribute("data-figure-id", echoDefaultFigure);
      expect(popover).toHaveAttribute("data-figure-id", echoDefaultFigure);
    });
    expect(
      localStorage.getItem(`lingerx:tower:outfits:figures:${tenantId}`),
    ).toBeNull();
    expect(localStorage.getItem("linger.agent-avatar-keys")).toBeNull();

    // Re-select a figure, then verify sign-out cleanup via clearLocalAuthenticatedStorage() wipes live badge.
    fireEvent.click(acousticGuitarTile);
    await waitFor(() => {
      expect(echoBadge).toHaveAttribute("data-figure-id", "band_01");
    });
    act(() => {
      clearLocalAuthenticatedStorage();
    });
    await waitFor(() => {
      expect(echoBadge).toHaveAttribute("data-figure-id", echoDefaultFigure);
    });
    expect(
      localStorage.getItem(`lingerx:tower:outfits:figures:${tenantId}`),
    ).toBeNull();

    // 5. Escape closes the Turntable popover and synchronously disposes the single WebGL2 instance.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByTestId("ops-canvas-turntable-popover"),
      ).not.toBeInTheDocument();
    });
    expect(mockTurntables[0]!.disposed).toBe(true);
    expect(mockTurntables.filter((r) => !r.disposed)).toHaveLength(0);

    // 6. Repeated 8x open/close mount-unmount cycles leave 0/8 leaked WebGL turntable contexts.
    for (let i = 0; i < 8; i += 1) {
      fireEvent.click(lyraBadge);
      await screen.findByTestId("ops-canvas-turntable-popover");
      fireEvent.click(screen.getByTestId("ops-canvas-turntable-close"));
      await waitFor(() => {
        expect(
          screen.queryByTestId("ops-canvas-turntable-popover"),
        ).not.toBeInTheDocument();
      });
    }
    expect(mockTurntables.filter((r) => !r.disposed)).toHaveLength(0);

    view.unmount();
    queryClient.clear();
  });

  it("honors prefers-reduced-motion by disabling automatic turntable spin while preserving keyboard rotation", async () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    const { rerender, unmount } = render(
      <CanvasTurntableStage
        dark
        figureColor="#C5AFDC"
        figureId="band_06"
        figureLabel="Grand Piano"
        reducedMotion
        visible
      />,
    );

    await waitFor(() => {
      expect(mockTurntables).toHaveLength(1);
      expect(screen.getByTestId("ops-canvas-turntable-stage")).toHaveAttribute(
        "data-turntable-active",
        "true",
      );
    });
    expect(rafSpy).not.toHaveBeenCalled();

    const canvas = screen.getByTestId("ops-canvas-turntable-canvas");
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(mockTurntables[0]!.rotateCalls.length).toBeGreaterThan(0);

    // Enabling motion starts rAF loop cleanly and cancels on unmount.
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame");
    rerender(
      <CanvasTurntableStage
        dark
        figureColor="#C5AFDC"
        figureId="band_06"
        figureLabel="Grand Piano"
        reducedMotion={false}
        visible
      />,
    );
    await waitFor(() => {
      expect(rafSpy).toHaveBeenCalled();
    });
    unmount();
    expect(cancelSpy).toHaveBeenCalled();
    expect(mockTurntables[0]!.disposed).toBe(true);
  });

  it("completes full 2D Ops Canvas <-> 3D Tower bidirectional selection & figure-sync handoff and centers offscreen nodes", async () => {
    const { runtime, tenantId } = setupRuntime({
      layout: {
        groups: [],
        nodes: {
          // Place agent-echo far offscreen so arrival from 3D Tower must pan/center it.
          "agent:agent-echo": { height: 156, width: 300, x: 2600, y: 1400 },
          "agent:agent-lyra": { height: 156, width: 300, x: 400, y: 20 },
          "room:room-design": { height: 144, width: 300, x: 20, y: 20 },
          "room:room-launch": { height: 144, width: 300, x: 20, y: 240 },
        },
        updatedAt: "2027-01-01T10:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 40, y: 40, zoom: 1 },
      },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let latestHash = "";

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: true } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
              <LocationProbe
                onChange={(hash) => {
                  latestHash = hash;
                }}
              />
              <Routes>
                <Route
                  element={<LiveStudioPage />}
                  path="/t/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. In 2D Ops Canvas: open Lyra's Turntable, pick note_01 (#55), click "View in 3D Tower".
    const lyraBadge = await screen.findByTestId(
      "ops-canvas-figure-badge-agent:agent-lyra",
    );
    fireEvent.click(lyraBadge);
    await screen.findByTestId("ops-canvas-turntable-popover");
    fireEvent.click(screen.getByTestId("tower-figure-family-note"));
    fireEvent.click(
      within(screen.getByTestId("tower-figure-grid")).getByRole("button", {
        name: /Headphone Note #55/i,
      }),
    );
    await waitFor(() => {
      expect(lyraBadge).toHaveAttribute("data-figure-id", "note_01");
    });

    fireEvent.click(screen.getByTestId("ops-canvas-view-in-tower"));

    // 2. Arrives in 3D Tower with Lyra selected & turntable WebGL context synchronously disposed.
    await screen.findByTestId("agent-tower");
    expect(latestHash).toContain("#tower?actor=agent-lyra");
    expect(mockTurntables.filter((r) => !r.disposed)).toHaveLength(0);
    const towerCard = await screen.findByTestId("tower-card");
    expect(towerCard).toHaveTextContent("Lyra");

    // 3. Switch to Echo in 3D Tower, update Echo's figure override via Tower preference,
    //    then click "View on Canvas" -> arrives back in 2D Ops Canvas with Echo selected,
    //    panned into view, and displaying the synced figure badge!
    const echoPin = screen.getByTitle(/^Echo ·/i);
    fireEvent.click(echoPin);
    await waitFor(() => {
      expect(screen.getByTestId("tower-card")).toHaveTextContent("Echo");
    });
    act(() => {
      setFigureOverride(tenantId, "agent-echo", "beat_12");
    });
    fireEvent.click(screen.getByTestId("tower-open-in-canvas"));

    await screen.findByTestId("ops-canvas-workspace");
    expect(latestHash).toContain("#canvas?actor=agent-echo");
    const echoCard = await screen.findByTestId(
      "ops-canvas-node-agent:agent-echo",
    );
    await waitFor(() => {
      expect(echoCard).toHaveAttribute("data-ops-node-spotlight", "active");
    });
    const syncedEchoBadge = screen.getByTestId(
      "ops-canvas-figure-badge-agent:agent-echo",
    );
    expect(syncedEchoBadge).toHaveAttribute("data-figure-id", "beat_12");
    expect(syncedEchoBadge).toHaveAttribute("data-figure-number", "#39");

    // Offscreen agent-echo at (2600, 1400) was flown into view (world transform panned negative).
    const world = screen.getByTestId("ops-canvas-world");
    expect(world.style.transform).toContain("translate3d(-");

    // 4. Studio tab round-trip (Canvas HUD 3D tab -> Tower HUD Canvas tab) also preserves selection!
    const navBar = screen.getByTestId("ops-canvas-view-switcher");
    fireEvent.click(within(navBar).getByRole("link", { name: "3D" }));
    await screen.findByTestId("agent-tower");
    await waitFor(() => {
      expect(screen.getByTestId("tower-card")).toHaveTextContent("Echo");
    });
    fireEvent.click(screen.getByRole("link", { name: "Canvas" }));
    await screen.findByTestId("ops-canvas-workspace");
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-node-agent:agent-echo"),
      ).toHaveAttribute("data-ops-node-spotlight", "active");
    });

    view.unmount();
    queryClient.clear();
    expect(createStudioSelectionStore).toBeDefined();
  });

  it("renders compact-tier 81 sprite badges below semantic zoom threshold with zero WebGL contexts", async () => {
    const { runtime, tenantId } = setupRuntime({
      layout: {
        groups: [],
        nodes: {
          "agent:agent-lyra": { height: 156, width: 300, x: 200, y: 80 },
          "room:room-design": { height: 144, width: 300, x: 20, y: 80 },
        },
        updatedAt: "2027-01-01T10:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 40, y: 40, zoom: 0.45 },
      },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: true } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/t/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const card = await screen.findByTestId("ops-canvas-node-agent:agent-lyra");
    expect(card).toHaveAttribute("data-ops-node-tier", "compact");
    const badge = await screen.findByTestId(
      "ops-canvas-figure-badge-agent:agent-lyra",
    );
    await waitFor(() => {
      expect(badge).toHaveAttribute("data-figure-id", "band_06");
    });
    expect(mockTurntables).toHaveLength(0);

    view.unmount();
    queryClient.clear();
  });

  it("does not fabricate a Music Mini badge for uploaded photo avatars (image:RRGGBB), lets users assign/reset via 3D inspector, and avoids Element.scrollIntoView", async () => {
    const scrollIntoViewSpy = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    try {
      const { runtime, tenantId } = setupRuntime();
      const now = "2027-01-01T10:00:00Z";
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: {
              created_at: now,
              display_name: "Lyra",
              handle: "@lyra",
              id: "agent-lyra",
              kind: "agent",
              tenant_id: tenantId,
            },
            agent_management_id: "mgmt-lyra",
            agent_type: "general",
            availability: {
              active_task_count: 1,
              label: "Online",
              status: "online",
            },
            avatar_key: "image:AABBCC",
            configuration_revision: 1,
            created_at: now,
            created_by: {
              display_name: "Owner",
              id: "human-1",
              kind: "human",
              tenant_id: tenantId,
            },
            description: "Uploaded photo avatar",
            direct_room_id: "room-design",
            runtime: { placement: { runtime_type: "claude" } },
            skill_bindings: [],
            status: "active",
            updated_at: now,
            visibility_scope: "sponsor",
          },
        ],
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/studio/snapshot",
        () => ({
          agents: [
            {
              actor_id: "agent-lyra",
              avatar_key: "image:AABBCC",
              compacting: false,
              display_name: "Lyra",
              error_streak: 0,
              room_id: "room-design",
              state: "working",
              updated_at: now,
            },
          ],
          generated_at: now,
          handoff_edges: [],
          studio_lighting: "day",
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const view = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={
                { simple: true } as unknown as NonNullable<
                  React.ContextType<typeof InterfaceContext>
                >
              }
            >
              <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
                <Routes>
                  <Route
                    element={
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/t/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const lyraCard = await screen.findByTestId(
        "ops-canvas-node-agent:agent-lyra",
      );
      await waitFor(() => {
        expect(
          screen.queryByTestId("ops-canvas-figure-badge-agent:agent-lyra"),
        ).not.toBeInTheDocument();
      });

      // Selecting the uploaded-photo card still reveals the 3D inspector action.
      fireEvent.pointerDown(lyraCard, { button: 0, isPrimary: true });
      const inspect3dBtn = await screen.findByTestId(
        "ops-canvas-inspect-3d-agent:agent-lyra",
      );
      fireEvent.click(inspect3dBtn);

      const popover = await screen.findByTestId("ops-canvas-turntable-popover");
      expect(
        screen.getByTestId("ops-canvas-turntable-unassigned"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("ops-canvas-turntable-picker-section").className,
      ).toContain("overflow-hidden");
      expect(
        screen.getByTestId("ops-canvas-turntable-picker-section").className,
      ).not.toContain("overflow-y-auto");

      // Assigning a Music Mini shows the #57 badge and writes ONLY to tenant storage.
      fireEvent.click(screen.getByTestId("tower-figure-family-note"));
      const grid = screen.getByTestId("tower-figure-grid");
      fireEvent.click(grid.querySelector('[data-figure-id="note_03"]')!);

      await waitFor(() => {
        const badge = screen.getByTestId(
          "ops-canvas-figure-badge-agent:agent-lyra",
        );
        expect(badge).toHaveAttribute("data-figure-id", "note_03");
        expect(badge).toHaveAttribute("data-figure-number", "#57");
      });
      expect(
        localStorage.getItem(`lingerx:tower:outfits:figures:${tenantId}`),
      ).toBe(JSON.stringify({ "agent-lyra": "note_03" }));
      expect(localStorage.getItem("linger.agent-avatar-keys")).toBeNull();

      // Clicking Default clears the override and removes the badge cleanly.
      fireEvent.click(within(popover).getByRole("button", { name: "Default" }));
      await waitFor(() => {
        expect(
          screen.queryByTestId("ops-canvas-figure-badge-agent:agent-lyra"),
        ).not.toBeInTheDocument();
        expect(
          screen.getByTestId("ops-canvas-turntable-unassigned"),
        ).toBeInTheDocument();
      });
      expect(
        localStorage.getItem(`lingerx:tower:outfits:figures:${tenantId}`),
      ).toBeNull();
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();

      view.unmount();
      queryClient.clear();
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("reactively subscribes to /studio/snapshot on cold #canvas loads when roster avatar_key is empty", async () => {
    const { runtime, tenantId } = setupRuntime();
    const now = "2027-01-01T10:00:00Z";
    runtime.server.on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: [
        {
          actor_id: "agent-lyra",
          avatar_key: "figure:band_06:C5AFDC",
          compacting: false,
          display_name: "Lyra",
          error_streak: 0,
          room_id: "room-design",
          state: "working",
          updated_at: now,
        },
        {
          actor_id: "agent-echo",
          avatar_key: "figure:note_03:DA785A",
          compacting: false,
          display_name: "Echo",
          error_streak: 0,
          room_id: "room-launch",
          state: "idle",
          updated_at: now,
        },
      ],
      generated_at: now,
      handoff_edges: [],
      studio_lighting: "day",
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: true } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/t/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const echoBadge = await screen.findByTestId(
      "ops-canvas-figure-badge-agent:agent-echo",
    );
    await waitFor(() => {
      expect(echoBadge).toHaveAttribute("data-figure-id", "note_03");
      expect(echoBadge).toHaveAttribute("data-figure-number", "#57");
    });

    view.unmount();
    queryClient.clear();
  });

  it("moves focus into the Turntable dialog on open and restores focus to the trigger on Escape and close button", async () => {
    const { runtime, tenantId } = setupRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: true } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/t/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const lyraBadge = await screen.findByTestId(
      "ops-canvas-figure-badge-agent:agent-lyra",
    );
    lyraBadge.focus();
    expect(document.activeElement).toBe(lyraBadge);

    fireEvent.click(lyraBadge);
    const popover = await screen.findByTestId("ops-canvas-turntable-popover");
    await waitFor(() => {
      expect(popover.contains(document.activeElement)).toBe(true);
    });

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByTestId("ops-canvas-turntable-popover"),
      ).not.toBeInTheDocument();
      expect(document.activeElement).toBe(lyraBadge);
    });

    // Reopen and close via close button -> focus also restores to trigger.
    fireEvent.click(lyraBadge);
    const reopened = await screen.findByTestId("ops-canvas-turntable-popover");
    await waitFor(() => {
      expect(reopened.contains(document.activeElement)).toBe(true);
    });
    fireEvent.click(screen.getByTestId("ops-canvas-turntable-close"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("ops-canvas-turntable-popover"),
      ).not.toBeInTheDocument();
      expect(document.activeElement).toBe(lyraBadge);
    });

    view.unmount();
    queryClient.clear();
  });

  it("isolates lazy chunk rejections inside CanvasTurntableBoundary with an instant loading shell and closeable 2D fallback", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const onClose = vi.fn();
    let rejectChunk!: (err: Error) => void;
    const FailingLazyPopover = lazy(
      () =>
        new Promise<{ default: () => null }>((_resolve, reject) => {
          rejectChunk = reject;
        }),
    );

    const figureInfo = resolveCanvasAgentFigure({
      actorId: "agent-lyra",
      avatarKey: "figure:band_06:C5AFDC",
      name: "Lyra",
      overrides: {},
    });

    const view = render(
      <MemoryRouter initialEntries={["/t/ten-1/studio#canvas"]}>
        <div data-testid="canvas-host-alive">Host intact</div>
        <CanvasTurntableBoundary
          actorId="agent-lyra"
          agentTitle="Lyra"
          figureInfo={figureInfo}
          nodeId="agent:agent-lyra"
          onBeforeOpenTower={vi.fn()}
          onClose={onClose}
          roomHref="/t/ten-1/rooms/room-design/chat"
          towerHref="/t/ten-1/studio#tower?actor=agent-lyra"
        >
          <FailingLazyPopover />
        </CanvasTurntableBoundary>
      </MemoryRouter>,
    );

    // 1. Instant zero-WebGL loading shell renders while lazy chunk is pending.
    expect(
      screen.getByTestId("ops-canvas-turntable-loading-shell"),
    ).toBeInTheDocument();

    // 2. Rejecting the lazy chunk degrades cleanly to closeable 2D fallback without crashing host.
    act(() => {
      rejectChunk(new Error("Simulated chunk preload error"));
    });

    const fallbackDialog = await screen.findByTestId(
      "ops-canvas-turntable-error-fallback",
    );
    expect(fallbackDialog).toHaveAttribute("role", "dialog");
    expect(screen.getByTestId("canvas-host-alive")).toBeInTheDocument();
    expect(screen.getByTestId("ops-canvas-view-in-tower")).toBeInTheDocument();

    const closeBtn = screen.getByTestId("ops-canvas-turntable-close");
    expect(closeBtn).toHaveAttribute("data-voice-close", "");
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);

    view.unmount();
    consoleErrorSpy.mockRestore();
  });
});
