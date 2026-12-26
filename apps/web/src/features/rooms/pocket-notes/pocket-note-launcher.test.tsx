import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { MemoryRouter } from "react-router";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubPocketNote,
  TeamHubPocketNotePage,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { VoiceModeEvent } from "../chat/voice-mode/voice-mode-controller";
import { setOpenVoiceModeForTest } from "../chat/voice-mode/voice-mode-transport";
import { closePocketNote } from "./pocket-note-hold";
import { PocketNoteHost } from "./pocket-note-host";
import { PocketNoteLauncher } from "./pocket-note-launcher";
import { setPocketNoteTimingsForTest } from "./pocket-note-panel";

const voice = {
  open: vi.fn(),
  // Draining the last words takes a moment, as it does against a real Runtime.
  close: vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 40))),
  receive: undefined as ((event: VoiceModeEvent) => void) | undefined,
};

beforeEach(() => {
  setOpenVoiceModeForTest(voice.open as never);
  setPocketNoteTimingsForTest({
    autosaveDelayMs: 15,
    copiedFeedbackMs: 15,
    todayMarkMs: 15,
  });
  closePocketNote();
  // JSDOM has no text-range layout; browser coverage exercises caret scrolling.
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  voice.receive = undefined;
  voice.close.mockClear();
  voice.open
    .mockReset()
    .mockImplementation(
      async (input: { receive: (event: VoiceModeEvent) => void }) => {
        voice.receive = input.receive;
        return { commit: async () => undefined, close: voice.close };
      },
    );
});

afterEach(() => {
  vi.useRealTimers();
});

const page: TeamHubPocketNotePage = {
  items: [
    {
      date: "2026-09-30",
      text: "Yesterday's idea",
      updated_at: "2026-09-30T10:00:00Z",
    },
  ],
  page: { has_more: false },
  today: "2026-10-01",
};

/** The TeamHub answers a test depends on, keyed by the call they stand for. */
interface PocketNoteRoutes {
  deletePocketNote?: (tenantId: string, date: string) => unknown;
  getVoiceMediaPolicy?: () => unknown;
  getVoiceSettings?: () => unknown;
  listPocketNotes: (
    tenantId: string,
    cursor: string | undefined,
  ) => Promise<TeamHubPocketNotePage>;
  putTodayPocketNote?: (
    tenantId: string,
    text: string,
  ) => Promise<TeamHubPocketNote> | undefined;
}

