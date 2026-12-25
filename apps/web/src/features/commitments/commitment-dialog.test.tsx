import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { collectVoiceElements } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { WorkItemsPage } from "@/features/work-items/work-items-page";
import { seedRoomUpload } from "@/test/document-scenarios";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { draft, ledgerKey, readLedger, saveLedger } from "./ledger";

const path = "/v0/tenants/{tenantId}/me/commitment-preview";
const tasks = "/v0/tenants/{tenantId}/work-items";
const chat = "/v0/rooms/{roomId}/messages";
const key = ledgerKey("account-jenny", "tenant-northstar", "actor-jenny");
const promise = "I will share the schedule tomorrow.";
const peer = "I will reply by 03/04.";
function fixture() {
  const runtime = createTestTeamHubRuntime();
  const original = runtime.seed.messagesByRoom.get("room-all")![0]!;
  const me = runtime.seed.identity.actors[0]!;
  runtime.seed.messagesByRoom.set("room-all", [
    { ...original, id: "mine", author: me, raw_message: promise },
    { ...original, id: "peer", raw_message: peer },
    { ...original, id: "other", raw_message: "Not selected." },
    {
      ...original,
      id: "later",
      raw_message: "Schedule attached.",
      created_at: "2026-12-20T12:00:00Z",
    },
  ]);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={["/t/tenant-northstar/dashboard"]}>
          <Routes>
            <Route path="/t/:tenantId/dashboard" element={<WorkItemsPage />} />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return runtime;
}

async function open() {
  fireEvent.click(await screen.findByRole("button", { name: "More" }));
  fireEvent.click(screen.getByRole("button", { name: "Commitments" }));
  return within(await screen.findByRole("dialog", { name: "Commitments" }));
}
async function choose(text: string) {
  const view = await open();
  fireEvent.click(view.getByRole("button", { name: "Find commitments" }));
  fireEvent.click(view.getByRole("button", { name: "all" }));
  fireEvent.click(
    await view.findByRole("checkbox", { name: new RegExp(text) }),
  );
  return view;
}

beforeEach(() => localStorage.clear());

it("keeps removal and deletion out of voice commands while allowing manual confirmation", async () => {
  fixture();
  const view = await choose("share the schedule");
  function manualOnly(name: string) {
    const button = view.getByRole("button", { name });
    expect(button).toHaveAttribute("data-voice-risk", "never");
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(
      new DOMRect(10, 10, 100, 25),
    );
    const offered = (riskyTargets: boolean) =>
      collectVoiceElements(120, { riskyTargets }).map((item) => item.name);
    expect(offered(true)).toContain(name);
    expect(offered(false)).not.toContain(name);
    return button;
  }
  fireEvent.click(view.getByText("Selected (1)"));
  manualOnly("Clear selection");
  fireEvent.click(manualOnly("Remove"));
  const source = view.getByRole("checkbox", { name: /share the schedule/ });
  expect(source).not.toBeChecked();
  fireEvent.click(source);
  fireEvent.click(view.getByRole("button", { name: "Add manually" }));
  fireEvent.click(view.getByRole("button", { name: "Ignore" }));
  fireEvent.click(
    view.getByRole("button", { name: `Forget commitment: ${promise}` }),
  );
  expect(readLedger(key)).toHaveLength(1);
  fireEvent.click(manualOnly(`Confirm delete commitment: ${promise}`));
  expect(localStorage.getItem(key)).toBeNull();
});

it("reviews selected text, edits, creates one self-assigned issue on explicit submit and retains a local link", async () => {
  const runtime = fixture();
  const infer = vi.fn(() => ({
    suggestions: [
      {
        index: 0,
        quote: promise,
        owner: "",
        action: "share the schedule",
        due: "2026-12-20",
        ambiguous: false,
      },
    ],
  }));
  const create = vi.fn(() => ({ ...runtime.seed.workItems[0]!, id: "work-1" }));
  runtime.server.on("POST", path, infer).on("POST", tasks, create);
  const view = await choose("share the schedule");
  fireEvent.click(view.getByRole("button", { name: "Scan locally (1)" }));
  const action = await view.findByLabelText("What was promised?");
  expect(await runtime.server.requestsTo("POST", path)[0]!.json()).toEqual({
    excerpts: [
      { speaker: "Jenny Bin", day: expect.any(String), text: promise },
    ],
  });
  expect(view.queryByRole("button", { name: /^Create task for / })).toBeNull();
  expect(view.getByRole("link")).toHaveAttribute(
    "href",
    "/t/tenant-northstar/rooms/room-all/chat?message=mine",
  );
  fireEvent.change(action, { target: { value: "Share final schedule" } });
  fireEvent.click(view.getByRole("button", { name: "Confirm" }));
  expect(readLedger(key)[0]).toMatchObject({
    action: "Share final schedule",
    lane: "mine",
    status: "active",
  });
  fireEvent.click(
    view.getByRole("button", { name: "Create task for Share final schedule" }),
  );
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Create issue" }));
  expect(await view.findByRole("link", { name: "Open task" })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/dashboard/work-1",
  );
  expect(await runtime.server.requestsTo("POST", tasks)[0]!.json()).toEqual({
    title: "Share final schedule",
    description: "Due on 2026-12-20",
    priority: "medium",
    kind: "issue",
    assignee_actor_ids: ["actor-jenny"],
  });
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  const reopened = await open();
  expect(reopened.getByRole("link", { name: "Open task" })).toBeVisible();
  expect(
    reopened.queryByRole("button", { name: /^Create task for / }),
  ).toBeNull();
  expect(create).toHaveBeenCalledTimes(1);
  expect(runtime.server.requestsTo("POST", chat)).toHaveLength(0);
});

