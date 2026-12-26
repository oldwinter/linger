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
import { createMemoryRouter, RouterProvider } from "react-router";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { TeamHubEventSync } from "@/features/rooms/event-sync";
import { LibraryLayout } from "@/features/library/library-layout";
import {
  clearRoomDrafts,
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";
import { seedRoomUpload } from "@/test/document-scenarios";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMemoryEntry,
  TeamHubMessage,
  TeamHubMessageCreateInput,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { commonMessages } from "@/i18n/common.messages";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { meetingPath } from "./meeting-routes";
import { MeetingPage } from "./meeting-page";
import { meetingsMessages as m } from "./meetings.messages";

beforeAll(async () => {
  // Exercise the real preview without timing its cold module transform.
  await import("@/components/read-only-blocknote-document");
});

function meetingEntry(
  overrides: Partial<TeamHubMemoryEntry> = {},
  summaryReady = false,
): TeamHubMemoryEntry {
  return {
    id: "meeting_012345678901234567890123",
    kind: "meeting",

    title: "Meeting 14-30-05",
    path: "Meetings/2026/09/23/Meeting 14-30-05",
    content: "",
    summary: "",
    updated_at: "2026-09-23T07:00:00Z",
    meeting: {
      capture_id: "capture_meeting",
      started_at: "2026-09-23T06:30:05Z",
      recording_document_id: "audio",
      recording_version_id: "audio_v1",
      recording_filename: "recording.m4a",
      transcript_document_id: "document-meeting-transcript",
      transcript_version_id: "document-meeting-transcript-version-1",
      summary_ready: summaryReady,
    },
    ...overrides,
  };
}

/** Serves the given meetings from the list and by id. */
function serveMeetings(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  entries: TeamHubMemoryEntry[],
) {
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
    items: query.get("kind") === "meeting" ? entries : [],
  }));
  serveMemoryEntry(
    runtime,
    ({ params }) => entries.find((entry) => entry.id === params.entryId)!,
  );
}

/** Answers Memory entry reads. */
function serveMemoryEntry<Handler extends TestRouteHandler>(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  handler: Handler,
) {
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory/{entryId}", handler);
  return handler;
}

/** A summary with one trackable Action and two outcomes that are not Actions. */
const actionSummary = [
  "## Decisions And Outcomes",
  "",
  "- Decision: Ship the beta.",
  "- Completed: Cut the release branch.",
  "",
  "## Action Items",
  "",
  "- Action: Send the deck to Dana.",
].join("\n");

/** The seeded Another Me Chat and the Drafts key it owns. */
const anotherMeScope = {
  accountId: "account-jenny",
  roomId: "room-another-me",
  tenantId: "tenant-northstar",
};

/** The composer block a Track click stages for one Action. */
function actionDraft(entry: TeamHubMemoryEntry, action: string) {
  const link = new URL(
    meetingPath("tenant-northstar", entry.id),
    window.location.origin,
  ).toString();
  return `Track this action: ${action}\nFrom the meeting "Meeting · Sep 23, 14:30": ${link}`;
}

/** A summary with two Actions, the second carrying a sub-point. */
const checklistSummary = [
  "## Action Items",
  "",
  "- Action: Send the revised budget to Finance",
  "- Action: Book the follow-up review",
  "  - Confirm the room",
].join("\n");

let hasSavedClipboardDescriptor = false;
let originalClipboardDescriptor: PropertyDescriptor | undefined;

function restoreClipboard() {
  if (!hasSavedClipboardDescriptor) return;
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  hasSavedClipboardDescriptor = false;
  originalClipboardDescriptor = undefined;
}

/** Gives the page a Clipboard API and returns its writeText double. */
function stubClipboard(writeText: (value: string) => Promise<void>) {
  if (!hasSavedClipboardDescriptor) {
    originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    hasSavedClipboardDescriptor = true;
  }
  const writeTextDouble = vi.fn(writeText);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: writeTextDouble },
    writable: true,
  });
  return writeTextDouble;
}

afterEach(() => {
  vi.restoreAllMocks();
  restoreClipboard();
  window.sessionStorage.clear();
  window.localStorage.clear();
  clearRoomDrafts();
});