function renderLauncher(routes: PocketNoteRoutes, anotherMeRoomId?: string) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/me/pocket-notes",
    ({ params, query }) =>
      routes.listPocketNotes(
        params.tenantId!,
        query.get("cursor") ?? undefined,
      ),
  );
  const {
    deletePocketNote,
    getVoiceMediaPolicy,
    getVoiceSettings,
    putTodayPocketNote,
  } = routes;
  if (getVoiceSettings)
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-settings",
      getVoiceSettings,
    );
  if (putTodayPocketNote)
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/me/pocket-notes/today",
      ({ body, params }) =>
        putTodayPocketNote(params.tenantId!, (body as { text: string }).text),
    );
  if (deletePocketNote)
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/me/pocket-notes/{noteDate}",
      ({ params }) => deletePocketNote(params.tenantId!, params.noteDate!),
    );
  if (getVoiceMediaPolicy)
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      getVoiceMediaPolicy,
    );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <PocketNoteHost />
          <PocketNoteLauncher
            anotherMeRoomId={anotherMeRoomId}
            tenantId="tenant-1"
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function pasteText(editor: HTMLElement, text: string) {
  fireEvent.paste(editor, {
    clipboardData: {
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  });
}

describe("PocketNoteLauncher", () => {
  // Keep real lazy-module preparation outside the interaction wait budget.
  beforeAll(async () => {
    await import("./pocket-note-panel");
  }, 30_000);

  it("shows Pocket Notes as a labeled button with a tooltip", () => {
    renderLauncher({ listPocketNotes: vi.fn(async () => page) });
    const button = screen.getByRole("button", { name: "Pocket Notes" });
    expect(button).toHaveTextContent("Pocket Notes");
    expect(button).toHaveAttribute("title", "Pocket Notes");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps today's page open when the room button leaves", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/pocket-notes",
      async () => page,
    );
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <PocketNoteHost />
            <PocketNoteLauncher tenantId="tenant-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    expect(
      await screen.findByRole("textbox", { name: "Today’s note" }),
    ).toBeVisible();

    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <PocketNoteHost />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("textbox", { name: "Today’s note" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Pocket Notes" }),
    ).not.toBeInTheDocument();
  });

  it("positions the floating panel below its trigger aligned with the sidebar left edge instead of overlapping chat", async () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 800,
    });
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () =>
        Promise.resolve(page),
      );
      const { container } = render(
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <PocketNoteHost />
              <nav className="app-secondary-navigation">
                <PocketNoteLauncher tenantId="tenant-1" />
              </nav>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const sidebar = container.querySelector(".app-secondary-navigation")!;
      vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue(
        new DOMRect(60, 0, 260, 800),
      );
      const button = screen.getByRole("button", { name: "Pocket Notes" });
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue(
        new DOMRect(220, 14, 28, 28),
      );

      fireEvent.click(button);
      const dialog = await screen.findByRole("dialog", {
        name: "Pocket notes",
      });
      // Left aligns to the sidebar column (60px), staying clear of the chat
      // canvas and centered date dividers (starting around x >= 424px).
      expect(dialog.style.left).toBe("60px");
      expect(dialog.style.top).toBe("50px");
      expect(dialog.style.width).toBe("360px");
      expect(dialog.style.height).toBe("440px");
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalHeight,
      });
    }
  });

  it("re-clamps across desktop, narrow mobile, landscape, and 200% zoom resizes without losing drafts or duplicating PUTs", async () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    const setViewport = (width: number, height: number) => {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: width,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: height,
      });
    };
    const putTodayPocketNote = vi.fn(
      async (_tenantId: string, text: string) => ({
        date: page.today,
        text,
        updated_at: "2026-10-01T02:00:00Z",
      }),
    );
    setViewport(1280, 800);
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () =>
        Promise.resolve(page),
      );
      runtime.server.on(
        "PUT",
        "/v0/tenants/{tenantId}/me/pocket-notes/today",
        ({ body, params }) =>
          putTodayPocketNote(params.tenantId!, (body as { text: string }).text),
      );
      const { container } = render(
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <PocketNoteHost />
              <nav className="app-secondary-navigation">
                <PocketNoteLauncher tenantId="tenant-1" />
              </nav>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      let sidebarRect = new DOMRect(60, 0, 260, 800);
      let triggerRect = new DOMRect(220, 14, 28, 28);
      const sidebar = container.querySelector(".app-secondary-navigation")!;
      vi.spyOn(sidebar, "getBoundingClientRect").mockImplementation(
        () => sidebarRect,
      );
      const button = screen.getByRole("button", { name: "Pocket Notes" });
      vi.spyOn(button, "getBoundingClientRect").mockImplementation(
        () => triggerRect,
      );

      fireEvent.click(button);
      const dialog = await screen.findByRole("dialog", {
        name: "Pocket notes",
      });
      const editor = await screen.findByRole("textbox", {
        name: "Today’s note",
      });

      expect(dialog.style.left).toBe("60px");
      expect(dialog.style.top).toBe("50px");
      expect(dialog.style.width).toBe("360px");
      expect(dialog.style.height).toBe("440px");

      setPocketNoteTimingsForTest(null);
      vi.useFakeTimers();
      pasteText(editor, "Draft survives desktop to narrow resize");

      // Crossing below md hides the sidebar inside the mobile drawer (0x0 rects).
      setViewport(320, 568);
      sidebarRect = new DOMRect(0, 0, 0, 0);
      triggerRect = new DOMRect(0, 0, 0, 0);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(dialog.style.left).toBe("12px");
      expect(dialog.style.top).toBe("12px");
      expect(dialog.style.width).toBe("296px");
      expect(dialog.style.height).toBe("440px");

      setViewport(360, 640);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(dialog.style.left).toBe("12px");
      expect(dialog.style.top).toBe("12px");
      expect(dialog.style.width).toBe("336px");
      expect(dialog.style.height).toBe("440px");

      setViewport(568, 320);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(dialog.style.left).toBe("104px");
      expect(dialog.style.top).toBe("12px");
      expect(dialog.style.width).toBe("360px");
      expect(dialog.style.height).toBe("296px");

      setViewport(640, 400);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(dialog.style.left).toBe("12px");
      expect(dialog.style.top).toBe("12px");
      expect(dialog.style.width).toBe("360px");
      expect(dialog.style.height).toBe("376px");

      // Simulate NavigationDrawer restoring desktop sidebar layout after the resize event.
      setViewport(1280, 800);
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      sidebarRect = new DOMRect(60, 0, 260, 800);
      triggerRect = new DOMRect(220, 14, 28, 28);
      await act(() => vi.advanceTimersByTimeAsync(20));

      expect(dialog.style.left).toBe("60px");
      expect(dialog.style.top).toBe("50px");
      expect(dialog.style.width).toBe("360px");
      expect(dialog.style.height).toBe("440px");

      expect(screen.getByRole("textbox", { name: "Today’s note" })).toBe(
        editor,
      );
      expect(editor).toHaveTextContent(
        "Draft survives desktop to narrow resize",
      );
      expect(putTodayPocketNote).not.toHaveBeenCalled();

      await act(() => vi.advanceTimersByTimeAsync(801));
      vi.useRealTimers();

      await waitFor(() => expect(putTodayPocketNote).toHaveBeenCalledTimes(1));
      expect(putTodayPocketNote).toHaveBeenCalledWith(
        "tenant-1",
        "Draft survives desktop to narrow resize",
      );
      expect(await screen.findByText("Saved")).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalHeight,
      });
    }
  });

  it("opens on today's blank page and autosaves what the Human writes", async () => {
    const putTodayPocketNote = vi.fn(
      async (_tenantId: string, text: string) => ({
        date: "2026-10-01",
        text,
        updated_at: "2026-10-01T02:00:00Z",
      }),
    );
    renderLauncher({
      listPocketNotes: vi.fn(async () => page),
      putTodayPocketNote,
    });

    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    const editor = await screen.findByRole("textbox", {
      name: "Today’s note",
    });
    expect(editor).toHaveTextContent("");
    expect(screen.getByText("Today · Oct 1")).toBeInTheDocument();

    pasteText(editor, "Buy milk");
    await waitFor(() =>
      expect(putTodayPocketNote).toHaveBeenCalledWith("tenant-1", "Buy milk"),
    );
    expect(putTodayPocketNote).toHaveBeenCalledTimes(1);
  });

  it("keeps the latest words saved when an earlier autosave is slow", async () => {
    let releaseFirst = () => {};
    const firstSave = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let storedText = "";
    const putTodayPocketNote = vi.fn(
      async (_tenantId: string, text: string) => {
        if (text === "First draft") await firstSave;
        storedText = text;
        return {
          date: page.today,
          text,
          updated_at: "2026-10-01T02:00:00Z",
        };
      },
    );
    renderLauncher({
      listPocketNotes: vi.fn(async () => page),
      putTodayPocketNote,
    });
    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    const editor = await screen.findByRole("textbox", {
      name: "Today’s note",
    });
    vi.useFakeTimers();

    pasteText(editor, "First draft");
    await act(() => vi.advanceTimersByTimeAsync(801));
    expect(putTodayPocketNote).toHaveBeenCalledWith("tenant-1", "First draft");

    pasteText(editor, " with the final detail");
    await act(() => vi.advanceTimersByTimeAsync(801));
    await act(async () => {
      releaseFirst();
      await vi.advanceTimersByTimeAsync(1);
    });
    vi.useRealTimers();

    await waitFor(() =>
      expect(storedText).toBe("First draft with the final detail"),
    );
    expect(editor).toHaveTextContent("First draft with the final detail");
    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });

  it.each(["Close notes", "All notes", "Pocket Notes", "Escape", "outside"])(
    "keeps failed changes editable when %s is requested",
    async (action) => {
      let failing = true;
      let storedText = "";
      const putTodayPocketNote = vi.fn(
        async (_tenantId: string, text: string) => {
          if (failing) throw new Error("Connection unavailable");
          storedText = text;
          return {
            date: page.today,
            text,
            updated_at: "2026-10-01T02:00:00Z",
          };
        },
      );
      renderLauncher({
        listPocketNotes: vi.fn(async () => page),
        putTodayPocketNote,
      });
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      const editor = await screen.findByRole("textbox", {
        name: "Today’s note",
      });
      vi.useFakeTimers();
      pasteText(editor, "Keep these words");
      await act(() => vi.advanceTimersByTimeAsync(801));
      vi.useRealTimers();
      await screen.findByText(/Couldn’t save/);

      if (action === "Escape") {
        fireEvent.keyDown(document, { key: "Escape" });
      } else if (action === "outside") {
        fireEvent.pointerDown(document.body);
      } else {
        fireEvent.click(screen.getByRole("button", { name: action }));
      }
      await waitFor(() => expect(putTodayPocketNote).toHaveBeenCalledTimes(2));

      expect(
        screen.getByRole("textbox", { name: "Today’s note" }),
      ).toHaveTextContent("Keep these words");
      failing = false;
      fireEvent.click(
        screen.getByRole("button", { name: "Retry saving note" }),
      );
      await waitFor(() => expect(storedText).toBe("Keep these words"));
      expect(await screen.findByText("Saved")).toBeInTheDocument();
    },
  );

  it("waits for every edit made during a save before closing", async () => {
    let releaseFirst = () => {};
    const firstSave = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const putTodayPocketNote = vi.fn(
      async (_tenantId: string, text: string) => {
        if (text === "First draft") await firstSave;
        return {
          date: page.today,
          text,
          updated_at: "2026-10-01T02:00:00Z",
        };
      },
    );
    renderLauncher({
      listPocketNotes: vi.fn(async () => page),
      putTodayPocketNote,
    });
    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    const editor = await screen.findByRole("textbox", {
      name: "Today’s note",
    });
    vi.useFakeTimers();
    pasteText(editor, "First draft");
    await act(() => vi.advanceTimersByTimeAsync(801));
    fireEvent.click(screen.getByRole("button", { name: "Close notes" }));
    expect(editor).toBeVisible();

    pasteText(editor, " with one more detail");
    await act(() => vi.advanceTimersByTimeAsync(801));
    expect(putTodayPocketNote).toHaveBeenCalledTimes(1);
    await act(async () => {
      releaseFirst();
      await vi.advanceTimersByTimeAsync(1);
    });
    vi.useRealTimers();

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(putTodayPocketNote).toHaveBeenCalledTimes(2);
    expect(putTodayPocketNote).toHaveBeenLastCalledWith(
      "tenant-1",
      "First draft with one more detail",
    );
  });

  it("clears failed-save feedback when the edit is undone", async () => {
    const putTodayPocketNote = vi.fn(async () => {
      throw new Error("Connection unavailable");
    });
    renderLauncher({
      listPocketNotes: vi.fn(async () => page),
      putTodayPocketNote,
    });
    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    const editor = await screen.findByRole("textbox", {
      name: "Today’s note",
    });
    vi.useFakeTimers();
    pasteText(editor, "Unsent edit");
    await act(() => vi.advanceTimersByTimeAsync(801));
    vi.useRealTimers();
    await screen.findByRole("button", { name: "Retry saving note" });

    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });

    expect(editor).toHaveTextContent("");
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Retry saving note" }),
    ).not.toBeInTheDocument();
  });

  it("lists every page and opens a past day read-only", async () => {
    renderLauncher({
      listPocketNotes: vi.fn(async () => page),
      putTodayPocketNote: vi.fn(),
    });

    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    fireEvent.click(await screen.findByRole("button", { name: "All notes" }));
    expect(screen.getByRole("button", { name: /Today/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Sep 30/ }));

    expect(screen.getByText("Yesterday's idea")).toBeInTheDocument();
    expect(screen.getByText("Read only")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("loads earlier notes by the page cursor", async () => {
    const listPocketNotes = vi.fn(
      async (_tenantId: string, cursor: string | undefined) =>
        cursor
          ? {
              ...page,
              items: [
                {
                  date: "2026-09-01",
                  text: "Older idea",
                  updated_at: "2026-09-01T10:00:00Z",
                },
              ],
            }
          : { ...page, page: { has_more: true, next_cursor: "2026-09-30" } },
    );
    renderLauncher({ listPocketNotes });

    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    fireEvent.click(await screen.findByRole("button", { name: "All notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Load earlier notes" }));
    await waitFor(() =>
      expect(listPocketNotes).toHaveBeenLastCalledWith(
        "tenant-1",
        "2026-09-30",
      ),
    );
    expect(await screen.findByRole("button", { name: /^Sep 1/ })).toBeVisible();
  });

  it("deletes a past day from its All notes card after confirming, but never today", async () => {
    const deletePocketNote = vi.fn(async () => undefined);
    renderLauncher({
      deletePocketNote,
      listPocketNotes: vi.fn(async () => page),
      putTodayPocketNote: vi.fn(),
    });

    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    fireEvent.click(await screen.findByRole("button", { name: "All notes" }));
    // Today's page stays editable and has nothing to delete.
    expect(
      screen.queryByRole("button", { name: "Delete Today" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Delete Sep 30/ }));
    expect(deletePocketNote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(deletePocketNote).toHaveBeenCalledWith("tenant-1", "2026-09-30"),
    );
    await waitFor(() =>
      expect(screen.queryByText("Yesterday's idea")).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /Today/ })).toBeInTheDocument();
  });

  it("saves the last words when the notepad closes inside the autosave delay", async () => {
    const putTodayPocketNote = vi.fn(
      async (_tenantId: string, text: string) => ({
        date: "2026-10-01",
        text,
        updated_at: "2026-10-01T02:00:00Z",
      }),
    );
    renderLauncher({
      listPocketNotes: vi.fn(async () => page),
      putTodayPocketNote,
    });

    fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
    pasteText(
      await screen.findByRole("textbox", { name: "Today’s note" }),
      "One line before leaving",
    );
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(putTodayPocketNote).toHaveBeenCalledWith(
        "tenant-1",
        "One line before leaving",
      ),
    );
  });

  describe("dictation", () => {
    afterEach(() => vi.useRealTimers());
    const savedNote = () =>
      vi.fn(async (_tenantId: string, text: string) => ({
        date: "2026-10-01",
        text,
        updated_at: "2026-10-01T02:00:00Z",
      }));
    const dictationClient = (
      putTodayPocketNote: ReturnType<typeof savedNote>,
      supported = true,
    ) => ({
      listPocketNotes: vi.fn(async () => ({
        ...page,
        items: [
          {
            date: "2026-10-01",
            text: "First line",
            updated_at: "2026-10-01T01:00:00Z",
          },
          ...page.items,
        ],
      })),
      putTodayPocketNote,
      getVoiceMediaPolicy: vi.fn(async () => ({
        voice_media_supported: supported,
      })),
    });
    const hear = (event: VoiceModeEvent) => act(() => voice.receive?.(event));
    // The microphone control comes back at once on stop; the page turns
    // editable only after the last words drain.
    const editorReturns = async () => {
      await waitFor(() =>
        expect(
          document.querySelector('[contenteditable="true"]'),
        ).not.toBeNull(),
      );
      return screen.getByRole("textbox", { name: "Today’s note" });
    };

    it("keeps the note open while its voice key dialog handles pointer events", async () => {
      renderLauncher(
        {
          ...dictationClient(savedNote(), false),
          getVoiceMediaPolicy: async () => ({
            voice_available: true,
            voice_media_supported: false,
          }),
        },
        "room-another-me",
      );
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      const note = await screen.findByRole("dialog", { name: "Pocket notes" });
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));
      const dialog = await screen.findByRole("dialog", { name: "Soniox key" });
      const voiceSettingsLink = screen.getByRole("link", {
        name: "Voice settings",
      });

      fireEvent.pointerDown(dialog);
      expect(dialog).toBeInTheDocument();
      expect(note).toBeInTheDocument();
      fireEvent.pointerDown(voiceSettingsLink);
      expect(dialog).toBeInTheDocument();
      expect(note).toBeInTheDocument();

      const close = screen.getByRole("button", { name: "Close" });
      fireEvent.pointerDown(close);
      fireEvent.click(close);
      expect(dialog).not.toBeInTheDocument();
      expect(note).toBeInTheDocument();

      fireEvent.pointerDown(document.body);
      expect(note).not.toBeInTheDocument();
    });

    it("shows listening once the microphone is live, before transcription is ready", async () => {
      let ready!: () => void;
      voice.open.mockImplementation(
        async (input: {
          microphone?: (microphone: { setMuted: () => Promise<void> }) => void;
        }) => {
          input.microphone?.({ setMuted: async () => undefined });
          await new Promise<void>((resolve) => {
            ready = resolve;
          });
          return { commit: async () => undefined, close: voice.close };
        },
      );
      renderLauncher(dictationClient(savedNote()), "room-another-me");
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));

      // The Runtime buffers this audio until its ASR stream opens.
      expect(await screen.findByText("Listening…")).toBeInTheDocument();
      expect(screen.queryByText("Connecting…")).toBeNull();
      ready();
    });

    it("starts one paragraph per dictation and shows the words in progress in gray", async () => {
      const putTodayPocketNote = savedNote();
      renderLauncher(dictationClient(putTodayPocketNote), "room-another-me");
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));

      await waitFor(() => expect(voice.receive).toBeDefined());
      expect(voice.open).toHaveBeenCalledWith(
        expect.objectContaining({ roomId: "room-another-me" }),
      );
      expect(await screen.findByText("Listening…")).toBeInTheDocument();
      hear({ kind: "partial", text: "Tomorrow buy", endOffsetMs: 400 });
      const page = screen.getByRole("textbox", { name: "Today’s note" });
      expect(page).toHaveTextContent("First line Tomorrow buy");
      expect(screen.getByText("Tomorrow buy")).toHaveClass("text-app-ink/40");

      hear({
        kind: "turn",
        id: "t1",
        text: "Tomorrow buy milk",
        endOffsetMs: 900,
      });
      // The first turn of a dictation starts its own line.
      await waitFor(() =>
        expect(putTodayPocketNote).toHaveBeenCalledWith(
          "tenant-1",
          "First line\nTomorrow buy milk",
        ),
      );

      // Stopping keeps the unfinished sentence, continuing the same paragraph.
      hear({
        kind: "speech",
        id: "s2",
        text: "and eggs",
        endOffsetMs: 1400,
      });
      fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
      const editor = await editorReturns();
      expect(Array.from(editor.children, (node) => node.textContent)).toEqual([
        "First line",
        "Tomorrow buy milk and eggs",
      ]);
      // The caret comes back right after the dictated words.
      expect(editor).toHaveFocus();
      expect(window.getSelection()?.focusOffset).toBe(
        "Tomorrow buy milk and eggs".length,
      );
      expect(voice.close).toHaveBeenCalled();
    });

    it("stops dictation on the first Escape and closes on the second", async () => {
      const putTodayPocketNote = savedNote();
      renderLauncher(dictationClient(putTodayPocketNote), "room-another-me");
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));
      await waitFor(() => expect(voice.receive).toBeDefined());
      hear({
        kind: "speech",
        id: "s1",
        text: "Said before leaving",
        endOffsetMs: 500,
      });

      fireEvent.keyDown(document, { key: "Escape" });
      await editorReturns();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      await waitFor(() =>
        expect(putTodayPocketNote).toHaveBeenCalledWith(
          "tenant-1",
          "First line\nSaid before leaving",
        ),
      );
    });

    it("settles the last words before an outside click closes the notepad", async () => {
      const putTodayPocketNote = savedNote();
      renderLauncher(dictationClient(putTodayPocketNote), "room-another-me");
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));
      await waitFor(() => expect(voice.receive).toBeDefined());
      hear({ kind: "partial", text: "Last sentence", endOffsetMs: 300 });

      fireEvent.pointerDown(document.body);
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      await waitFor(() =>
        expect(putTodayPocketNote).toHaveBeenCalledWith(
          "tenant-1",
          "First line\nLast sentence",
        ),
      );
    });

    it("settles the last words when the notepad trigger closes it", async () => {
      const putTodayPocketNote = savedNote();
      renderLauncher(dictationClient(putTodayPocketNote), "room-another-me");
      const trigger = screen.getByRole("button", { name: "Pocket Notes" });
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));
      await waitFor(() => expect(voice.receive).toBeDefined());
      hear({ kind: "partial", text: "Quick aside", endOffsetMs: 300 });

      fireEvent.click(trigger);
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      await waitFor(() =>
        expect(putTodayPocketNote).toHaveBeenCalledWith(
          "tenant-1",
          "First line\nQuick aside",
        ),
      );
    });

    it("keeps the dictated words as said once dictation stops", async () => {
      const putTodayPocketNote = savedNote();
      renderLauncher(dictationClient(putTodayPocketNote), "room-another-me");
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));
      await waitFor(() => expect(voice.receive).toBeDefined());
      hear({
        kind: "turn",
        id: "t1",
        text: "um so tomorrow send the quote",
        endOffsetMs: 900,
      });
      fireEvent.click(screen.getByRole("button", { name: "Stop dictation" }));

      const editor = await editorReturns();
      expect(Array.from(editor.children, (node) => node.textContent)).toEqual([
        "First line",
        "um so tomorrow send the quote",
      ]);
      expect(screen.queryByText("Tidying…")).toBeNull();
      expect(screen.queryByRole("button", { name: /Auto-tidy/ })).toBeNull();
      await waitFor(() =>
        expect(putTodayPocketNote).toHaveBeenLastCalledWith(
          "tenant-1",
          "First line\num so tomorrow send the quote",
        ),
      );
    });

    it("offers no microphone without Another Me or server dictation", async () => {
      renderLauncher(dictationClient(savedNote(), false), "room-1");
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      await screen.findByRole("textbox", { name: "Today’s note" });
      await act(async () => undefined);
      expect(screen.queryByRole("button", { name: "Dictate" })).toBeNull();
    });

    it("dictates with the saved local speech model right after Linger starts instead of asking for a Soniox key", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let reported = false;
      const notYetReported = {
        voice_available: true,
        voice_media_supported: false,
        local_speech_enabled: true,
        local_speech_available: false,
        local_speech_ready: false,
        active_speech_provider: "none",
      };
      renderLauncher(
        {
          ...dictationClient(savedNote()),
          getVoiceMediaPolicy: () =>
            reported
              ? {
                  ...notYetReported,
                  voice_media_supported: true,
                  local_speech_available: true,
                  local_speech_ready: true,
                  active_speech_provider: "local",
                }
              : notYetReported,
          getVoiceSettings: () => ({
            keep_loaded_seconds: 900,
            language: "auto",
            local_computer_id: null,
            local_model_id: null,
            silence_timeout_seconds: 0,
            speech_provider: "local",
            use_gpu: true,
          }),
        },
        "room-another-me",
      );
      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));
      expect(
        await screen.findByText(
          "Waiting for speech recognition on this computer…",
        ),
      ).toBeInTheDocument();
      // The Computer reconnects and reports its local speech.
      reported = true;
      await vi.advanceTimersByTimeAsync(1_000);
      await waitFor(() => expect(voice.open).toHaveBeenCalledOnce());
      expect(screen.queryByRole("dialog", { name: "Soniox key" })).toBeNull();
    });

    it("shows Switch to Local Speech Model CTA on cloud ASR error and opens LocalQuickSetupPanel", async () => {
      const { VoiceModeFailureError } =
        await import("../chat/voice-mode/voice-mode-errors");
      voice.open.mockRejectedValueOnce(
        new VoiceModeFailureError(
          "Your Soniox balance or usage limit is used up.",
          "asr_balance_exhausted",
        ),
      );
      const runtime = createTestTeamHubRuntime();
      const computerId = runtime.seed.localComputers[0]!.computer_id;
      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => page)
        .on("GET", "/v0/tenants/{tenantId}/voice-media-policy", () => ({
          active_speech_provider: "cloud",
          local_speech_available: true,
          local_speech_enabled: true,
          local_speech_ready: false,
          soniox_key: { can_save: true, source: "stored" },
          voice_available: true,
          voice_media_supported: true,
          xai_key: { can_save: true, source: "none" },
        }))
        .on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
          keep_loaded_seconds: 900,
          language: "auto",
          local_computer_id: computerId,
          silence_timeout_seconds: 0,
          speech_provider: "auto" as const,
          use_gpu: true,
        }))
        .on(
          "GET",
          "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
          () => ({
            available: true,
            computer: {
              computer_id: computerId,
              display_name: "Studio Mac",
              status: "online" as const,
            },
            models: [],
            observed_at: "2026-12-01T10:00:00Z",
            viewer_is_owner: true,
          }),
        );

      render(
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <PocketNoteHost />
              <PocketNoteLauncher
                anotherMeRoomId="room-another-me"
                tenantId="tenant-1"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
      fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveAttribute("data-pocket-dictation-error", "");
      expect(alert).toHaveTextContent(
        "Your Soniox balance or usage limit is used up.",
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Switch to Local Speech Model" }),
      );
      expect(await screen.findByRole("tab", { name: "Local" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    it("omits Switch to Local Speech CTA on SaaS, local ASR failure, and mic failure", async () => {
      const { VoiceModeFailureError } =
        await import("../chat/voice-mode/voice-mode-errors");
      const localEnabledPolicy = {
        active_speech_provider: "cloud" as const,
        local_speech_available: true,
        local_speech_enabled: true,
        local_speech_ready: false,
        soniox_key: { can_save: true, source: "stored" as const },
        voice_available: true,
        voice_media_supported: true,
        xai_key: { can_save: true, source: "none" as const },
      };

      const scenarios = [
        {
          error: new VoiceModeFailureError(
            "Your Soniox balance or usage limit is used up.",
            "asr_balance_exhausted",
          ),
          expectedText: "Your Soniox balance or usage limit is used up.",
          policy: {
            ...localEnabledPolicy,
            local_speech_available: false,
            local_speech_enabled: false,
          },
        },
        {
          error: new VoiceModeFailureError(
            "The speech model on this computer failed to load.",
            "local_asr_model_failed",
          ),
          expectedText: "The speech model on this computer failed to load.",
          policy: localEnabledPolicy,
        },
        {
          error: new DOMException("Permission denied", "NotAllowedError"),
          expectedText: "Microphone permission was denied",
          policy: localEnabledPolicy,
        },
      ];

      for (const scenario of scenarios) {
        voice.open.mockRejectedValueOnce(scenario.error);
        const view = render(
          <QueryClientProvider client={new QueryClient()}>
            <TeamHubRuntimeProvider
              runtime={(() => {
                const runtime = createTestTeamHubRuntime();
                runtime.server
                  .on(
                    "GET",
                    "/v0/tenants/{tenantId}/me/pocket-notes",
                    () => page,
                  )
                  .on(
                    "GET",
                    "/v0/tenants/{tenantId}/voice-media-policy",
                    () => scenario.policy,
                  );
                return runtime;
              })()}
            >
              <MemoryRouter>
                <PocketNoteHost />
                <PocketNoteLauncher
                  anotherMeRoomId="room-another-me"
                  tenantId="tenant-1"
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Pocket Notes" }));
        fireEvent.click(await screen.findByRole("button", { name: "Dictate" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
          scenario.expectedText,
        );
        expect(
          screen.queryByRole("button", { name: /Switch to Local Speech/ }),
        ).toBeNull();
        view.unmount();
        closePocketNote();
      }
    });
  });
});
