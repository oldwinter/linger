import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  dispatchBotFmActivityEvent,
  enableBotFm,
  getBotFmState,
  resetBotFmForTest,
  setBotFmAudioEngineLoaderForTest,
} from "@/features/bot-fm/store";
import { browserRoomMessageOutbox } from "@/features/rooms/chat/room-message-outbox";
import {
  carriedMeetingSnapshot,
  carryMeeting,
  currentMeetingPlaybackSession,
  releaseCarriedMeeting,
} from "@/features/memory/meeting-carry";
import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";
import { teamHubAuthenticationSignals } from "@/features/teamhub/teamhub-authentication";
import {
  rememberInterruptedPage,
  takeInterruptedPage,
} from "./interrupted-page";
import {
  deleteRoomDocumentLocalCopies,
  registerOpenDocumentSession,
} from "@/features/rooms/documents/room-document-local-copies";
import { defineGlobalProperty } from "@/test/global-properties";
import { LogoutConfirmationDialog } from "./account-menu";
import {
  isDesktopLocalAccountSignedOut,
  resetDesktopLocalSignInStateForTest,
} from "./desktop-local-account";
import { showToast, getToastsSnapshot } from "@/components/ui/toast-store";
import { LOGOUT_UNSAVED_DOCUMENT_MESSAGE, useLogout } from "./use-logout";

// Document editors open in this tab, one per actor; logout must close exactly
// the signed-in actors' sessions before deleting their local copies.
let documentEditsUnsaved: boolean;
let closeDocumentSession: Mock<(actorId: string) => Promise<void>>;
let unregisterDocumentSessions: (() => void)[] = [];

function openDocumentSessions(actorIds: readonly string[]) {
  for (const actorId of actorIds) {
    unregisterDocumentSessions.push(
      registerOpenDocumentSession({
        actorId,
        close: () => closeDocumentSession(actorId),
        documentId: "document-1",
        hasUnsavedChanges: () => documentEditsUnsaved,
      }).unregister,
    );
  }
}

afterEach(() => {
  for (const unregister of unregisterDocumentSessions) unregister();
  unregisterDocumentSessions = [];
});

beforeEach(() => {
  documentEditsUnsaved = false;
  closeDocumentSession = vi.fn(async (_actorId: string) => undefined);
  const values = new Map<string, string>();
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    } satisfies Storage,
  });
});

afterEach(() => {
  releaseCarriedMeeting();
  resetBotFmForTest();
  vi.restoreAllMocks();
  resetDesktopLocalSignInStateForTest();
});

function carryRecording() {
  const dispose = vi.fn();
  carryMeeting(
    {
      accountId: "account-jenny",
      dispose,
      filename: "recording.mp3",
      href: "/t/tenant-northstar/library/meetings?entry=meeting-1",
      mediaType: "audio/mpeg",
      meetingId: "meeting-1",
      rate: 1,
      seconds: 42,
      src: "/v0/document-versions/recording-version/content",
      title: "Private meeting",
    },
    currentMeetingPlaybackSession(),
  );
  return dispose;
}

