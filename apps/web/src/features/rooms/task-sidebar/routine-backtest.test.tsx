// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoutineBacktest,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import { RoutineDialog } from "./routine-dialog";

const routine: TeamHubScheduledRoutine = {
  id: "rt-check",
  room_id: "room-check",
  revision: 3,
  created_by_actor_id: "owner",
  name: "Release alerts",
  enabled: true,
  instruction: "Do not run",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  cadence: {
    kind: "event_listener",
    timezone: "UTC",
    event_rules: [{ source: "slack", event: "message" }],
  },
};
const empty: TeamHubRoutineBacktest = {
  items: [],
  missing_sources: [],
  scheduled_runs: 0,
  truncated: false,
};
const sample = {
  at: "2026-10-15T12:30:00Z",
  source: "slack",
  event: "message",
  duplicate_of: 0,
  saved: { reason: "match", rule: 1 },
  draft: { reason: "contains", rule: 1 },
} as const;
afterEach(cleanup);
async function editor(handler: TestRouteHandler) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("POST", "/v0/routines/{routineId}/backtest", handler);
  const onSaved = vi.fn(async () => {});
  render(
    <MemoryRouter>
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoutineDialog
            client={runtime.client}
            roomId={routine.room_id}
            routine={routine}
            mentionOptions={[]}
            onClose={() => {}}
            onSaved={onSaved}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  const open = await screen.findByRole("button", { name: "Backtest changes" });
  fireEvent.click(open);
  return { open, onSaved, server: runtime.server };
}
function compare() {
  fireEvent.click(screen.getByRole("button", { name: "Compare triggers" }));
}

it("compares an unsaved filter, explains the differences and returns to the intact draft without saving or running", async () => {
  let submitted: unknown;
  const { open, onSaved, server } = await editor(({ body }) => {
    submitted = body;
    return {
      ...empty,
      items: [
        sample,
        { ...sample, saved: sample.draft, draft: sample.saved },
        { ...sample, duplicate_of: 1 },
        { ...sample, draft: { reason: "incomplete", rule: 1 } },
      ],
    };
  });
  fireEvent.click(screen.getByTestId("event-rule-more-filters-0"));
  const input = screen.getByPlaceholderText("Keyword or phrase to match");
  fireEvent.change(input, { target: { value: "review" } });
  compare();
  expect(await screen.findByText(/Saved 2 · Draft 1/)).toBeVisible();
  expect(submitted).toEqual({
    expected_revision: 3,
    start: expect.any(String),
    end: expect.any(String),
    draft: {
      ...routine.cadence,
      event_rules: [{ source: "slack", event: "message", contains: "review" }],
    },
  });
  expect(screen.getByText(/Same event as #1/)).toBeVisible();
  expect(screen.getByText(/Required event fields/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Missed (1)" }));
  expect(
    screen.getByText(/Draft · Rule 1 · Required text was absent/),
  ).toBeVisible();
  expect(screen.queryByText(/Same event as #1/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to draft" }));
  expect(open).toHaveFocus();
  expect(input).toHaveValue("review");
  expect(onSaved).not.toHaveBeenCalled();
  expect(
    server.requests
      .filter((req) => req.method !== "GET")
      .map((req) => new URL(req.url).pathname),
  ).toEqual(["/v0/routines/rt-check/backtest"]);
});

it("distinguishes missing history and zero matches, clears stale results and recovers from a conflict", async () => {
  let calls = 0;
  await editor(() => {
    calls++;
    if (calls === 1) return teamHubErrorResponse(409, "CONFLICT");
    if (calls === 2) return empty;
    return { ...empty, items: [{ ...sample, saved: sample.draft }] };
  });
  compare();
  expect(await screen.findByText(/saved automation changed/i)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText(/No accessible events/)).toBeVisible();
  compare();
  expect(await screen.findByText(/Neither version matched/)).toBeVisible();
  fireEvent.change(screen.getByLabelText("From"), { target: { value: "" } });
  expect(screen.queryByText(/Neither version matched/)).toBeNull();
  expect(
    screen.getByRole("button", { name: "Compare triggers" }),
  ).toBeDisabled();
});

it("cancels an in-flight read and ignores a late response", async () => {
  let signal: AbortSignal | undefined;
  let resolve!: (value: TeamHubRoutineBacktest) => void;
  await editor(({ request }) => {
    signal = request.signal;
    return new Promise<TeamHubRoutineBacktest>((done) => {
      resolve = done;
    });
  });
  compare();
  await waitFor(() => expect(signal?.aborted).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Cancel comparison" }));
  await waitFor(() => expect(signal?.aborted).toBe(true));
  resolve(empty);
  expect(screen.queryByText(/No accessible events/)).toBeNull();
  expect(
    screen.getByRole("button", { name: "Compare triggers" }),
  ).toBeEnabled();
});
