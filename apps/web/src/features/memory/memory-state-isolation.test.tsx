import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { AskMeetingPage } from "./ask-meeting-page";
import { CarryDecisionPage } from "./carry-decision-page";
import { MeetingRemindersPage } from "./meeting-reminders-page";
import { MeetingStoryPage } from "./meeting-story-page";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeMeeting(
  id: string,
  title: string,
  content: string,
  captureId: string,
): TeamHubMemoryEntry {
  return {
    content,
    id,
    kind: "meeting",
    meeting: {
      capture_id: captureId,
      recording_document_id: `rec_${id}`,
      recording_filename: "recording.m4a",
      recording_version_id: `rec_v1_${id}`,
      started_at: "2026-12-10T09:00:00Z",
      summary_ready: true,
      title,
      transcript_document_id: `tr_${id}`,
      transcript_version_id: `tr_v1_${id}`,
    },
    path: `Meetings/2026/12/10/${title}`,
    summary: "",
    title,
    updated_at: "2026-12-10T10:00:00Z",
  };
}

const meetingA = makeMeeting(
  "meeting_a",
  "Weekly Product Sync",
  "## Decisions And Outcomes\n\n- Decision: Ship release A.\n\n## Action Items\n\n- Action: Email vendor A.\n- Action: Update spec A.\n",
  "cap_a",
);

const meetingB = makeMeeting(
  "meeting_b",
  "Q4 Architecture Review",
  "## Decisions And Outcomes\n\n- Decision: Isolate tenant state in all pages.\n\n## Action Items\n\n- Action: Audit vault recovery.\n",
  "cap_b",
);

function createClient() {
  return new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
}