it("only offers later replies, then suggests settlement without closing automatically", async () => {
  const runtime = fixture();
  runtime.server.on("POST", path, () => ({
    suggestions: [
      {
        index: 0,
        quote: peer,
        owner: "",
        action: "reply",
        due: "",
        ambiguous: true,
      },
    ],
  }));
  const view = await choose("reply by");
  fireEvent.click(view.getByRole("button", { name: "Scan locally (1)" }));
  expect(await view.findByText(/Unclear deadline/)).toBeVisible();
  fireEvent.change(view.getByLabelText("Due date"), {
    target: { value: "2027-04-03" },
  });
  fireEvent.click(view.getByRole("button", { name: "Confirm" }));
  fireEvent.click(
    view.getByRole("button", { name: "Link evidence for reply" }),
  );
  fireEvent.click(view.getByRole("button", { name: "all" }));
  fireEvent.click(
    await view.findByRole("radio", { name: /Schedule attached/ }),
  );
  expect(view.getAllByRole("radio")).toHaveLength(1);
  fireEvent.click(view.getByRole("button", { name: "Link a reply" }));
  expect(view.getByText(/Does this reply/)).toBeVisible();
  expect(readLedger(key)[0]).toMatchObject({
    status: "active",
    lane: "waiting",
    due: "2027-04-03",
    evidence: { text: "Schedule attached." },
  });
  fireEvent.click(view.getByRole("button", { name: "Mark settled: reply" }));
  expect(readLedger(key)[0]?.status).toBe("done");
  fireEvent.click(
    view.getByRole("button", { name: "Restore commitment: reply" }),
  );
  fireEvent.click(
    view.getByRole("button", { name: "Unlink evidence for reply" }),
  );
  expect(readLedger(key)[0]?.evidence).toBeUndefined();
  expect(runtime.server.requestsTo("POST", chat)).toHaveLength(0);
  expect(runtime.server.requestsTo("POST", tasks)).toHaveLength(0);
});

it("keeps the selection after a preview failure and supports manual review and ignore without model access", async () => {
  const runtime = fixture();
  runtime.server.on("POST", path, () =>
    teamHubErrorResponse(503, "LOCAL_MODEL_UNAVAILABLE", "Try again later."),
  );
  const view = await choose("share the schedule");
  fireEvent.click(view.getByRole("button", { name: "Scan locally (1)" }));
  expect(await view.findByText("Try again later.")).toBeVisible();
  expect(readLedger(key)).toHaveLength(0);
  fireEvent.click(view.getByRole("button", { name: "Add manually" }));
  fireEvent.click(view.getByRole("button", { name: "Ignore" }));
  expect(readLedger(key)[0]?.status).toBe("ignored");
  expect(runtime.server.requestsTo("POST", tasks)).toHaveLength(0);
});

it("discards a cancelled preview even when the transport returns late", async () => {
  const runtime = fixture();
  let resolve!: (value: unknown) => void;
  const response = new Promise<unknown>((r) => {
    resolve = r;
  });
  runtime.server.on("POST", path, () => response);
  const view = await choose("reply by");
  fireEvent.click(view.getByRole("button", { name: "Scan locally (1)" }));
  await waitFor(() =>
    expect(runtime.server.requestsTo("POST", path)).toHaveLength(1),
  );
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  resolve({
    suggestions: [
      {
        index: 0,
        quote: peer,
        owner: "",
        action: "reply",
        due: "",
        ambiguous: true,
      },
    ],
  });
  expect(
    await view.findByRole("button", { name: "Scan locally (1)" }),
  ).toBeVisible();
  expect(readLedger(key)).toEqual([]);
});

