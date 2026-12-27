import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAppRoutes, waitForPendingRoomPreloads } from "@/app/router";
import { loadSecondaryRoute } from "@/app/routes/secondary-route-loaders";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setWorldRadioFetchForTest } from "@/features/teamhub/world-radio-client";
import { resetWorldRadioForTest } from "@/features/world-radio/store";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { modeKey, silence } from "./interface-mode/discovery";
import { preloadRoomChat } from "./room-chat-loader";
import {
  roomMembersQueryKey,
  roomMessagesQueryKey,
  roomQueryKey,
  roomRoutinesQueryKey,
} from "./room-queries";
import { loadRoomShellRoute } from "./room-shell-loader";
import { loadRoomSurfaceRoute } from "./room-surface-loader";
import { writeAgentTaskSidebarPinned } from "./task-sidebar/agent-task-sidebar/agent-task-sidebar-storage";
import {
  openPanelTab,
  readPanelTabState,
} from "./task-sidebar/panel-tab-store";
import {
  readPanelSidebarWidth,
  writePanelSidebarWidth,
} from "./task-sidebar/panel-width";

const TENANT_ID = "tenant-northstar";
const ACCOUNT_ID = "account-jenny";
const ANOTHER_ME_ROOM_ID = "room-another-me";
const SEED_MESSAGE_TEXT =
  "Organize this morning's action items and mark priorities.";
const UNSENT_DRAFT_TEXT = "Check the release verification checklist too.";
const ORIGINAL_INNER_WIDTH = window.innerWidth;

const LAZY_ROUTE_WAIT = { timeout: 10_000 };

async function findRoomComposer(): Promise<HTMLTextAreaElement> {
  return await waitFor(() => {
    const textarea = document.querySelector<HTMLTextAreaElement>(
      ".room-chat-column textarea",
    );
    if (!textarea) {
      throw new Error("Room composer textarea is not mounted yet.");
    }
    return textarea;
  }, LAZY_ROUTE_WAIT);
}

async function expectOpenRightTaskPanel(): Promise<void> {
  await waitFor(() => {
    const sidebar = document.querySelector<HTMLElement>(".panel-sidebar");
    expect(sidebar).not.toBeNull();
    expect(sidebar).toHaveAttribute("data-open", "true");
    expect(sidebar).not.toHaveAttribute("inert");
    const taskPanel = within(sidebar!).getByTestId("agent-task-sidebar-panel");
    expect(taskPanel).toBeVisible();
    expect(taskPanel).not.toHaveAttribute("inert");
    const taskList = within(taskPanel).getByTestId("agent-task-sidebar-list");
    expect(taskList).toBeVisible();
    expect(within(taskList).getByRole("heading", { level: 2 })).toBeVisible();
  }, LAZY_ROUTE_WAIT);
}

async function clickStandaloneWorldRadioBackLink(): Promise<void> {
  const stage = await screen.findByTestId(
    "world-radio-stage",
    {},
    LAZY_ROUTE_WAIT,
  );
  expect(stage).toBeVisible();
  expect(stage.tagName).toBe("MAIN");
  const backLink = within(stage).getByRole("link", { name: /Back.*Esc/i });
  expect(backLink).toHaveClass("wr-hud-btn");
  expect(backLink).toHaveAttribute("href", `/t/${TENANT_ID}/rooms`);
  fireEvent.click(backLink);
}