describe("useLogout", () => {
  it("marks the desktop local account signed out before revoking the Session", async () => {
    const runtime = await testRuntime();
    const broadcast = vi.spyOn(teamHubAuthenticationSignals, "broadcast");
    let markedBeforeLogout = false;
    runtime.server.on("POST", "/v0/auth/logout", () => {
      markedBeforeLogout = isDesktopLocalAccountSignedOut();
      return new Response(null, { status: 204 });
    });

    renderLogout(runtime);
    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));

    expect(await screen.findByText("Signed out")).toBeInTheDocument();
    await waitFor(() => expect(broadcast).toHaveBeenCalledOnce());
    expect(markedBeforeLogout).toBe(true);
    expect(isDesktopLocalAccountSignedOut()).toBe(true);
  });
  it("keeps the authenticated state when TeamHub cannot revoke the Session", async () => {
    const disposeRecording = carryRecording();
    const runtime = await testRuntime();
    const clearOutbox = vi
      .spyOn(browserRoomMessageOutbox, "clearAccount")
      .mockResolvedValue(undefined);
    const identity = runtime.seed.identity;
    const queryClient = new QueryClient();
    queryClient.setQueryData(["teamhub", "session"], { id: "session-1" });
    const draftScope = {
      accountId: identity.account.id,
      roomId: "room-all",
      tenantId: "tenant-northstar",
    };
    writeRoomComposerDraft(draftScope, {
      body: "private draft",
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });
    runtime.server.on("POST", "/v0/auth/logout", () => {
      throw new Error("TeamHub is offline.");
    });

    renderLogout(runtime, "/t/tenant-northstar/settings/account", queryClient);
    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));

    expect(
      await screen.findByText("Could not confirm logout. Please retry."),
    ).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/account",
    );
    expect(queryClient.getQueryData(["teamhub", "session"])).toEqual({
      id: "session-1",
    });
    expect(readRoomComposerDraft(draftScope).body).toBe("private draft");
    expect(closeDocumentSession).not.toHaveBeenCalled();
    expect(clearOutbox).toHaveBeenCalledOnce();
    expect(clearOutbox).toHaveBeenCalledWith(identity.account.id);
    expect(screen.getByRole("button", { name: "Log out" })).toBeEnabled();
    expect(carriedMeetingSnapshot()?.title).toBe("Private meeting");
    expect(disposeRecording).not.toHaveBeenCalled();
    expect(isDesktopLocalAccountSignedOut()).toBe(false);
  });

  it("orders outbox, revocation, navigation, local cleanup and broadcast; ignores duplicate requests", async () => {
    const disposeRecording = carryRecording();
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    const queryClient = new QueryClient();
    queryClient.setQueryData(["teamhub", "private"], "cached");
    queryClient.setQueryData(["herdr-core", "status", "comp-1"], "private");
    queryClient.setQueryData(["mail-canvas", "doc-1"], { draft: "secret" });
    const scope = {
      accountId: identity.account.id,
      tenantId: "tenant-northstar",
      roomId: "room-all",
    };
    writeRoomComposerDraft(scope, {
      body: "private draft",
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });
    window.localStorage.setItem(
      "global-search-recent.v2:tenant-northstar",
      JSON.stringify({ queries: ["private customer query"], opened: {} }),
    );
    window.localStorage.setItem(
      "library-recent-documents.v1:account-jenny.tenant-northstar",
      JSON.stringify([{ id: "doc-1", name: "Notes", formatLabel: "md" }]),
    );
    window.localStorage.setItem(
      "wiki-recent-pages.v1:account-jenny.tenant-northstar",
      JSON.stringify([
        {
          id: "alpha",
          name: "Alpha",
          openedAt: "2026-07-24T10:00:00Z",
          path: "/t/tenant-northstar/documents/alpha",
        },
      ]),
    );
    window.localStorage.setItem(
      "linger:wiki-display:v1:tenant-northstar:account-jenny",
      JSON.stringify({ alpha: "delete" }),
    );
    window.localStorage.setItem(
      "linger.models.lastComputer:tenant-northstar",
      "computer-mac",
    );
    window.localStorage.setItem(
      "last-room.v1:account-jenny.tenant-northstar",
      "room-all",
    );
    window.localStorage.setItem(
      "room-snooze.v1:account-jenny.room-all",
      String(Date.now() + 60_000),
    );
    window.localStorage.setItem(
      "meeting-resume.v1:account-jenny",
      JSON.stringify([]),
    );
    const towerKey = "lingerx:tower:outfits:tenant-northstar";
    window.localStorage.setItem(towerKey, JSON.stringify({ nova: "codex" }));
    const planKey = "day-planner.v1:account-jenny:tenant-northstar:actor-1";
    window.localStorage.setItem(planKey, JSON.stringify({ tasks: [] }));
    let finishOutbox!: () => void;
    const clearOutbox = vi
      .spyOn(browserRoomMessageOutbox, "clearAccount")
      .mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishOutbox = resolve;
          }),
      );
    let finishLogout!: () => void;
    const revoke = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishLogout = resolve;
        }),
    );
    runtime.server.on("POST", "/v0/auth/logout", revoke);
    const broadcast = vi
      .spyOn(teamHubAuthenticationSignals, "broadcast")
      .mockImplementation(() => {
        expect(screen.getByTestId("location")).toHaveTextContent("/login");
        expect(
          queryClient.getQueryData(["teamhub", "private"]),
        ).toBeUndefined();
        expect(readRoomComposerDraft(scope).body).toBe("");
        expect(
          window.localStorage.getItem(
            "global-search-recent.v2:tenant-northstar",
          ),
        ).toBeNull();
        expect(closeDocumentSession.mock.calls).toEqual(
          identity.actors.map((actor) => [actor.id]),
        );
      });
    renderLogout(runtime, undefined, queryClient);
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(clearOutbox).toHaveBeenCalledOnce());
    expect(revoke).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Log out" })).toBeDisabled();
    await act(async () => finishOutbox());
    await waitFor(() => expect(revoke).toHaveBeenCalledOnce());
    expect(screen.getByTestId("location")).not.toHaveTextContent("/login");
    expect(closeDocumentSession).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(["teamhub", "private"])).toBe("cached");
    expect(broadcast).not.toHaveBeenCalled();
    expect(disposeRecording).not.toHaveBeenCalled();
    await act(async () => finishLogout());
    await waitFor(() => expect(broadcast).toHaveBeenCalledOnce());
    expect(
      window.localStorage.getItem("global-search-recent.v2:tenant-northstar"),
    ).toBeNull();
    expect(
      window.localStorage.getItem(
        "library-recent-documents.v1:account-jenny.tenant-northstar",
      ),
    ).toBeNull();
    expect(
      window.localStorage.getItem(
        "wiki-recent-pages.v1:account-jenny.tenant-northstar",
      ),
    ).toBeNull();
    expect(
      window.localStorage.getItem(
        "linger:wiki-display:v1:tenant-northstar:account-jenny",
      ),
    ).toBeNull();
    expect(
      window.localStorage.getItem(
        "linger.models.lastComputer:tenant-northstar",
      ),
    ).toBeNull();
    expect(
      window.localStorage.getItem(
        "last-room.v1:account-jenny.tenant-northstar",
      ),
    ).toBeNull();
    expect(
      window.localStorage.getItem("room-snooze.v1:account-jenny.room-all"),
    ).toBeNull();
    expect(
      window.localStorage.getItem("meeting-resume.v1:account-jenny"),
    ).toBeNull();
    expect(window.localStorage.getItem(towerKey)).toBeNull();
    expect(window.localStorage.getItem(planKey)).toBeNull();
    expect(
      queryClient.getQueryData(["herdr-core", "status", "comp-1"]),
    ).toBeUndefined();
    expect(queryClient.getQueryData(["mail-canvas", "doc-1"])).toBeUndefined();
    expect(clearOutbox).toHaveBeenCalledWith(identity.account.id);
    expect(carriedMeetingSnapshot()).toBeUndefined();
    expect(disposeRecording).toHaveBeenCalledOnce();
  });

  it("does not retry ambiguous logout failures even when global mutation retries are enabled", async () => {
    const runtime = await testRuntime();
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();
    const revoke = vi.fn(() => {
      throw new Error("Response lost");
    });
    runtime.server.on("POST", "/v0/auth/logout", revoke);
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: 2, retryDelay: 0 } },
    });
    renderLogout(runtime, undefined, queryClient);
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(revoke).toHaveBeenCalledOnce();
  });

  it("asks in a modal dialog instead of window.confirm before discarding unsaved Document edits", async () => {
    const runtime = await testRuntime();
    const identity = runtime.seed.identity;
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();
    const revoke = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/auth/logout", revoke);
    documentEditsUnsaved = true;
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderLogout(runtime);

    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    expect(confirm).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", {
      name: "Unsaved Document edits",
    });
    expect(dialog).toHaveTextContent(LOGOUT_UNSAVED_DOCUMENT_MESSAGE);
    expect(revoke).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Log out" })).toBeEnabled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    expect(
      screen.queryByRole("dialog", { name: "Unsaved Document edits" }),
    ).toBeNull();
    expect(revoke).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    expect(confirm).not.toHaveBeenCalled();
    const reopened = screen.getByRole("dialog", {
      name: "Unsaved Document edits",
    });
    fireEvent.click(
      within(reopened).getByRole("button", { name: "Log out anyway" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/login$/),
    );
    expect(revoke).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(closeDocumentSession.mock.calls).toEqual(
        identity.actors.map((actor) => [actor.id]),
      ),
    );
  });

  it("drops the interrupted page so the next sign-in does not reopen it", async () => {
    const runtime = await testRuntime();
    runtime.server.on("POST", "/v0/auth/logout", () => undefined);
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();
    rememberInterruptedPage("/t/tenant-northstar/settings/security");
    renderLogout(runtime, "/t/tenant-northstar/settings/security");

    fireEvent.click(screen.getByRole("button", { name: "Log out" }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/login$/),
    );
    expect(takeInterruptedPage()).toBeNull();
  });
  it("asks before clearing a draft whose editor closed while offline", async () => {
    const runtime = await testRuntime();
    const revoke = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/auth/logout", revoke);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const session = registerOpenDocumentSession({
      actorId: runtime.seed.identity.actors[0]!.id,
      documentId: "offline-mail",
      hasUnsavedChanges: () => true,
      close: async () => undefined,
    });
    session.unregister();
    renderLogout(runtime);
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Unsaved Document edits",
    });
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    expect(revoke).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Log out" })).toBeEnabled(),
    );
    await deleteRoomDocumentLocalCopies({
      actorIds: [runtime.seed.identity.actors[0]!.id],
      documentId: "offline-mail",
    });
  });

  it("keeps the account and outbox when the local check fails and logout is canceled", async () => {
    const runtime = await testRuntime();
    const revoke = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/auth/logout", revoke);
    const clear = vi
      .spyOn(browserRoomMessageOutbox, "clearAccount")
      .mockResolvedValue();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    vi.stubGlobal("indexedDB", {
      databases: async () => {
        throw new Error("unavailable");
      },
    });
    try {
      renderLogout(runtime);
      fireEvent.click(screen.getByRole("button", { name: "Log out" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Unsaved Document edits",
      });
      expect(dialog).toHaveTextContent("Couldn't check");
      expect(confirm).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
      expect(clear).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
      expect(isDesktopLocalAccountSignedOut()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects an external return destination", async () => {
    const runtime = await testRuntime();
    runtime.server.on("POST", "/v0/auth/logout", () => undefined);
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();
    renderLogout(
      runtime,
      "/start?return_to=https%3A%2F%2Fevil.example%2Fconnect-computer%3Fx%3D1",
    );
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/login$/),
    );
  });

  it("keeps the Session active when explicit logout cannot clear the local Outbox", async () => {
    const runtime = await testRuntime();
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockRejectedValue(
      new Error("IndexedDB transaction aborted."),
    );

    renderLogout(runtime, "/t/tenant-northstar/settings/account");
    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));

    expect(
      await screen.findByText("Could not confirm logout. Please retry."),
    ).toBeVisible();
    expect(runtime.server.requestsTo("POST", "/v0/auth/logout")).toHaveLength(
      0,
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/account",
    );
  });

  it("stops active Bot FM audio and clears session notices on logout", async () => {
    const stop = vi.fn();
    setBotFmAudioEngineLoaderForTest(async () => ({
      createBotFmAudioEngine: () => ({
        start: vi.fn(async () => "playing" as const),
        resume: vi.fn(async () => "playing" as const),
        updateConfig: vi.fn(),
        playEarcon: vi.fn(async () => "playing" as const),
        playVoiceDrop: vi.fn(async () => true),
        stop,
        getStatus: () => "playing" as const,
      }),
    }));

    await enableBotFm();
    await dispatchBotFmActivityEvent({
      kind: "working",
      summary: "Private workspace activity",
      nowMs: 1_700_000_000_000,
    });
    expect(getBotFmState().enabled).toBe(true);
    expect(getBotFmState().lastEvent?.label).toBe("Private workspace activity");
    showToast({
      message: "Archived",
      action: { label: "Undo", onClick: vi.fn() },
    });

    const runtime = await testRuntime();
    runtime.server.on("POST", "/v0/auth/logout", () => {
      return new Response(null, { status: 204 });
    });
    renderLogout(runtime);
    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));

    expect(await screen.findByText("Signed out")).toBeInTheDocument();
    await waitFor(() => {
      expect(getBotFmState().enabled).toBe(false);
    });
    expect(getBotFmState().lastEvent).toBeNull();
    expect(getBotFmState().lastDjDropText).toBeNull();
    expect(getToastsSnapshot()).toHaveLength(0);
    expect(stop).toHaveBeenCalled();
  });
});
async function testRuntime() {
  const runtime = createTestTeamHubRuntime();
  openDocumentSessions([
    ...runtime.seed.identity.actors.map((actor) => actor.id),
    "actor-signed-out",
  ]);
  return runtime;
}
function LogoutProbe() {
  const logout = useLogout({
    returnTo:
      new URLSearchParams(useLocation().search).get("return_to") ?? undefined,
  });
  return (
    <>
      <button
        disabled={logout.isPending}
        onClick={() => {
          logout.mutate();
          logout.mutate();
        }}
      >
        Log out
      </button>
      {logout.error ? (
        <p role="alert">Could not confirm logout. Please retry.</p>
      ) : null}
      <LogoutConfirmationDialog />
    </>
  );
}
function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}
function renderLogout(
  runtime: Awaited<ReturnType<typeof testRuntime>>,
  initialEntry = "/t/tenant-northstar/settings/account",
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/login" element={<p>Signed out</p>} />
            <Route path="*" element={<LogoutProbe />} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}