describe("MeetingPage", () => {
  it("lists every meeting page in the sidebar grouped by day, newest first", async () => {
    // 18:00 local time on 2026-09-23.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 23, 18));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const runtime = await loggedInRuntime();
    const paths = [
      "2026/09/22/Meeting 12-00-00",
      "2026/09/23/Meeting 08-00-00",
      "2026/09/10/Meeting 09-00-00",
      "2026/09/23/Meeting 14-30-05",
      "2026/09/20/Meeting 08-00-00",
    ];
    const items = paths.map((path, index) =>
      meetingEntry({
        id: `meeting_${String(index).padStart(24, "0")}`,
        path: `Meetings/${path}`,
      }),
    );
    const list = vi.fn<TestRouteHandler>(({ query }) =>
      query.get("kind") !== "meeting"
        ? { items: [] }
        : query.get("cursor") === "meetings-next"
          ? { items: items.slice(3) }
          : { items: items.slice(0, 3), next_cursor: "meetings-next" },
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", list);
    renderPage(runtime);
    fireEvent.click(screen.getByRole("button", { name: "Expand Meetings" }));
    const meetingsTree = await screen.findByRole("region", {
      name: "Meetings tree",
    });
    // Every meeting on every page, grouped by day with the newest day first.
    await within(meetingsTree).findByRole("region", {
      name: "Meetings on 2026-09-20",
    });
    expect(
      list.mock.calls.map(([request]) => ({
        params: request.params,
        query: Object.fromEntries(request.query),
      })),
    ).toContainEqual({
      params: { tenantId: "tenant-northstar" },
      query: { cursor: "meetings-next", kind: "meeting", limit: "100" },
    });
    expect(
      within(meetingsTree)
        .getAllByRole("region", { name: /^Meetings on / })
        .map((day) => day.getAttribute("aria-label")),
    ).toEqual([
      "Meetings on 2026-09-23",
      "Meetings on 2026-09-22",
      "Meetings on 2026-09-20",
      "Meetings on 2026-09-10",
    ]);
    // Within a day the newest meeting comes first.
    expect(
      within(
        within(meetingsTree).getByRole("region", {
          name: "Meetings on 2026-09-23",
        }),
      )
        .getAllByRole("link", { name: /^Meeting \d{4}-\d{2}-\d{2} / })
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual(["Meeting 2026-09-23 14:30:05", "Meeting 2026-09-23 08:00:00"]);
    expect(
      within(meetingsTree).queryByRole("link", { name: /^Past 7 days/ }),
    ).toBeNull();
    expect(
      within(meetingsTree).queryByRole("button", {
        name: /(?:Create|Upload|Import)/,
      }),
    ).toBeNull();
    expect(meetingsTree.querySelector('input[type="file"]')).toBeNull();
    // Sorting the presentation must not mutate the query cache's page order.
    expect(items.map((entry) => entry.path)).toEqual(
      paths.map((path) => `Meetings/${path}`),
    );
  });

  it("opens a meeting as one page: tabs on top, the recording closing Summary", async () => {
    // 16:00 local time on 2026-09-23: the meeting is today.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 8, 23, 16));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const runtime = await loggedInRuntime();
    const recording = await seedRoomUpload(runtime, "meeting-audio", {
      file: new File(["audio"], "recording.m4a", { type: "audio/mp4" }),
      representationFormat: "m4a",
    });
    const entry = meetingEntry({
      meeting: {
        ...meetingEntry().meeting!,
        recording_document_id: recording.id,
        recording_version_id: "version-meeting-audio",
      },
    });
    serveMeetings(runtime, [entry]);
    const download = vi.spyOn(runtime.client, "downloadDocumentVersion");
    const router = renderPage(runtime);
    const meetingsToggle = screen.getByRole("button", {
      name: "Expand Meetings",
    });
    expect(meetingsToggle.querySelector("svg")).not.toBeNull();
    fireEvent.click(meetingsToggle);
    fireEvent.click(
      await screen.findByRole("link", {
        name: "Meeting 2026-09-23 14:30:05",
      }),
    );
    expect(router.state.location.search).toBe(`?entry=${entry.id}`);
    const reader = await screen.findByRole("article", { name: "Meeting" });
    // The recording player reads its keys from this surface.
    expect(reader).toHaveAttribute("data-meeting-surface");
    expect(
      within(reader).getByRole("heading", {
        name: "Meeting · Sep 23, 14:30",
        level: 2,
      }),
    ).toBeVisible();
    // Secondary actions live in the Meeting actions menu so the title stays readable.
    fireEvent.click(
      within(reader).getByRole("button", { name: "Meeting actions" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "Ask the recording" }),
    ).toBeVisible();
    const hideItem = screen.getByRole("menuitem", {
      name: "Hide this meeting record",
    });
    expect(hideItem).toBeVisible();
    expect(hideItem).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(
      within(reader).getByRole("button", { name: "Meeting actions" }),
    );
    // The transcript carries the recording so the spoken line can follow it.
    expect(
      within(reader).getByRole("region", { name: "Meeting recording" }),
    ).toBeInTheDocument();
    const transcriptTab = within(reader).getByRole("tab", {
      name: "Transcript",
    });
    expect(transcriptTab).toHaveAttribute("aria-selected", "true");
    await waitFor(() =>
      expect(download).toHaveBeenCalledWith(
        "document-meeting-transcript-version-1",
        expect.anything(),
      ),
    );
    expect(
      await within(reader).findByRole("article", {
        name: "Read-only Markdown document",
      }),
    ).toHaveAttribute("data-editable", "false");
    expect(
      within(reader).getByRole("button", { name: "Download transcript.md" }),
    ).toBeInTheDocument();

    fireEvent.click(within(reader).getByRole("tab", { name: "Summary" }));
    expect(router.state.location.search).toContain("file=summary");
    expect(
      within(reader).getByText(/The summary is still being written\./),
    ).toBeVisible();
    const summaryPanel = within(reader).getByRole("tabpanel");
    expect(
      within(summaryPanel).getByRole("region", { name: "Meeting recording" }),
    ).toBeInTheDocument();
    // The recording carries its own playback speed, named as a speed.
    expect(
      within(summaryPanel).getByRole("combobox", {
        name: new RegExp(translate(m.playbackSpeed, { rate: ".+" })),
      }),
    ).toBeInTheDocument();
    expect(
      within(reader)
        .getByRole("tablist", { name: "Meeting views" })
        .compareDocumentPosition(
          within(summaryPanel).getByRole("region", {
            name: "Meeting recording",
          }),
        ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Meetings", level: 1 }),
    ).toBeVisible();
    // The meeting reads only; deleting removes it from the reader's Meetings.
    expect(
      within(reader).queryByRole("button", {
        name: /Edit|Rename|Move|Upload/,
      }),
    ).toBeNull();
    fireEvent.click(
      within(reader).getByRole("button", { name: "Meeting actions" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "Hide this meeting record" }),
    ).toHaveAttribute("data-voice-risk", "never");
  });

  it("shows the finished summary in the open reader as soon as TeamHub signals it", async () => {
    const runtime = await loggedInRuntime();
    const entries = [meetingEntry()];
    serveMeetings(runtime, entries);
    const router = renderPage(runtime, `?entry=${entries[0]!.id}&file=summary`);
    await screen.findByText(/The summary is still being written/);
    const location = router.state.location;
    entries[0] = meetingEntry(
      { content: "## Decisions\n\nThe release is approved." },
      true,
    );
    await act(async () =>
      runtime.events.emitSignal({
        type: "resource.invalidated",
        hint: {
          tenant_id: "tenant-northstar",
          resource: "meetings",
          id: "tenant-northstar",
        },
      }),
    );
    expect(await screen.findByText("The release is approved.")).toBeVisible();
    expect(screen.queryByText(/The summary is still being written/)).toBeNull();
    expect(router.state.location).toEqual(location);
  });

  it("adds summary only when ready and never sends it to the Document editor", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content:
          "---\ntype: session\ngenerated: internal-only\n---\n\n# Decisions\n\nThe meeting summary is ready.\n\n## CRM Evidence Cache\n\nInternal CRM evidence.\n\n### Client Candidates\n\nNone observed.\n\n## Workflow Evidence Cache\n\nInternal workflow evidence.\n\n## Runtime Evidence\n\nNo runtime evidence in bundle.\n\n## Subject Relation Note\n\nInternal authorization note.\n\n## Action Items\n\nConfirm the release.\n\n## Sources\n\nInternal source path.",
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    const router = renderPage(runtime, `?entry=${entry.id}&file=summary`);
    expect(
      await screen.findByRole("article", { name: "Meeting summary" }),
    ).toHaveAttribute("data-editable", "false");
    // The route names a meeting, so its collection opens to show it.
    expect(
      screen.getByRole("button", { name: "Collapse Meetings" }),
    ).toHaveAttribute("aria-expanded", "true");
    // The summary body renders from a lazy chunk after the article appears.
    expect(
      await screen.findByText("The meeting summary is ready."),
    ).toBeVisible();
    expect(screen.queryByText("CRM Evidence Cache")).toBeNull();
    expect(screen.queryByText("Internal CRM evidence.")).toBeNull();
    expect(screen.queryByText("Client Candidates")).toBeNull();
    expect(screen.queryByText("Workflow Evidence Cache")).toBeNull();
    expect(screen.queryByText("Runtime Evidence")).toBeNull();
    expect(screen.queryByText("Subject Relation Note")).toBeNull();
    expect(screen.queryByText("Internal source path.")).toBeNull();
    expect(screen.queryByText(/internal-only/)).toBeNull();
    // Not a Session page: no overview card.
    expect(
      screen.queryByRole("region", { name: "Meeting overview" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Table of contents" }));
    expect(
      await screen.findByRole("button", { name: "To-do list" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Document mode" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Meeting actions" }));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "AI follow-ups" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: "Turn to-dos into reminders",
      }),
    );
    expect(
      `${router.state.location.pathname}${router.state.location.search}`,
    ).toBe(`/t/tenant-northstar/library/meeting-reminders?entry=${entry.id}`);
  });

  it("keeps checked follow-ups for this meeting on this computer", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content:
          "## Action Items\n\n- Action: Send the recap\n- Action: Book the room\n",
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    const open = () => renderPage(runtime, `?entry=${entry.id}&file=summary`);
    open();
    const recap = await screen.findByRole("checkbox", {
      name: "Send the recap",
    });
    await waitFor(() => expect(recap).toBeEnabled());
    fireEvent.click(recap);
    expect(recap).toBeChecked();
    expect(screen.getByText("1 of 2 done")).toBeVisible();
    cleanup();
    open();
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", { name: "Send the recap" }),
      ).toBeChecked(),
    );
    expect(
      screen.getByRole("checkbox", { name: "Book the room" }),
    ).not.toBeChecked();
  });

  it("shows topic cards inside a Session page summary", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content:
          "---\ntype: Session\n---\n\n# Launch kickoff\n\n## Objective Summary\n\nScoped the first release [R1]. More detail.\n\n## Meeting Summary\n\n### Release plan [00:01:00 - 00:05:00]\n\n- Open source by October [R1].\n",
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}&file=summary`);
    const summary = await screen.findByRole("article", {
      name: "Meeting summary",
    });
    const overview = screen.getByRole("region", { name: "Meeting overview" });
    // The summary body renders from a lazy chunk after the overview appears.
    await waitFor(() =>
      expect(summary).toHaveTextContent("Scoped the first release."),
    );
    expect(overview).not.toHaveTextContent("Scoped the first release.");
    expect(overview).toHaveTextContent(
      "01Release plan00:01:00 – 00:05:00Open source by October.",
    );
    expect(summary.contains(overview)).toBeTruthy();
  });

  it("scrolls summary section links in place, shows missing-section feedback, and leaves private evidence as text", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content:
          "## Decisions\n\n[Direction](#direction-test)\n\n[Missing section](#missing)\n\n[Raw session](../../evidence/2026-09-09/sessions/room.md)\n\n[Session source](teamhub://documents/doc-one/versions/version-one)\n\n[Website](https://example.test/)\n\n##### Direction: Test\n\nDetails.",
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    const router = renderPage(runtime, `?entry=${entry.id}`);
    const article = await screen.findByRole("article", {
      name: "Meeting summary",
    });
    // The summary body renders from a lazy chunk after the article appears.
    expect(await within(article).findByText("Raw session")).toBeVisible();
    for (const name of ["Raw session", "Session source"]) {
      expect(within(article).queryByRole("link", { name })).toBeNull();
      expect(within(article).getByText(name)).toBeVisible();
    }
    expect(
      within(article).getByRole("link", { name: "Website" }),
    ).toHaveAttribute("href", "https://example.test/");
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    expect(
      fireEvent.click(within(article).getByRole("link", { name: "Direction" })),
    ).toBe(false);
    expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(router.state.location.search).toBe(`?entry=${entry.id}`);
    fireEvent.click(
      within(article).getByRole("link", { name: "Missing section" }),
    );
    expect(screen.getByText(/This section is unavailable/)).toHaveAttribute(
      "role",
      "alert",
    );
    expect(article).toBeVisible();
  });

  it("starts all sidebar collections collapsed without an open meeting", async () => {
    const runtime = await loggedInRuntime();
    renderPage(runtime);

    const sidebar = screen.getByRole("complementary", {
      name: "Library sidebar",
    });
    expect(
      within(sidebar).queryByRole("button", { name: "Expand Wiki" }),
    ).toBeNull();
    for (const label of ["Owned by Me", "Shared with me", "Meetings"]) {
      expect(
        within(sidebar).getByRole("button", { name: `Expand ${label}` }),
      ).toHaveAttribute("aria-expanded", "false");
    }
    expect(
      screen.queryByRole("button", { name: "Table of contents" }),
    ).toBeNull();
  });

  it("lists only rendered summary sections and navigates without editing the summary", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content:
          "---\ntitle: Outline meeting\n---\n#### Summary\n\nMeeting summary.\n\n##### Next step\n\nDo the work.\n\n```markdown\n## Not a section\n```\n\n#### Sources\n\n##### Private references\n\nDo not display.\n",
      },
      true,
    );
    const original = entry.content;
    serveMeetings(runtime, [entry]);
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    renderPage(runtime, `?entry=${entry.id}`);
    const article = await screen.findByRole("article", {
      name: "Meeting summary",
    });
    const button = screen.getByRole("button", { name: "Table of contents" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    const outline = await screen.findByRole("navigation", {
      name: "Document table of contents",
    });
    await waitFor(() =>
      expect(
        within(outline)
          .getAllByRole("button")
          .map((node) => node.textContent),
      ).toEqual(["Summary", "Next step"]),
    );
    expect(
      within(outline).getByRole("button", { name: "Summary" }),
    ).toHaveStyle({ paddingLeft: "8px" });
    const next = within(outline).getByRole("button", { name: "Next step" });
    expect(next).toHaveStyle({ paddingLeft: "20px" });
    fireEvent.click(next);
    expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(article).toContainElement(
      scroll.mock.instances.at(-1) as HTMLElement,
    );
    expect(article).toHaveAttribute("data-editable", "false");
    expect(entry.content).toBe(original);
    expect(screen.queryByRole("button", { name: "Document mode" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Close table of contents" }),
    );
    expect(
      screen.queryByRole("navigation", { name: "Document table of contents" }),
    ).toBeNull();
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  it("asks Another Me with this meeting's follow-ups ready to send", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content: "## Action Items\n\n- Action: Send the recap\n",
        path: "Meetings/2026/11/14/Meeting 09-05-00",
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    const router = renderPage(runtime, `?entry=${entry.id}`);
    fireEvent.click(
      await screen.findByRole("button", { name: "Ask Another Me" }),
    );
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-another-me/chat",
    );
    expect(router.state.location.state).toEqual({ focusComposer: true });
    expect(
      readRoomComposerDraft({
        accountId: "account-jenny",
        roomId: "room-another-me",
        tenantId: "tenant-northstar",
      }).body,
    ).toBe("Help me follow up on Meeting Nov 14, 09:05.\n\n- Send the recap");
  });

  it("replaces the open outline when changing meetings and handles summaries without headings", async () => {
    const runtime = await loggedInRuntime();
    serveMeetings(runtime, [
      meetingEntry(
        {
          id: "meeting_alpha",
          content: "## Alpha summary\n\nContent.",
        },
        true,
      ),
      meetingEntry(
        {
          id: "meeting_beta",
          path: "Meetings/2026/09/23/Meeting 16-00-00",
          content: "No sections yet.",
        },
        true,
      ),
    ]);
    const router = renderPage(runtime, "?entry=meeting_alpha");
    await screen.findByText("Content.");
    fireEvent.click(screen.getByRole("button", { name: "Table of contents" }));
    const outline = await screen.findByRole("navigation", {
      name: "Document table of contents",
    });
    expect(
      await within(outline).findByRole("button", { name: "Alpha summary" }),
    ).toBeVisible();
    await act(() =>
      router.navigate(
        "/t/tenant-northstar/library/meetings?entry=meeting_beta",
      ),
    );
    await screen.findByText("No sections yet.");
    const emptyOutline = await screen.findByRole("navigation", {
      name: "Document table of contents",
    });
    expect(await within(emptyOutline).findByText("No headings")).toBeVisible();
    expect(within(emptyOutline).queryByText("Alpha summary")).toBeNull();
    await act(() => router.navigate("/t/tenant-northstar/library/meetings"));
    expect(
      screen.queryByRole("button", { name: "Table of contents" }),
    ).toBeNull();
    expect(
      screen.queryByRole("navigation", { name: "Document table of contents" }),
    ).toBeNull();
  });

  it("stages an Action as an unsent Another Me draft and opens its Chat", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: actionSummary }, true);
    serveMeetings(runtime, [entry]);
    const router = renderPage(runtime, `?entry=${entry.id}&file=summary`);
    const track = await screen.findByRole("button", {
      name: translate(m.trackAction, { text: "Send the deck to Dana." }),
    });
    // Only Action items are trackable; the drawn-out decision stays plain.
    expect(
      screen.queryByRole("button", {
        name: translate(m.trackAction, { text: "Ship the beta." }),
      }),
    ).toBeNull();
    fireEvent.click(track);
    expect(readRoomComposerDraft(anotherMeScope).body).toBe(
      actionDraft(entry, "Send the deck to Dana."),
    );
    expect(await screen.findByText("Another Me chat")).toBeVisible();
    expect(router.state.location.state).toEqual({ focusComposer: true });
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-another-me/chat",
    );
  });

  it("keeps an existing Another Me draft and appends the action to it", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: actionSummary }, true);
    serveMeetings(runtime, [entry]);
    writeRoomComposerDraft(anotherMeScope, {
      body: "Ask about the venue.",
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });
    renderPage(runtime, `?entry=${entry.id}&file=summary`);
    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(m.trackAction, { text: "Send the deck to Dana." }),
      }),
    );
    expect(readRoomComposerDraft(anotherMeScope).body).toBe(
      `Ask about the venue.\n\n${actionDraft(entry, "Send the deck to Dana.")}`,
    );
  });

  it("hides Track when the Another Me has no actor", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: actionSummary }, true);
    serveMeetings(runtime, [entry]);
    const anotherMe = vi.fn<TestRouteHandler>(() => ({
      room_id: "room-another-me",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/another-me", anotherMe);
    renderPage(runtime, `?entry=${entry.id}&file=summary`);
    await waitFor(() => expect(anotherMe).toHaveBeenCalled());
    await act(async () => {});
    expect(
      screen.queryByRole("button", {
        name: new RegExp(`^${translate(m.trackAction, { text: ".*" })}`),
      }),
    ).toBeNull();
  });

  it("copies the meeting's Actions as a Markdown checklist", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: checklistSummary }, true);
    serveMeetings(runtime, [entry]);
    const writeText = stubClipboard(() => Promise.resolve());
    renderPage(runtime, `?entry=${entry.id}&file=summary`);

    fireEvent.click(
      await screen.findByRole("button", { name: "Copy actions" }),
    );

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          "- [ ] Send the revised budget to Finance",
          "- [ ] Book the follow-up review",
          "  - [ ] Confirm the room",
        ].join("\n"),
      ),
    );
    expect(
      await screen.findByText(translate(commonMessages.copied)),
    ).toBeVisible();
  });

  it("says when copying the actions fails instead of claiming success", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: checklistSummary }, true);
    serveMeetings(runtime, [entry]);
    stubClipboard(() => Promise.reject(new Error("Not allowed")));
    renderPage(runtime, `?entry=${entry.id}&file=summary`);

    fireEvent.click(
      await screen.findByRole("button", { name: "Copy actions" }),
    );

    expect(
      await screen.findByText(translate(m.copyFailedSelectActions)),
    ).toBeVisible();
    expect(screen.queryByText(translate(commonMessages.copied))).toBeNull();
  });

  it("opens a meeting that ended with no decision on the last words", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content: [
          "## Decisions And Outcomes",
          "",
          "- Completed: The brief is written.",
          "",
          "## Action Items",
          "",
          "- Action: Send the deck.",
        ].join("\n"),
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    defineGlobalProperty(HTMLElement.prototype, "scrollHeight", {
      get: () => 900,
    });
    renderPage(runtime, `?entry=${entry.id}`);
    expect(
      await screen.findByRole("tab", { name: "Transcript" }),
    ).toHaveAttribute("aria-selected", "true");
    await screen.findByRole("article", {
      name: "Read-only Markdown document",
    });
    await waitFor(() =>
      expect(
        document.querySelector<HTMLElement>("[data-meeting-scroll]")?.scrollTop,
      ).toBe(900),
    );
  });

  it("still opens a meeting that wrote a decision on its summary", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content: "## Decisions And Outcomes\n\n- Decision: Ship the beta.\n",
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}`);
    expect(await screen.findByRole("tab", { name: "Summary" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("copies the meeting's link with the app's origin", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    const writeText = stubClipboard(() => Promise.resolve());
    renderPage(runtime, `?entry=${entry.id}`);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.copyLink) }),
    );

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        new URL(
          meetingPath("tenant-northstar", entry.id),
          window.location.origin,
        ).toString(),
      ),
    );
    expect(
      await screen.findByText(translate(commonMessages.copied)),
    ).toBeVisible();
  });

  it("says when copying the link fails instead of claiming success", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    stubClipboard(() => Promise.reject(new Error("Not allowed")));
    renderPage(runtime, `?entry=${entry.id}`);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.copyLink) }),
    );

    expect(await screen.findByText(translate(m.copyFailed))).toBeVisible();
    expect(screen.queryByText(translate(commonMessages.copied))).toBeNull();
  });

  it("keeps the transcript you are reading when the summary arrives", async () => {
    const runtime = await loggedInRuntime();
    const entries = [meetingEntry()];
    serveMeetings(runtime, entries);
    const { queryClient, router } = mountMeetingPage(
      runtime,
      `?entry=${entries[0]!.id}`,
    );
    const panel = await screen.findByRole("tabpanel");
    expect(screen.getByRole("tab", { name: "Transcript" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.wheel(panel);
    await waitFor(() =>
      expect(router.state.location.search).toContain("file=transcript"),
    );

    entries[0] = meetingEntry(
      { content: "# Meeting\n\nWe shipped the beta." },
      true,
    );
    await queryClient.invalidateQueries();
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Transcript" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    expect(screen.queryByText("We shipped the beta.")).toBeNull();
    expect(
      screen.queryByText(/The summary is still being written\./),
    ).toBeNull();
  });

  it("opens the summary when it arrives if the transcript was not being read", async () => {
    const runtime = await loggedInRuntime();
    const entries = [meetingEntry()];
    serveMeetings(runtime, entries);
    const { queryClient } = mountMeetingPage(
      runtime,
      `?entry=${entries[0]!.id}`,
    );
    expect(
      await screen.findByRole("tab", { name: "Transcript" }),
    ).toHaveAttribute("aria-selected", "true");

    entries[0] = meetingEntry(
      { content: "# Meeting\n\nWe shipped the beta." },
      true,
    );
    await queryClient.invalidateQueries();
    expect(await screen.findByRole("tab", { name: "Summary" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await screen.findByText("We shipped the beta.")).toBeVisible();
  });

  it("copies the transcript as one plain-text line per turn", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    const writeText = stubClipboard(() => Promise.resolve());
    renderPage(runtime, `?entry=${entry.id}&file=transcript`);

    const copy = await screen.findByRole("button", {
      name: translate(m.copyTranscript),
    });
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(copy);

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          "Sure, sure, then you you you just follow this, this format here and that works. Fine, fine, so I. And then look, this part needs some breathing room, you know? Bao said.",
          "Look, it blinks, but it does not tell you it is recording. And what you have now is not the same thing either.",
          "Right, so, I feel like, because our earlier one, version A looked like this, you know? Ours really looks like this, but this may need a change.",
          "Like we should build it ourselves. Okay okay, you you send me a screenshot, I am online.",
          "Sure, I will send it to you, send it over.",
          "What can you do?",
          "Just leave it running locally. Mm.",
          "Mm",
          "Mm",
        ].join("\n"),
      ),
    );
    expect(
      await screen.findByText(translate(commonMessages.copied)),
    ).toBeVisible();
  });

  it("offers Copy transcript only once the transcript text has loaded", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    let releaseContent = () => {};
    const contentHeld = new Promise<void>((resolve) => {
      releaseContent = resolve;
    });
    const version = runtime.seed.documentVersions.get(
      entry.meeting!.transcript_version_id,
    )!;
    const content = runtime.seed.documentVersionContents.get(
      entry.meeting!.transcript_version_id,
    )!;
    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      async () => {
        await contentHeld;
        return new Response(await content.arrayBuffer(), {
          headers: {
            "content-type": version.media_type,
            "x-content-sha256": version.sha256,
          },
        });
      },
    );
    renderPage(runtime, `?entry=${entry.id}&file=transcript`);

    const copy = await screen.findByRole("button", {
      name: translate(m.copyTranscript),
    });
    expect(copy).toBeDisabled();

    releaseContent();

    await waitFor(() => expect(copy).toBeEnabled());
  });

  it("says when copying the transcript fails instead of claiming success", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    stubClipboard(() => Promise.reject(new Error("Not allowed")));
    renderPage(runtime, `?entry=${entry.id}&file=transcript`);

    const copy = await screen.findByRole("button", {
      name: translate(m.copyTranscript),
    });
    await waitFor(() => expect(copy).toBeEnabled());
    fireEvent.click(copy);

    expect(await screen.findByText(translate(m.copyFailed))).toBeVisible();
    expect(screen.queryByText(translate(commonMessages.copied))).toBeNull();
  });

  it("shows the search match count and the honest no-match state", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}&file=transcript`);

    const reader = await screen.findByRole("article", { name: "Meeting" });
    const search = within(reader).getByRole("searchbox", {
      name: translate(m.searchTranscript),
    });
    await waitFor(() => expect(search).toBeEnabled());

    fireEvent.change(search, { target: { value: "like" } });
    expect(within(reader).getByRole("status")).toHaveTextContent(
      translate(m.matchCount, { count: 2 }),
    );
    expect(
      within(reader).getByText(
        translate(m.matchPosition, { current: 1, count: 2 }),
      ),
    ).toBeVisible();

    fireEvent.change(search, { target: { value: "BLINKS" } });
    expect(within(reader).getByRole("status")).toHaveTextContent(
      translate(m.matchCount, { count: 1 }),
    );

    fireEvent.change(search, {
      target: { value: "blinks screenshot" },
    });
    expect(within(reader).getByRole("status")).toHaveTextContent(
      translate(m.noMatches),
    );
    expect(
      within(reader).getByRole("button", { name: translate(m.nextMatch) }),
    ).toBeDisabled();
    expect(
      within(reader).getByRole("button", { name: translate(m.previousMatch) }),
    ).toBeDisabled();
  });

  it("searches the transcript and names the meeting actions in Chinese", async () => {
    await setLanguage("zh-CN");
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}&file=transcript`);
    onTestFinished(() => resetLanguageForTest());

    const words = zhCN.meetings;
    const reader = await screen.findByRole("article", { name: words.meeting });
    expect(
      within(reader).getByRole("button", { name: words.meetingActions }),
    ).toBeVisible();
    const search = within(reader).getByRole("searchbox", {
      name: words.searchTranscript,
    });
    expect(search).toHaveAttribute("placeholder", words.searchTranscript);
    await waitFor(() => expect(search).toBeEnabled());

    const statuses = () =>
      within(reader)
        .getAllByRole("status")
        .map((status) => status.textContent);
    fireEvent.change(search, { target: { value: "blinks" } });
    expect(statuses()).toContain(
      words.matchCount.other.replace("{count}", "1"),
    );
    expect(
      within(reader).getByRole("button", { name: words.previousMatch }),
    ).toBeEnabled();
    expect(
      within(reader).getByRole("button", { name: words.nextMatch }),
    ).toBeEnabled();

    fireEvent.change(search, { target: { value: "no such words" } });
    expect(statuses()).toContain(words.noMatches);

    fireEvent.click(
      within(reader).getByRole("button", {
        name: words.clearTranscriptSearch,
      }),
    );
    expect(search).toHaveValue("");
  });

  it("moves between matches with Previous and Next, wrapping at both ends", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}&file=transcript`);

    const reader = await screen.findByRole("article", { name: "Meeting" });
    const search = within(reader).getByRole("searchbox", {
      name: translate(m.searchTranscript),
    });
    await waitFor(() => expect(search).toBeEnabled());
    fireEvent.change(search, { target: { value: "like" } });

    const next = within(reader).getByRole("button", {
      name: translate(m.nextMatch),
    });
    const previous = within(reader).getByRole("button", {
      name: translate(m.previousMatch),
    });
    expect(
      within(reader).getByText(
        translate(m.matchPosition, { current: 1, count: 2 }),
      ),
    ).toBeVisible();
    fireEvent.click(next);
    expect(
      within(reader).getByText(
        translate(m.matchPosition, { current: 2, count: 2 }),
      ),
    ).toBeVisible();
    fireEvent.click(next);
    expect(
      within(reader).getByText(
        translate(m.matchPosition, { current: 1, count: 2 }),
      ),
    ).toBeVisible();
    fireEvent.click(previous);
    expect(
      within(reader).getByText(
        translate(m.matchPosition, { current: 2, count: 2 }),
      ),
    ).toBeVisible();
  });

  it("paints the marks inside the rendered transcript turns", async () => {
    const registry = new Map<string, unknown>();
    const scope = globalThis as {
      CSS?: unknown;
      Highlight?: unknown;
    };
    const previousCss = scope.CSS;
    const previousHighlight = scope.Highlight;
    scope.CSS = { highlights: registry };
    scope.Highlight = FakeHighlight;
    onTestFinished(() => {
      scope.CSS = previousCss;
      scope.Highlight = previousHighlight;
    });
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}&file=transcript`);

    const reader = await screen.findByRole("article", { name: "Meeting" });
    const search = within(reader).getByRole("searchbox", {
      name: translate(m.searchTranscript),
    });
    await waitFor(() => expect(search).toBeEnabled());
    fireEvent.change(search, { target: { value: "recording" } });

    await waitFor(() =>
      expect(
        (
          registry.get("meeting-transcript-current") as FakeHighlight
        ).ranges.map((range) => range.toString()),
      ).toEqual(["recording"]),
    );
  });

  it("clears the search without touching the transcript or the tab", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    const writeText = stubClipboard(() => Promise.resolve());
    renderPage(runtime, `?entry=${entry.id}&file=transcript`);

    const reader = await screen.findByRole("article", { name: "Meeting" });
    const transcript = await within(reader).findByRole("article", {
      name: "Read-only Markdown document",
    });
    const transcriptText = transcript.textContent;
    const search = within(reader).getByRole("searchbox", {
      name: translate(m.searchTranscript),
    });
    await waitFor(() => expect(search).toBeEnabled());
    fireEvent.change(search, { target: { value: "like" } });
    expect(within(reader).getByRole("status")).toHaveTextContent(
      translate(m.matchCount, { count: 2 }),
    );

    fireEvent.click(
      within(reader).getByRole("button", {
        name: translate(m.clearTranscriptSearch),
      }),
    );

    expect(search).toHaveValue("");
    expect(within(reader).queryByRole("status")).toBeNull();
    expect(
      within(reader).getByRole("tab", { name: "Transcript" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      within(reader).getByRole("article", {
        name: "Read-only Markdown document",
      }).textContent,
    ).toBe(transcriptText);

    fireEvent.click(
      within(reader).getByRole("button", { name: translate(m.copyTranscript) }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining("Look, it blinks, but it does not tell you"),
      ),
    );
  });

  it("copies the summary's Markdown as the reader derived it", async () => {
    const runtime = await loggedInRuntime();
    const summary = [
      "## Decisions And Outcomes",
      "",
      "- Decision: Ship the beta.",
      "- Completed: Cut the release branch.",
      "",
      "## Action Items",
      "",
      "- Action: Send the deck to Dana.",
    ].join("\n");
    const entry = meetingEntry({ content: summary }, true);
    serveMeetings(runtime, [entry]);
    const writeText = stubClipboard(() => Promise.resolve());
    renderPage(runtime, `?entry=${entry.id}&file=summary`);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.copySummary) }),
    );

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(summary));
    expect(
      await screen.findByText(translate(commonMessages.copied)),
    ).toBeVisible();
  });

  it("offers Copy summary only when the summary has content", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: "" }, true);
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}&file=summary`);

    fireEvent.click(
      await screen.findByRole("button", { name: "Meeting actions" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "Download summary" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: translate(m.copySummary) }),
    ).toBeNull();
  });

  it("says when copying the summary fails instead of claiming success", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: actionSummary }, true);
    serveMeetings(runtime, [entry]);
    stubClipboard(() => Promise.reject(new Error("Not allowed")));
    renderPage(runtime, `?entry=${entry.id}&file=summary`);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.copySummary) }),
    );

    expect(await screen.findByText(translate(m.copyFailed))).toBeVisible();
    expect(screen.queryByText(translate(commonMessages.copied))).toBeNull();
  });

  it("offers Copy actions only when the meeting has Actions", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry(
      {
        content:
          "## Decisions And Outcomes\n\n- Decision: Ship the beta.\n- Completed: Cut the release branch.",
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}&file=summary`);

    expect(
      await screen.findByRole("region", { name: "Decisions And Outcomes" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Copy actions" })).toBeNull();
  });

  it("shows a retryable meeting failure", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry();
    serveMeetings(runtime, [entry]);
    const get = serveMemoryEntry(runtime, vi.fn<TestRouteHandler>())
      .mockResolvedValueOnce(
        teamHubErrorResponse(
          500,
          "MEMORY_ENTRY_UNAVAILABLE",
          "Meeting entry unavailable.",
        ),
      )
      .mockResolvedValueOnce(entry);
    renderPage(runtime, `?entry=${entry.id}`);

    expect(
      await screen.findByRole("alert", { name: "Meeting entry unavailable." }),
    ).toBeVisible();
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { entryId: entry.id, tenantId: "tenant-northstar" },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry meeting" }));
    expect(
      await screen.findByRole("article", { name: "Meeting" }),
    ).toBeVisible();
  });

  it("lists Rooms and sends the meeting's summary to the chosen Room", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: sharedSummary }, true);
    serveMeetings(runtime, [entry]);
    mockRoomList(runtime);
    const posts = capturePosts(runtime);
    renderPage(runtime, `?entry=${entry.id}`);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.sendToRoom) }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "product-v0" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "product-v0" }));

    expect(
      await screen.findByText(translate(m.sentToRoom, { room: "product-v0" })),
    ).toBeVisible();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.raw_message).toBe(sharedMessage(entry));
    expect(posts[0]!.idempotencyKey).toBe(
      `meeting-share:${entry.id}:${entry.updated_at}:room-product-v0`,
    );
  });

  it("keeps the picker open on a refusal and reuses the key when retried", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: sharedSummary }, true);
    serveMeetings(runtime, [entry]);
    mockRoomList(runtime);
    const keys: (string | null)[] = [];
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      ({ params, request }) => {
        keys.push(request.headers.get("Idempotency-Key"));
        return keys.length === 1
          ? teamHubErrorResponse(
              403,
              "FORBIDDEN",
              "You are not allowed to post in this Room.",
            )
          : Response.json(sentMessage(params.roomId!, keys.length), {
              status: 201,
            });
      },
    );
    renderPage(runtime, `?entry=${entry.id}`);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.sendToRoom) }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "product-v0" }),
    );

    expect(
      await screen.findByText("You are not allowed to post in this Room."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "product-v0" }));

    expect(
      await screen.findByText(translate(m.sentToRoom, { room: "product-v0" })),
    ).toBeVisible();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("gives each Room its own idempotency key", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: sharedSummary }, true);
    serveMeetings(runtime, [entry]);
    mockRoomList(runtime);
    const keys: (string | null)[] = [];
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      ({ params, request }) => {
        keys.push(request.headers.get("Idempotency-Key"));
        return keys.length === 1
          ? teamHubErrorResponse(
              403,
              "FORBIDDEN",
              "You are not allowed to post in this Room.",
            )
          : Response.json(sentMessage(params.roomId!, keys.length), {
              status: 201,
            });
      },
    );
    renderPage(runtime, `?entry=${entry.id}`);

    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.sendToRoom) }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "all" }));
    expect(
      await screen.findByText("You are not allowed to post in this Room."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "product-v0" }));

    expect(
      await screen.findByText(translate(m.sentToRoom, { room: "product-v0" })),
    ).toBeVisible();
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toBe(
      `meeting-share:${entry.id}:${entry.updated_at}:room-product-v0`,
    );
  });

  it("offers Send to Room only once the summary is ready", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: sharedSummary });
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}`);

    expect(
      await screen.findByRole("article", { name: "Meeting" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: translate(m.sendToRoom) }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Meeting actions" }));
    expect(
      screen.queryByRole("menuitem", { name: "Keep as a page" }),
    ).toBeNull();
  });

  it("disables the Rooms while the summary is being sent", async () => {
    const runtime = await loggedInRuntime();
    const entry = meetingEntry({ content: sharedSummary }, true);
    serveMeetings(runtime, [entry]);
    mockRoomList(runtime);
    let answer: ((response: Response) => void) | undefined;
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    renderPage(runtime, `?entry=${entry.id}`);

    fireEvent.click(
      await screen.findByRole("button", { name: "Meeting actions" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "Keep as a page" }),
    ).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(
      await screen.findByRole("button", { name: translate(m.sendToRoom) }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "product-v0" }),
    );

    await vi.waitFor(() =>
      expect(
        screen.getByRole("menuitem", { name: "product-v0" }),
      ).toBeDisabled(),
    );
    act(() =>
      answer!(
        Response.json(sentMessage("room-product-v0", 1), { status: 201 }),
      ),
    );
    expect(
      await screen.findByText(translate(m.sentToRoom, { room: "product-v0" })),
    ).toBeVisible();
  });

  it("keeps a playing recording in place when the summary arrives", async () => {
    const runtime = await loggedInRuntime();
    const entries = [meetingEntry()];
    serveMeetings(runtime, entries);
    let top = 120;
    const bounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => rectAt(top));
    onTestFinished(() => bounds.mockRestore());
    const { queryClient } = mountMeetingPage(
      runtime,
      `?entry=${entries[0]!.id}&file=summary`,
    );
    await screen.findByRole("region", { name: "Meeting recording" });
    const player = document.querySelector("[data-meeting-player]");
    const scroller = document.querySelector<HTMLElement>(
      "[data-meeting-scroll]",
    );
    expect(player).not.toBeNull();
    expect(scroller).not.toBeNull();
    const audio = document.createElement("audio");
    Object.defineProperty(audio, "paused", { get: () => false });
    audio.currentTime = 8;
    player?.append(audio);
    top = 480;

    entries[0] = meetingEntry(
      { content: "# Meeting\n\nWe shipped the beta." },
      true,
    );
    await queryClient.invalidateQueries();
    expect(await screen.findByText("We shipped the beta.")).toBeVisible();
    expect(scroller?.scrollTop).toBe(360);
  });

  it("leaves the page where it is when a waiting recording's summary arrives", async () => {
    const runtime = await loggedInRuntime();
    const entries = [meetingEntry()];
    serveMeetings(runtime, entries);
    let top = 120;
    const bounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => rectAt(top));
    onTestFinished(() => bounds.mockRestore());
    const { queryClient } = mountMeetingPage(
      runtime,
      `?entry=${entries[0]!.id}&file=summary`,
    );
    await screen.findByRole("region", { name: "Meeting recording" });
    const scroller = document.querySelector<HTMLElement>(
      "[data-meeting-scroll]",
    );
    top = 480;
    entries[0] = meetingEntry(
      { content: "# Meeting\n\nWe shipped the beta." },
      true,
    );
    await queryClient.invalidateQueries();
    expect(await screen.findByText("We shipped the beta.")).toBeVisible();
    expect(scroller?.scrollTop).toBe(0);
  });

  it("shows loading, error retry, and missing states instead of a blank screen", async () => {
    const runtime = await loggedInRuntime();
    let releaseList = () => {};
    const listHeld = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const entry = meetingEntry({ content: "# Meeting\n\nLoaded." }, true);
    let attempt = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", async () => {
      attempt += 1;
      if (attempt === 1) {
        await listHeld;
        return teamHubErrorResponse(
          500,
          "MEETINGS_UNAVAILABLE",
          "Meetings list unavailable.",
        );
      }
      return { items: [entry] };
    });
    serveMemoryEntry(runtime, () => entry);

    renderPage(runtime, `?entry=${entry.id}`);
    expect(
      screen.getByRole("button", { name: "Open Library pages" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Loading meeting...");

    releaseList();
    expect(
      await screen.findByRole("alert", { name: "Meetings list unavailable." }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: translate(commonMessages.retry) }),
    );
    expect(
      await screen.findByRole("article", { name: "Meeting" }),
    ).toBeVisible();
  });

  it("shows a Meeting not found state with a link back to Meetings when the entry is missing", async () => {
    const runtime = await loggedInRuntime();
    serveMeetings(runtime, []);
    renderPage(runtime, "?entry=meeting_missing");

    expect(
      await screen.findByRole("heading", { name: "Meeting not found" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Back to Meetings" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/library?tab=meetings&meetings=7d",
    );
  });

  it("replaces the meeting heading and sidebar row with the generated title", async () => {
    const runtime = await loggedInRuntime();
    const base = meetingEntry();
    const entry = meetingEntry({
      title: "Architecture review",
      meeting: { ...base.meeting!, title: "Architecture review" },
    });
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}`);

    const reader = await screen.findByRole("article", { name: "Meeting" });
    expect(
      within(reader).getByRole("heading", {
        name: "Architecture review",
        level: 2,
      }),
    ).toBeVisible();
    expect(within(reader).getByText("Sep 23, 14:30 · Read only")).toBeVisible();
    const sidebarLink = await screen.findByRole("link", {
      name: "Architecture review",
    });
    expect(sidebarLink).toHaveAttribute(
      "title",
      "Architecture review · 2026-09-23 14:30:05",
    );
    fireEvent.click(
      within(reader).getByRole("button", { name: "Meeting actions" }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Hide this meeting record" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Delete meeting" });
    expect(within(dialog).getByText("Architecture review")).toBeVisible();
  });

  it("renders v4.6.2 overview callout, Next steps with TOC, and formatted summary.md download", async () => {
    const runtime = await loggedInRuntime();
    const base = meetingEntry();
    const entry = meetingEntry(
      {
        title: "Pilot sync",
        meeting: { ...base.meeting!, title: "Pilot sync", summary_ready: true },
        content: [
          "---",
          "type: Session",
          "---",
          "",
          "# Pilot sync",
          "",
          "## Meeting Notes",
          "",
          "Agreed to ship the pilot to web and desktop on Friday [R1].",
          "",
          "### Rollout scope",
          "",
          "- **Platforms**: web and desktop only [R1].",
          "",
          "## Action Items",
          "",
          "- Action: Send pilot checklist",
          "  - Details: Include rollback steps",
          "  - Owner: Alex",
          "  - Deadline: Friday",
          "  - Evidence: Recording [R1]",
          "- Action: Confirm launch owner",
          "  - Evidence: Recording [R1]",
        ].join("\n"),
      },
      true,
    );
    serveMeetings(runtime, [entry]);
    renderPage(runtime, `?entry=${entry.id}&file=summary`);

    const summary = await screen.findByRole("article", {
      name: "Meeting summary",
    });
    await waitFor(() =>
      expect(summary).toHaveTextContent(
        "Agreed to ship the pilot to web and desktop on Friday.",
      ),
    );
    const overviewCallout = summary.querySelector(".meeting-lead-overview");
    expect(overviewCallout).not.toBeNull();
    expect(overviewCallout).toHaveTextContent(
      "Agreed to ship the pilot to web and desktop on Friday.",
    );
    expect(overviewCallout).not.toHaveTextContent("Rollout scope");

    const nextStepsHeading = within(summary).getByRole("heading", {
      name: "Next steps",
    });
    expect(nextStepsHeading).toBeVisible();
    expect(within(summary).getByText("Send pilot checklist")).toBeVisible();
    expect(within(summary).getByText("(Alex, Friday)")).toBeVisible();
    expect(within(summary).getByText("Include rollback steps")).toBeVisible();
    expect(within(summary).getByText("Confirm launch owner")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Table of contents" }));
    const outline = await screen.findByRole("navigation", {
      name: "Document table of contents",
    });
    await waitFor(() =>
      expect(
        within(outline)
          .getAllByRole("button")
          .map((node) => node.textContent),
      ).toEqual(["Rollout scope", "Next steps"]),
    );

    let downloadedBlob: Blob | null = null;
    const createObjectUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation((blob) => {
        downloadedBlob = blob as Blob;
        return "blob:summary-download";
      });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    fireEvent.click(screen.getByRole("button", { name: "Download summary" }));
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
    expect(downloadedBlob).not.toBeNull();
    const downloadedText = await downloadedBlob!.text();
    expect(downloadedText).toContain("# Pilot sync");
    expect(downloadedText).toContain(
      "Agreed to ship the pilot to web and desktop on Friday.",
    );
    expect(downloadedText).toContain("### Rollout scope");
    expect(downloadedText).toContain(
      "### Next steps\n\n- **Send pilot checklist** (Alex, Friday)\n  Include rollback steps\n- **Confirm launch owner**",
    );
    expect(downloadedText).not.toContain("[R1]");
  });

  it("shows unavailable state and stops polling when no active summary job will run", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const runtime = await loggedInRuntime();
    const base = meetingEntry();
    const entry = meetingEntry({
      meeting: { ...base.meeting!, summary_status: "unavailable" },
    });
    const detailReads = vi.fn<TestRouteHandler>(() => entry);
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? [entry] : [],
    }));
    serveMemoryEntry(runtime, detailReads);

    renderPage(runtime, `?entry=${entry.id}&file=summary`);
    expect(
      await screen.findByText(
        "No summary is available for this meeting. The transcript and recording are ready.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/The summary is still being written/)).toBeNull();
    expect(
      screen.getByRole("region", { name: "Meeting recording" }),
    ).toBeInTheDocument();

    const settledReads = detailReads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(detailReads).toHaveBeenCalledTimes(settledReads);
  });

  it("polls while pending and stops once summary_status transitions to unavailable", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const runtime = await loggedInRuntime();
    const base = meetingEntry();
    let current = meetingEntry({
      meeting: { ...base.meeting!, summary_status: "pending" },
    });
    const detailReads = vi.fn<TestRouteHandler>(() => current);
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? [current] : [],
    }));
    serveMemoryEntry(runtime, detailReads);

    renderPage(runtime, `?entry=${current.id}&file=summary`);
    expect(
      await screen.findByText(/The summary is still being written/),
    ).toBeVisible();

    current = meetingEntry({
      meeting: { ...base.meeting!, summary_status: "unavailable" },
    });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(
      await screen.findByText(
        "No summary is available for this meeting. The transcript and recording are ready.",
      ),
    ).toBeVisible();

    const settledReads = detailReads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(detailReads).toHaveBeenCalledTimes(settledReads);
  });

  it("regenerates an unavailable summary when can_regenerate is true and resumes polling", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const runtime = await loggedInRuntime();
    const base = meetingEntry();
    let current = meetingEntry({
      meeting: {
        ...base.meeting!,
        summary_status: "unavailable",
        can_regenerate: true,
      },
    });
    let resolveRegenerate!: (value: unknown) => void;
    const regeneratePost = vi.fn<TestRouteHandler>(
      () =>
        new Promise((resolve) => {
          resolveRegenerate = resolve;
        }),
    );
    const detailReads = vi.fn<TestRouteHandler>(() => current);
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? [current] : [],
    }));
    serveMemoryEntry(runtime, detailReads);
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/summary/regenerate",
      regeneratePost,
    );

    renderPage(runtime, `?entry=${current.id}&file=summary`);
    const button = await screen.findByRole("button", {
      name: "Regenerate summary",
    });
    expect(button).toBeEnabled();

    // Single-submit guard disables while request is in flight.
    fireEvent.click(button);
    await waitFor(() => expect(regeneratePost).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByRole("button", { name: "Regenerating…" }),
    ).toBeDisabled();

    // Server accepts regeneration -> UI flips to pending and resumes 15s polling.
    current = meetingEntry({
      meeting: {
        ...base.meeting!,
        summary_status: "pending",
        can_regenerate: false,
      },
    });
    await act(async () => {
      resolveRegenerate({
        capture_id: base.meeting!.capture_id,
        summary_status: "pending",
      });
    });
    expect(
      await screen.findByText(/The summary is still being written/),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /Regenerat/ })).toBeNull();

    const readsAfterRegenerate = detailReads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(detailReads.mock.calls.length).toBeGreaterThan(readsAfterRegenerate);
  });

  it("hides the regenerate button when can_regenerate is false and shows inline alert on failure", async () => {
    const runtime = await loggedInRuntime();
    const base = meetingEntry();
    const nonRegenerable = meetingEntry({
      id: "meeting_noregen",
      meeting: {
        ...base.meeting!,
        capture_id: "capture_noregen",
        summary_status: "unavailable",
        can_regenerate: false,
      },
    });
    const regenerable = meetingEntry({
      id: "meeting_regen",
      meeting: {
        ...base.meeting!,
        capture_id: "capture_regen",
        summary_status: "unavailable",
        can_regenerate: true,
      },
    });
    serveMeetings(runtime, [nonRegenerable, regenerable]);
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/summary/regenerate",
      () =>
        teamHubErrorResponse(
          409,
          "MEETING_SUMMARY_REGENERATION_UNAVAILABLE",
          "Cannot regenerate.",
        ),
    );

    const router = renderPage(
      runtime,
      `?entry=${nonRegenerable.id}&file=summary`,
    );
    await screen.findByText(
      "No summary is available for this meeting. The transcript and recording are ready.",
    );
    expect(
      screen.queryByRole("button", { name: "Regenerate summary" }),
    ).toBeNull();

    await act(() =>
      router.navigate(
        `/t/tenant-northstar/library/meetings?entry=${regenerable.id}&file=summary`,
      ),
    );
    const button = await screen.findByRole("button", {
      name: "Regenerate summary",
    });
    fireEvent.click(button);
    expect(
      await screen.findByText(
        "Could not start summary regeneration. Try again.",
      ),
    ).toHaveAttribute("role", "alert");
    expect(
      screen.getByRole("button", { name: "Regenerate summary" }),
    ).toBeEnabled();

    // Switching away and returning clears the stale transient error alert.
    await act(() =>
      router.navigate(
        `/t/tenant-northstar/library/meetings?entry=${nonRegenerable.id}&file=summary`,
      ),
    );
    await act(() =>
      router.navigate(
        `/t/tenant-northstar/library/meetings?entry=${regenerable.id}&file=summary`,
      ),
    );
    await screen.findByRole("button", { name: "Regenerate summary" });
    expect(
      screen.queryByText("Could not start summary regeneration. Try again."),
    ).toBeNull();
  });

  it("keeps single-submit disabled across meeting switches and refreshes into ready when already completed", async () => {
    const runtime = await loggedInRuntime();
    const base = meetingEntry();
    const meetingA = meetingEntry({
      id: "meeting_a",
      meeting: {
        ...base.meeting!,
        capture_id: "capture_a",
        summary_status: "unavailable",
        can_regenerate: true,
      },
    });
    const meetingB = meetingEntry({
      id: "meeting_b",
      meeting: {
        ...base.meeting!,
        capture_id: "capture_b",
        summary_status: "unavailable",
        can_regenerate: true,
      },
    });
    let currentA = meetingA;
    let resolveA!: (value: unknown) => void;
    const regeneratePost = vi.fn<TestRouteHandler>(
      () =>
        new Promise((resolve) => {
          resolveA = resolve;
        }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? [currentA, meetingB] : [],
    }));
    serveMemoryEntry(runtime, ({ params }) =>
      params.entryId === meetingA.id ? currentA : meetingB,
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/summary/regenerate",
      regeneratePost,
    );

    const router = renderPage(runtime, `?entry=${meetingA.id}&file=summary`);
    fireEvent.click(
      await screen.findByRole("button", { name: "Regenerate summary" }),
    );
    await waitFor(() => expect(regeneratePost).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByRole("button", { name: "Regenerating…" }),
    ).toBeDisabled();

    // Switch to Meeting B (not regenerating -> enabled) and back to Meeting A (still regenerating -> disabled).
    await act(() =>
      router.navigate(
        `/t/tenant-northstar/library/meetings?entry=${meetingB.id}&file=summary`,
      ),
    );
    expect(
      await screen.findByRole("button", { name: "Regenerate summary" }),
    ).toBeEnabled();

    await act(() =>
      router.navigate(
        `/t/tenant-northstar/library/meetings?entry=${meetingA.id}&file=summary`,
      ),
    );
    expect(
      await screen.findByRole("button", { name: "Regenerating…" }),
    ).toBeDisabled();

    // Server returns idempotent "ready" -> open reader refreshes to show the finished summary.
    currentA = meetingEntry(
      {
        id: "meeting_a",
        content: "## Decisions\n\nSummary already completed.",
        meeting: {
          ...base.meeting!,
          capture_id: "capture_a",
          summary_ready: true,
          summary_status: "ready",
          can_regenerate: false,
        },
      },
      true,
    );
    await act(async () => {
      resolveA({ capture_id: "capture_a", summary_status: "ready" });
    });
    expect(await screen.findByText("Summary already completed.")).toBeVisible();
  });
});

/** The summary the reader shows for the seeded meeting, with its own title. */
const sharedSummary = [
  "# Meeting 14-30-05",
  "",
  "## Decisions And Outcomes",
  "",
  "- Decision: Ship the beta.",
].join("\n");

/** The Message sent for the seeded meeting: title, summary, then its link. */
function sharedMessage(entry: TeamHubMemoryEntry) {
  return [
    "# Meeting · Sep 23, 14:30",
    "## Decisions And Outcomes\n\n- Decision: Ship the beta.",
    new URL(
      meetingPath("tenant-northstar", entry.id),
      window.location.origin,
    ).toString(),
  ].join("\n\n");
}

function capturePosts(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const posts: {
    body: TeamHubMessageCreateInput;
    idempotencyKey: string | null;
  }[] = [];
  runtime.server.on(
    "POST",
    "/v0/rooms/{roomId}/messages",
    ({ body, params, request }) => {
      posts.push({
        body: body as TeamHubMessageCreateInput,
        idempotencyKey: request.headers.get("Idempotency-Key"),
      });
      return Response.json(sentMessage(params.roomId!, posts.length), {
        status: 201,
      });
    },
  );
  return posts;
}

function mockRoomList(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const handler = vi.fn(() => ({
    items: [room("room-all", "all"), room("room-product-v0", "product-v0")],
    page: { has_more: false },
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", handler);
  return handler;
}

function room(id: string, name: string): TeamHubRoomListItem {
  return {
    created_at: "2026-07-23T08:00:00Z",
    created_by: {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    description: "",
    id,
    kind: "room",
    latest_room_seq: 0,
    name,
    read_through_room_seq: 0,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-07-23T08:00:00Z",
  };
}

function sentMessage(roomId: string, index: number): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    created_at: "2026-09-23T07:00:00Z",
    id: `message-meeting-${index}`,
    message_kind: "conversation",
    raw_message: "",
    room_id: roomId,
    segments: [],
    tenant_id: "tenant-northstar",
  };
}

async function loggedInRuntime() {
  const runtime = createTestTeamHubRuntime();

  return runtime;
}

function renderPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  search = "",
) {
  return mountMeetingPage(runtime, search).router;
}

function mountMeetingPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  search = "",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        element: <LibraryLayout />,
        children: [
          {
            element: <MeetingPage />,
            path: "/t/:tenantId/library/meetings",
          },
        ],
      },
      {
        element: <p>Another Me chat</p>,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
      {
        element: <p>Meeting reminders</p>,
        path: "/t/:tenantId/library/meeting-reminders",
      },
    ],
    {
      initialEntries: [`/t/tenant-northstar/library/meetings${search}`],
    },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <TeamHubEventSync />
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, router };
}

function rectAt(top: number): DOMRect {
  return {
    bottom: top,
    height: 0,
    left: 0,
    right: 0,
    toJSON() {
      return {};
    },
    top,
    width: 0,
    x: 0,
    y: top,
  };
}

class FakeHighlight {
  readonly ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}