function setupIsolatedEnvironment({
  pinTaskSidebar = true,
  beforeRender,
}: {
  pinTaskSidebar?: boolean;
  beforeRender?: () => void;
} = {}) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1573,
    writable: true,
  });
  const runtime = createTestTeamHubRuntime();
  const roomMessages =
    runtime.seed.messagesByRoom.get(ANOTHER_ME_ROOM_ID) ?? [];
  const human = runtime.seed.actors.find((actor) => actor.kind === "human")!;
  const maxSeq = roomMessages.reduce(
    (highest, item) => Math.max(highest, item.room_seq ?? 0),
    0,
  );
  roomMessages.push({
    attachments: [],
    id: "message-regression-2013-seed",
    room_id: ANOTHER_ME_ROOM_ID,
    tenant_id: TENANT_ID,
    room_seq: maxSeq + 1,
    author: {
      display_name: human.display_name,
      id: human.id,
      kind: human.kind,
      tenant_id: human.tenant_id,
    },
    message_kind: "conversation",
    raw_message: SEED_MESSAGE_TEXT,
    segments: [{ type: "text", content: SEED_MESSAGE_TEXT }],
    created_at: "2026-12-22T07:00:00Z",
  });
  runtime.seed.messagesByRoom.set(ANOTHER_ME_ROOM_ID, roomMessages);

  let messageListRequests = 0;
  runtime.server.on("GET", "/v0/rooms/{roomId}/messages", ({ params }) => {
    if (params.roomId === ANOTHER_ME_ROOM_ID) {
      messageListRequests += 1;
    }
    const items = runtime.seed.messagesByRoom.get(params.roomId ?? "") ?? [];
    const snapshotRoomSeq = items.reduce(
      (highest, item) => Math.max(highest, item.room_seq ?? 0),
      0,
    );
    return {
      items,
      page: { has_more: false },
      snapshot_room_seq: snapshotRoomSeq,
    };
  });
  runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
    items: [],
    page: { has_more: false },
  }));

  setWorldRadioFetchForTest(async () =>
    Response.json({ stations: [], version: 1 }),
  );
  // Keep Briefing voice-companion side calls fast and local-only in JSDOM.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes("/v1/voice-companion/voices")) {
      return Response.json({
        profiles: [],
        assignments: {
          another_me: null,
          podcast_host: null,
          co_host: null,
        },
      });
    }
    if (url.includes("/v1/voice-companion/briefings/latest")) {
      return Response.json({ briefing: null });
    }
    if (url.includes("/v1/voice-companion/meeting-coach/state")) {
      return Response.json({
        privacy: {
          localOnly: true,
          cloudUploadBlocked: true,
          asrEndpointHost: "127.0.0.1",
          llmEndpointHost: null,
        },
        quietMode: false,
        cards: [],
        pinnedCardIds: [],
        windowChunkCount: 0,
      });
    }
    return Response.json({ ok: true });
  });

  localStorage.setItem(modeKey(ACCOUNT_ID), JSON.stringify(silence("expert")));
  setExperimentalFeatureEnabled(ACCOUNT_ID, "voice-companion-bot-fm", true);
  writeAgentTaskSidebarPinned(ACCOUNT_ID, pinTaskSidebar);
  beforeRender?.();

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const router = createMemoryRouter(createAppRoutes(queryClient, runtime), {
    initialEntries: [`/t/${TENANT_ID}/rooms/${ANOTHER_ME_ROOM_ID}/chat`],
  });

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return {
    getMessageListRequests: () => messageListRequests,
    queryClient,
    router,
    runtime,
  };
}