it("reads a selected transcript version and a chat together, keeping each original location after a merge", async () => {
  const runtime = fixture();
  const doc = await seedRoomUpload(runtime, "commitment-transcript", {
    file: new File(
      [
        "# Notes\n\n[01:02 - 01:05] Speaker 2: I will share the schedule.\n\n[01:06 - 01:08] Speaker 1: Great.",
      ],
      "transcript.md",
      { type: "text/markdown" },
    ),
    representationFormat: "markdown",
  });
  runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
    items: [
      {
        id: "meeting-1",
        kind: "meeting",
        title: "Weekly sync",
        meeting: {
          transcript_document_id: doc.id,
          transcript_version_id: "version-commitment-transcript",
          started_at: "2026-12-19T10:00:00Z",
        },
      },
    ],
  }));
  runtime.server.on("POST", path, () => ({
    suggestions: [
      {
        index: 0,
        quote: promise,
        owner: "",
        action: "share the schedule",
        due: "2026-12-20",
        ambiguous: false,
      },
      {
        index: 1,
        quote: "I will share the schedule.",
        owner: "",
        action: "share the schedule",
        due: "",
        ambiguous: false,
      },
    ],
  }));
  const view = await choose("share the schedule");
  fireEvent.click(view.getByRole("button", { name: "Choose another source" }));
  fireEvent.click(view.getByRole("button", { name: "Meetings" }));
  expect(
    runtime.server.requestsTo(
      "GET",
      "/v0/document-versions/{documentVersionId}",
    ),
  ).toHaveLength(0);
  fireEvent.click(await view.findByRole("button", { name: /Weekly sync/ }));
  fireEvent.click(await view.findByRole("checkbox", { name: /Speaker 2/ }));
  fireEvent.click(view.getByRole("button", { name: "Scan locally (2)" }));
  expect(await view.findByDisplayValue("Speaker 2")).toBeVisible();
  const meeting = within(view.getAllByRole("article")[0]!);
  fireEvent.click(meeting.getByText("Merge into…"));
  fireEvent.click(meeting.getByRole("button", { name: /Jenny Bin/ }));
  expect(readLedger(key)).toHaveLength(1);
  expect(readLedger(key)[0]?.mentions).toHaveLength(2);
  expect(view.getByRole("link", { name: /Weekly sync/ })).toHaveAttribute(
    "href",
    "/t/tenant-northstar/library/meetings?entry=meeting-1&file=summary&at=62",
  );
  expect(JSON.stringify(readLedger(key))).not.toContain("Great.");
});

it("fails closed on a wrong-space message and omits archived rooms", async () => {
  const runtime = fixture();
  const original = runtime.seed.messagesByRoom.get("room-all")![0]!;
  runtime.seed.rooms.push({
    ...runtime.seed.rooms[0]!,
    id: "archived",
    name: "Private archive",
    archived_at: "2026-12-19T11:00:00Z",
  });
  runtime.seed.messagesByRoom.set("room-all", [
    { ...original, tenant_id: "unrelated" },
  ]);
  const view = await open();
  fireEvent.click(view.getByRole("button", { name: "Find commitments" }));
  expect(view.queryByText("Private archive")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "all" }));
  expect(await view.findByRole("alert")).toBeVisible();
  expect(view.queryByText(promise)).toBeNull();
  expect(runtime.server.requestsTo("POST", path)).toHaveLength(0);
});

it("offers the same entry before the first issue makes the filter bar visible", async () => {
  const runtime = fixture();
  runtime.seed.workItems = [];
  fireEvent.click(await screen.findByRole("button", { name: "Commitments" }));
  expect(
    await screen.findByRole("dialog", { name: "Commitments" }),
  ).toBeVisible();
  expect(runtime.server.requestsTo("GET", chat)).toHaveLength(0);
  expect(
    runtime.server.requestsTo("GET", "/v0/tenants/{tenantId}/memory"),
  ).toHaveLength(0);
});

it("reloads and reconciles changes from another window when retrying a save conflict", async () => {
  const existing = draft(
    {
      location: {
        kind: "chat",
        roomId: "room-all",
        messageId: "mine",
        actorId: "actor-jenny",
      },
      label: "all",
      speaker: "Jenny Bin",
      at: "2026-12-19T12:00:00Z",
      text: promise,
    },
    "actor-jenny",
  );
  const fromOtherTab = draft(
    {
      location: {
        kind: "chat",
        roomId: "room-all",
        messageId: "peer",
        actorId: "actor-peer",
      },
      label: "all",
      speaker: "Alex",
      at: "2026-12-19T12:05:00Z",
      text: peer,
    },
    "actor-jenny",
  );
  saveLedger(key, [], [existing]);
  fixture();
  const view = await open();
  // Simulate another tab adding a record while this dialog stays open.
  saveLedger(key, [existing], [fromOtherTab, existing]);
  fireEvent.change(view.getByLabelText("What was promised?"), {
    target: { value: "Share updated schedule" },
  });
  fireEvent.click(view.getByRole("button", { name: "Confirm" }));
  expect(view.getByRole("alert")).toHaveTextContent(
    /Changes haven’t been saved/,
  );
  fireEvent.click(view.getByRole("button", { name: "Retry saving" }));
  expect(view.queryByRole("alert")).toBeNull();
  const stored = readLedger(key);
  expect(stored).toHaveLength(2);
  expect(stored.find((row) => row.id === fromOtherTab.id)).toMatchObject({
    owner: "Alex",
    status: "review",
  });
  expect(stored.find((row) => row.id === existing.id)).toMatchObject({
    action: "Share updated schedule",
    status: "active",
  });
});