describe("Memory subpages cross-entity and cross-tenant state isolation", () => {
  it("CarryDecisionPage clears sentRoomId on meeting switch and discards late Meeting A send completions", async () => {
    const runtime = createTestTeamHubRuntime();
    const meetings = [meetingA, meetingB];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? meetings : [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/memory/{entryId}",
      ({ params }) =>
        meetings.find((item) => item.id === params.entryId) ?? meetingA,
    );

    const lateSend = deferred<{ id: string }>();
    let sendCount = 0;
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", async () => {
      sendCount += 1;
      if (sendCount === 1) return { id: "msg_1" };
      return await lateSend.promise;
    });

    const router = createMemoryRouter(
      [
        {
          element: <CarryDecisionPage />,
          path: "/t/:tenantId/library/carry-decision",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/library/carry-decision?entry=meeting_a",
        ],
      },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Ship release A.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Send it there" }));
    expect(await screen.findByRole("status")).toHaveTextContent(/Sent to/i);

    // Switching to Meeting B immediately clears sentRoomId and restores the editable form.
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library/carry-decision?entry=meeting_b",
      );
    });
    expect(
      await screen.findByText("Isolate tenant state in all pages."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Send it there" })).toBeVisible();

    // Start a send on Meeting B, switch back to Meeting A before it settles, then resolve late.
    fireEvent.click(screen.getByRole("button", { name: "Send it there" }));
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library/carry-decision?entry=meeting_a",
      );
    });
    await act(async () => {
      lateSend.resolve({ id: "msg_late" });
      await Promise.resolve();
    });
    expect(await screen.findByText("Ship release A.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send it there" })).toBeVisible();
  });

  it("MeetingRemindersPage resets edited/skipped rows on meeting switch and halts stale in-flight loop posts", async () => {
    const runtime = createTestTeamHubRuntime();
    const meetings = [meetingA, meetingB];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? meetings : [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/memory/{entryId}",
      ({ params }) =>
        meetings.find((item) => item.id === params.entryId) ?? meetingA,
    );

    const firstPost = deferred<{ id: string }>();
    const postedInstructions: string[] = [];
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/routines",
      async ({ body }) => {
        const payload = body as { instruction?: string };
        postedInstructions.push(payload.instruction ?? "");
        if (postedInstructions.length === 1) {
          return await firstPost.promise;
        }
        return { id: `routine_${postedInstructions.length}` };
      },
    );

    const router = createMemoryRouter(
      [
        {
          element: <MeetingRemindersPage />,
          path: "/t/:tenantId/library/meeting-reminders",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/library/meeting-reminders?entry=meeting_a",
        ],
      },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Email vendor A.")).toBeVisible();
    // Trigger creation of Meeting A's two reminders; pause on the first POST.
    fireEvent.click(screen.getByRole("button", { name: "Create reminders" }));
    await waitFor(() => expect(postedInstructions).toHaveLength(1));

    // Switch to Meeting B while Meeting A's first POST is still in flight.
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library/meeting-reminders?entry=meeting_b",
      );
    });
    expect(await screen.findByText("Audit vault recovery.")).toBeVisible();

    // Resolve Meeting A's first POST; the loop must NOT post Meeting A's second reminder.
    await act(async () => {
      firstPost.resolve({ id: "routine_1" });
      await Promise.resolve();
    });
    expect(postedInstructions).toHaveLength(1);
    expect(screen.getByText("Audit vault recovery.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Create reminders" }),
    ).toBeEnabled();
  });

  it("preserves a new question typed during the previous answer refresh", async () => {
    const runtime = createTestTeamHubRuntime();
    const refresh = deferred<{ items: [] }>();
    const refreshing = deferred<void>();
    let submitted = false;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: [meetingA],
    }));
    runtime.server.on(
      "GET",
      "/v0/voice-captures/{captureSessionId}/questions",
      () => {
        if (!submitted) return { items: [] };
        refreshing.resolve();
        return refresh.promise;
      },
    );
    runtime.server.on(
      "POST",
      "/v0/voice-captures/{captureSessionId}/questions",
      () => {
        submitted = true;
        return {};
      },
    );
    const router = createMemoryRouter(
      [
        {
          element: <AskMeetingPage />,
          path: "/t/:tenantId/library/meetings/ask",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/library/meetings/ask?entry=meeting_a",
        ],
      },
    );
    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const input = await screen.findByRole("textbox");
    const submit = screen.getByRole("button", { name: "Ask the recording" });
    fireEvent.change(input, { target: { value: "First question" } });
    fireEvent.click(submit);
    await refreshing.promise;
    fireEvent.change(input, { target: { value: "Second question" } });
    await act(async () => {
      refresh.resolve({ items: [] });
    });
    await waitFor(() => expect(submit).toBeEnabled());
    expect(input).toHaveValue("Second question");
  });

  it("AskMeetingPage clears question draft on meeting switch and discards late stale replies/errors", async () => {
    const runtime = createTestTeamHubRuntime();
    const meetings = [meetingA, meetingB];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? meetings : [],
    }));
    runtime.server.on(
      "GET",
      "/v0/voice-captures/{captureSessionId}/questions",
      () => ({ items: [] }),
    );
    const pendingAsk = deferred<Response>();
    runtime.server.on(
      "POST",
      "/v0/voice-captures/{captureSessionId}/questions",
      async () => await pendingAsk.promise,
    );

    const router = createMemoryRouter(
      [
        {
          element: <AskMeetingPage />,
          path: "/t/:tenantId/library/meetings/ask",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/library/meetings/ask?entry=meeting_a",
        ],
      },
    );

    render(
      <QueryClientProvider client={createClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const textarea = await screen.findByRole("textbox");
    fireEvent.change(textarea, {
      target: { value: "Question for Meeting A?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask the recording" }));

    // Switch to Meeting B while Meeting A's question is in flight.
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library/meetings/ask?entry=meeting_b",
      );
    });

    const textareaB = await screen.findByRole("textbox");
    expect(textareaB).toHaveValue("");
    fireEvent.change(textareaB, {
      target: { value: "Draft for Meeting B" },
    });

    // Reject Meeting A's late response; Meeting B must keep its draft and show no error alert.
    await act(async () => {
      pendingAsk.resolve(teamHubErrorResponse(500, "UNAVAILABLE", "Boom"));
      await Promise.resolve();
    });
    expect(screen.getByRole("textbox")).toHaveValue("Draft for Meeting B");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("MeetingStoryPage loads cleanly under React.StrictMode and isolates rapid meeting switches", async () => {
    globalThis.localStorage?.clear?.();
    const runtime = createTestTeamHubRuntime();
    const meetings = [meetingA, meetingB];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", ({ query }) => ({
      items: query.get("kind") === "meeting" ? meetings : [],
    }));
    let slowNextMeetingA = false;
    const delayedMeetingA = deferred<TeamHubMemoryEntry>();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/memory/{entryId}",
      async ({ params }) => {
        if (params.entryId === "meeting_a" && slowNextMeetingA) {
          return await delayedMeetingA.promise;
        }
        return meetings.find((item) => item.id === params.entryId) ?? meetingA;
      },
    );

    const queryClient = createClient();
    const router = createMemoryRouter(
      [
        {
          element: <MeetingStoryPage />,
          path: "/t/:tenantId/library/meeting-story",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/library/meeting-story?entry=meeting_a",
        ],
      },
    );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // (a) Initial load under StrictMode succeeds with zero Query data undefined error.
    expect(
      await screen.findByText("You decided: Ship release A."),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const tellButtons = screen.getAllByRole("button", {
      name: "This is the part I would tell",
    });
    fireEvent.click(tellButtons[0]!);
    expect(
      screen.getByRole("heading", { name: "The part you would tell" }),
    ).toBeVisible();

    // (b) Rapidly switch A -> B -> A (slow) -> B and resolve slow A late; never errors or bleeds A into B.
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library/meeting-story?entry=meeting_b",
      );
    });
    expect(
      await screen.findByText(
        "You decided: Isolate tenant state in all pages.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "The part you would tell" }),
    ).not.toBeInTheDocument();

    queryClient.removeQueries({
      queryKey: ["teamhub", "tenant-northstar", "personal-memory", "meeting_a"],
    });
    slowNextMeetingA = true;
    await act(async () => {
      await router.navigate(
        "/t/tenant-northstar/library/meeting-story?entry=meeting_a",
      );
      await router.navigate(
        "/t/tenant-northstar/library/meeting-story?entry=meeting_b",
      );
    });
    await act(async () => {
      delayedMeetingA.resolve(meetingA);
      await Promise.resolve();
    });

    expect(
      await screen.findByText(
        "You decided: Isolate tenant state in all pages.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText("You decided: Ship release A."),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