afterEach(async () => {
  cleanup();
  await waitForPendingRoomPreloads();
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: ORIGINAL_INNER_WIDTH,
    writable: true,
  });
  setWorldRadioFetchForTest(null);
  resetWorldRadioForTest();
  setExperimentalFeatureEnabled(ACCOUNT_ID, "voice-companion-bot-fm", false);
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("Room return after multi-page browsing through Briefing and World Radio (#2013)", () => {
  beforeAll(async () => {
    await Promise.all([
      loadRoomShellRoute(),
      loadRoomSurfaceRoute(),
      preloadRoomChat(),
      loadSecondaryRoute("catch-up"),
      loadSecondaryRoute("who-is-awake"),
      loadSecondaryRoute("surprise-room"),
      loadSecondaryRoute("briefing"),
      loadSecondaryRoute("world-radio"),
    ]);
  }, 30_000);

  it("keeps messages, composer, draft, and right panel intact after the full long path through Briefing and standalone World Radio", async () => {
    const { queryClient, router } = setupIsolatedEnvironment();
    try {
      expect(
        await screen.findByText(SEED_MESSAGE_TEXT, {}, LAZY_ROUTE_WAIT),
      ).toBeVisible();
      const composer = await findRoomComposer();
      fireEvent.change(composer, { target: { value: UNSENT_DRAFT_TEXT } });
      await expectOpenRightTaskPanel();

      // Long path: catch-up -> awake -> surprise -> catch-up -> briefing (switch tabs) -> standalone radio
      await router.navigate(`/t/${TENANT_ID}/rooms/catch-up`);
      expect(
        await screen.findByRole(
          "heading",
          { level: 1, name: "Catch up" },
          LAZY_ROUTE_WAIT,
        ),
      ).toBeVisible();

      await router.navigate(`/t/${TENANT_ID}/awake`);
      expect(
        await screen.findByRole(
          "heading",
          { level: 1, name: "Who is awake" },
          LAZY_ROUTE_WAIT,
        ),
      ).toBeVisible();

      await router.navigate(`/t/${TENANT_ID}/surprise`);
      expect(
        await screen.findByRole(
          "heading",
          { level: 1, name: "Surprise me" },
          LAZY_ROUTE_WAIT,
        ),
      ).toBeVisible();

      await router.navigate(`/t/${TENANT_ID}/rooms/catch-up`);
      expect(
        await screen.findByRole(
          "heading",
          { level: 1, name: "Catch up" },
          LAZY_ROUTE_WAIT,
        ),
      ).toBeVisible();

      await router.navigate(`/t/${TENANT_ID}/briefing`);
      expect(
        await screen.findByRole(
          "heading",
          { level: 1, name: "Bot FM & Briefing" },
          LAZY_ROUTE_WAIT,
        ),
      ).toBeVisible();

      await waitFor(() => {
        const cached = queryClient.getQueryData(
          roomRoutinesQueryKey(TENANT_ID, ANOTHER_ME_ROOM_ID),
        );
        expect(cached).toEqual({
          items: [],
          page: { has_more: false },
        });
      }, LAZY_ROUTE_WAIT);

      const radioTab = await screen.findByRole(
        "tab",
        { name: "World Radio" },
        LAZY_ROUTE_WAIT,
      );
      fireEvent.click(radioTab);
      const embeddedStage = await screen.findByTestId(
        "world-radio-stage",
        {},
        LAZY_ROUTE_WAIT,
      );
      expect(embeddedStage).toBeVisible();
      expect(embeddedStage.tagName).toBe("SECTION");

      const briefingTab = screen.getByRole("tab", {
        name: "Commute Briefing",
      });
      fireEvent.click(briefingTab);
      await waitFor(() => {
        expect(screen.queryByTestId("world-radio-stage")).toBeNull();
        expect(briefingTab).toHaveAttribute("aria-selected", "true");
      }, LAZY_ROUTE_WAIT);
      expect(
        await screen.findByRole(
          "button",
          { name: "Generate briefing" },
          LAZY_ROUTE_WAIT,
        ),
      ).toBeVisible();

      await router.navigate(`/t/${TENANT_ID}/radio`);
      await clickStandaloneWorldRadioBackLink();

      await waitFor(
        () =>
          expect(router.state.location.pathname).toBe(
            `/t/${TENANT_ID}/rooms/${ANOTHER_ME_ROOM_ID}/chat`,
          ),
        LAZY_ROUTE_WAIT,
      );
      expect(
        await screen.findByText(SEED_MESSAGE_TEXT, {}, LAZY_ROUTE_WAIT),
      ).toBeVisible();
      expect(
        screen.queryByRole("heading", { name: "Couldn't load this page" }),
      ).toBeNull();
      await expectOpenRightTaskPanel();
      const restoredComposer = await findRoomComposer();
      expect(restoredComposer).toHaveValue(UNSENT_DRAFT_TEXT);
      const updatedDraft = `${UNSENT_DRAFT_TEXT} Confirmed.`;
      fireEvent.change(restoredComposer, { target: { value: updatedDraft } });
      expect(restoredComposer).toHaveValue(updatedDraft);
    } finally {
      router.dispose();
      queryClient.clear();
    }
  }, 20_000);

  it("recovers cleanly when inactive room caches are evicted before returning from standalone World Radio", async () => {
    const { getMessageListRequests, queryClient, router } =
      setupIsolatedEnvironment();
    try {
      expect(await screen.findByText(SEED_MESSAGE_TEXT)).toBeVisible();
      const composer = await findRoomComposer();
      fireEvent.change(composer, { target: { value: UNSENT_DRAFT_TEXT } });
      await expectOpenRightTaskPanel();

      await router.navigate(`/t/${TENANT_ID}/briefing`);
      expect(
        await screen.findByRole(
          "heading",
          { level: 1, name: "Bot FM & Briefing" },
          LAZY_ROUTE_WAIT,
        ),
      ).toBeVisible();
      await waitFor(() => {
        expect(
          queryClient.getQueryData(
            roomRoutinesQueryKey(TENANT_ID, ANOTHER_ME_ROOM_ID),
          ),
        ).toEqual({
          items: [],
          page: { has_more: false },
        });
      });

      await router.navigate(`/t/${TENANT_ID}/radio`);
      const stage = await screen.findByTestId(
        "world-radio-stage",
        {},
        LAZY_ROUTE_WAIT,
      );
      expect(stage).toBeVisible();
      expect(stage.tagName).toBe("MAIN");

      // Simulate staying away past gcTime so inactive room queries are evicted
      // while the Briefing-populated room routines cache remains warm.
      queryClient.removeQueries({
        exact: true,
        queryKey: roomMessagesQueryKey(TENANT_ID, ANOTHER_ME_ROOM_ID),
      });
      queryClient.removeQueries({
        exact: true,
        queryKey: roomQueryKey(TENANT_ID, ANOTHER_ME_ROOM_ID),
      });
      queryClient.removeQueries({
        exact: true,
        queryKey: roomMembersQueryKey(TENANT_ID, ANOTHER_ME_ROOM_ID),
      });

      const requestsBeforeReturn = getMessageListRequests();
      await clickStandaloneWorldRadioBackLink();

      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          `/t/${TENANT_ID}/rooms/${ANOTHER_ME_ROOM_ID}/chat`,
        ),
      );
      expect(await screen.findByText(SEED_MESSAGE_TEXT)).toBeVisible();
      expect(getMessageListRequests()).toBeGreaterThan(requestsBeforeReturn);
      expect(
        screen.queryByRole("heading", { name: "Couldn't load this page" }),
      ).toBeNull();
      await expectOpenRightTaskPanel();
      expect(await findRoomComposer()).toHaveValue(UNSENT_DRAFT_TEXT);
    } finally {
      router.dispose();
      queryClient.clear();
    }
  }, 20_000);

  it("keeps the short-path direct World Radio return flow intact as control", async () => {
    const { queryClient, router } = setupIsolatedEnvironment();
    try {
      expect(await screen.findByText(SEED_MESSAGE_TEXT)).toBeVisible();
      const composer = await findRoomComposer();
      fireEvent.change(composer, { target: { value: UNSENT_DRAFT_TEXT } });
      await expectOpenRightTaskPanel();

      await router.navigate(`/t/${TENANT_ID}/radio`);
      await clickStandaloneWorldRadioBackLink();

      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          `/t/${TENANT_ID}/rooms/${ANOTHER_ME_ROOM_ID}/chat`,
        ),
      );
      expect(await screen.findByText(SEED_MESSAGE_TEXT)).toBeVisible();
      expect(
        screen.queryByRole("heading", { name: "Couldn't load this page" }),
      ).toBeNull();
      await expectOpenRightTaskPanel();
      expect(await findRoomComposer()).toHaveValue(UNSENT_DRAFT_TEXT);
    } finally {
      router.dispose();
      queryClient.clear();
    }
  }, 20_000);

  it("preserves an expanded right document sidebar (tabs and width) on World Radio Back Esc click after multi-hop browsing", async () => {
    const docScope = {
      accountId: ACCOUNT_ID,
      tenantId: TENANT_ID,
      roomId: ANOTHER_ME_ROOM_ID,
    };
    const { queryClient, router } = setupIsolatedEnvironment({
      pinTaskSidebar: false,
      beforeRender: () => {
        writePanelSidebarWidth(518, ACCOUNT_ID);
        openPanelTab(docScope, {
          kind: "file",
          documentId: "document-product-v0-brief",
          title: "product-v0-brief.md",
        });
        openPanelTab(docScope, {
          kind: "file",
          documentId: "document-2048-prd",
          title: "2048-prd.md",
        });
      },
    });
    try {
      expect(
        await screen.findByText(SEED_MESSAGE_TEXT, {}, LAZY_ROUTE_WAIT),
      ).toBeVisible();
      const showSidebarButton = await screen.findByRole(
        "button",
        { name: "Show sidebar" },
        LAZY_ROUTE_WAIT,
      );
      fireEvent.click(showSidebarButton);

      await waitFor(() => {
        const sidebar = document.querySelector<HTMLElement>(".panel-sidebar");
        expect(sidebar).not.toBeNull();
        expect(sidebar).toHaveAttribute("data-open", "true");
      }, LAZY_ROUTE_WAIT);
      const originalTabs = readPanelTabState(docScope);
      expect(originalTabs.activeTabId).toBe("file:document-2048-prd");

      // Multi-hop path: Room -> Briefing (World Radio tab) -> standalone World Radio -> Back Esc
      await router.navigate(`/t/${TENANT_ID}/briefing`);
      const radioTab = await screen.findByRole(
        "tab",
        { name: "World Radio" },
        LAZY_ROUTE_WAIT,
      );
      fireEvent.click(radioTab);
      const embeddedStage = await screen.findByTestId(
        "world-radio-stage",
        {},
        LAZY_ROUTE_WAIT,
      );
      expect(embeddedStage.tagName).toBe("SECTION");
      fireEvent.click(
        within(embeddedStage).getByTestId("world-radio-open-fullscreen"),
      );
      await waitFor(() => {
        const stage = screen.getByTestId("world-radio-stage");
        expect(stage.tagName).toBe("MAIN");
      }, LAZY_ROUTE_WAIT);
      await clickStandaloneWorldRadioBackLink();

      await waitFor(
        () =>
          expect(router.state.location.pathname).toBe(
            `/t/${TENANT_ID}/rooms/${ANOTHER_ME_ROOM_ID}/chat`,
          ),
        LAZY_ROUTE_WAIT,
      );
      await waitFor(() => {
        const sidebar = document.querySelector<HTMLElement>(".panel-sidebar");
        expect(sidebar).not.toBeNull();
        expect(sidebar).toHaveAttribute("data-open", "true");
        expect(sidebar?.style.getPropertyValue("--panel-sidebar-width")).toBe(
          "518px",
        );
      }, LAZY_ROUTE_WAIT);
      expect(readPanelTabState(docScope)).toEqual(originalTabs);
      expect(readPanelSidebarWidth(ACCOUNT_ID)).toBe(518);
    } finally {
      router.dispose();
      queryClient.clear();
    }
  }, 20_000);

  it("preserves an expanded right document sidebar on World Radio Escape key return and keeps a collapsed sidebar collapsed", async () => {
    const docScope = {
      accountId: ACCOUNT_ID,
      tenantId: TENANT_ID,
      roomId: ANOTHER_ME_ROOM_ID,
    };
    const { queryClient, router } = setupIsolatedEnvironment({
      pinTaskSidebar: false,
      beforeRender: () => {
        writePanelSidebarWidth(518, ACCOUNT_ID);
        openPanelTab(docScope, {
          kind: "file",
          documentId: "document-product-v0-brief",
          title: "product-v0-brief.md",
        });
      },
    });
    try {
      expect(
        await screen.findByText(SEED_MESSAGE_TEXT, {}, LAZY_ROUTE_WAIT),
      ).toBeVisible();
      const showSidebarButton = await screen.findByRole(
        "button",
        { name: "Show sidebar" },
        LAZY_ROUTE_WAIT,
      );
      fireEvent.click(showSidebarButton);
      await waitFor(() => {
        const sidebar = document.querySelector<HTMLElement>(".panel-sidebar");
        expect(sidebar).toHaveAttribute("data-open", "true");
      }, LAZY_ROUTE_WAIT);

      // Direct path: Room -> standalone World Radio -> Escape key
      await router.navigate(`/t/${TENANT_ID}/radio`);
      const stage = await screen.findByTestId(
        "world-radio-stage",
        {},
        LAZY_ROUTE_WAIT,
      );
      expect(stage.tagName).toBe("MAIN");
      fireEvent.keyDown(window, { key: "Escape" });

      await waitFor(
        () =>
          expect(router.state.location.pathname).toBe(
            `/t/${TENANT_ID}/rooms/${ANOTHER_ME_ROOM_ID}/chat`,
          ),
        LAZY_ROUTE_WAIT,
      );
      await waitFor(() => {
        const sidebar = document.querySelector<HTMLElement>(".panel-sidebar");
        expect(sidebar).toHaveAttribute("data-open", "true");
        expect(sidebar?.style.getPropertyValue("--panel-sidebar-width")).toBe(
          "518px",
        );
      }, LAZY_ROUTE_WAIT);

      // Explicitly collapse the sidebar, then repeat Escape return: it must stay collapsed.
      const hideButton = await screen.findByRole(
        "button",
        { name: "Hide sidebar" },
        LAZY_ROUTE_WAIT,
      );
      fireEvent.click(hideButton);
      await waitFor(() => {
        const sidebar = document.querySelector<HTMLElement>(".panel-sidebar");
        expect(sidebar?.getAttribute("data-open")).not.toBe("true");
      }, LAZY_ROUTE_WAIT);

      await router.navigate(`/t/${TENANT_ID}/radio`);
      await screen.findByTestId("world-radio-stage", {}, LAZY_ROUTE_WAIT);
      fireEvent.keyDown(window, { key: "Escape" });

      await waitFor(
        () =>
          expect(router.state.location.pathname).toBe(
            `/t/${TENANT_ID}/rooms/${ANOTHER_ME_ROOM_ID}/chat`,
          ),
        LAZY_ROUTE_WAIT,
      );
      expect(
        await screen.findByText(SEED_MESSAGE_TEXT, {}, LAZY_ROUTE_WAIT),
      ).toBeVisible();
      const collapsedSidebar =
        document.querySelector<HTMLElement>(".panel-sidebar");
      expect(collapsedSidebar?.getAttribute("data-open")).not.toBe("true");
    } finally {
      router.dispose();
      queryClient.clear();
    }
  }, 20_000);
});
