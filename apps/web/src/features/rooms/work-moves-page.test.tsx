import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTeamMdDocument } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { seedTeamMd } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { normalizeTeamMdDocument } from "./task-sidebar/team-md-query";
import {
  isKnownCollaboratePattern,
  patternAccountMessage,
  patternTitle,
  workMoves,
  workMoveText,
} from "./work-moves";
import { WorkMovesPage } from "./work-moves-page";

afterEach(cleanup);

function renderWorkMovesPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  return render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-qa/rooms/room-main/how-work-moves"]}
          >
            <Routes>
              <Route
                element={<WorkMovesPage />}
                path="/t/:tenantId/rooms/:roomId/how-work-moves"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

describe("workMoves & team-md normalization hardening", () => {
  it("normalizes null/non-object root payloads, Go nil-slices, missing orchestrator, and malformed scalar fields", () => {
    for (const invalidRoot of [null, undefined, [], "raw", 42, true]) {
      expect(normalizeTeamMdDocument(invalidRoot)).toBeNull();
      expect(
        workMoves(invalidRoot as unknown as TeamHubTeamMdDocument),
      ).toEqual([]);
    }

    const malformed = {
      collaborate_pattern: { nested: true },
      members: [
        null,
        undefined,
        "bad",
        42,
        [],
        {
          actor_id: { bad: 1 },
          name: { nested: "bad" },
          receive_from: ["Codex"],
          report_to: ["Codex"],
          role: ["bad"],
        },
        {
          actor_id: "actor-worker",
          name: "Worker",
          receive_from: [null, 123, { bad: 1 }, "", "   ", "Codex"],
          report_to: null,
          role: { bad: 1 },
        },
      ],
      orchestrator: null,
      raw_markdown: 99,
      revision: Number.NaN,
      task_goal: { nested: "invalid" },
      updated_at: null,
    };

    const normalized = normalizeTeamMdDocument(malformed);
    expect(normalized).not.toBeNull();
    expect(normalized?.orchestrator).toEqual({
      actor_id: "",
      name: "",
      receive_from: [],
      report_to: [],
    });
    expect(normalized?.task_goal).toBe("");
    expect(normalized?.revision).toBe(0);
    expect(normalized?.members).toHaveLength(2);
    expect(normalized?.members[1]).toEqual({
      actor_id: "actor-worker",
      name: "Worker",
      receive_from: ["Codex"],
      report_to: [],
    });

    // Direct workMoves call on unnormalized malformed input never leaks objects.
    const directSteps = workMoves(
      malformed as unknown as TeamHubTeamMdDocument,
    );
    expect(directSteps).toEqual([
      { kind: "handoff", other: "Worker", who: "Codex" },
    ]);
    expect(directSteps.map(workMoveText)).toEqual([
      "Codex hands the work to Worker.",
    ]);
  });

  it("handles unknown forward-compatible patterns and prototype keys safely via Map lookups", () => {
    for (const unknownPattern of [
      "swarm-consensus-v2",
      "__proto__",
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "",
      null,
      undefined,
      {},
      123,
    ]) {
      expect(isKnownCollaboratePattern(unknownPattern)).toBe(false);
      const titleMsg = patternTitle(unknownPattern);
      const accountMsg = patternAccountMessage(unknownPattern);
      expect(typeof titleMsg.id).toBe("string");
      expect(typeof accountMsg.id).toBe("string");
      expect(translate(titleMsg)).toBe("Room collaboration");
      expect(translate(accountMsg)).toContain("team.md");
    }

    expect(isKnownCollaboratePattern("classify-and-act")).toBe(true);
    expect(translate(patternTitle("classify-and-act"))).toBe(
      "Classify and act",
    );

    const protoDoc = {
      ...structuredClone(seedTeamMd),
      collaborate_pattern:
        "__proto__" as unknown as TeamHubTeamMdDocument["collaborate_pattern"],
      members: [
        {
          actor_id: "actor-proto",
          name: "constructor",
          receive_from: ["__proto__"],
          report_to: ["toString"],
          role: "Checks edge cases",
        },
      ],
      orchestrator: {
        actor_id: "actor-lead",
        name: "__proto__",
        receive_from: [],
        report_to: [],
      },
    };
    expect(workMoves(protoDoc).map(workMoveText)).toEqual([
      "__proto__ starts the work.",
      "__proto__ hands the work to constructor.",
      "constructor reports back to toString.",
    ]);
  });
});

describe("WorkMovesPage (<StrictMode>)", () => {
  it("renders cleanly when /team-md returns Go nil-slices and an unknown forward-compatible collaborate_pattern", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () => ({
      collaborate_pattern: "swarm-consensus-v2",
      members: [
        {
          actor_id: "actor-research",
          name: "Researcher",
          receive_from: null,
          report_to: null,
          role: "Gathers evidence",
        },
        {
          actor_id: "actor-editor",
          name: "Editor",
          receive_from: ["Lead"],
          report_to: ["Lead"],
          role: "Verifies final output",
        },
      ],
      orchestrator: {
        actor_id: "actor-lead",
        name: "Lead",
        receive_from: null,
        report_to: null,
        role: "Coordinates the room",
      },
      raw_markdown: "# team.md",
      revision: 3,
      task_goal: "Deliver the quarterly summary without regressions.",
      updated_at: "2026-12-28T00:00:00Z",
    }));

    renderWorkMovesPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "Room collaboration" }),
    ).toBeVisible();
    expect(
      screen.getByText("Deliver the quarterly summary without regressions."),
    ).toBeVisible();
    expect(screen.getByText("Lead starts the work.")).toBeVisible();
    expect(screen.getByText("Lead hands the work to Editor.")).toBeVisible();
    expect(screen.getByText("Editor reports back to Lead.")).toBeVisible();
  });

  it("renders cleanly with members: null, missing orchestrator, and prototype-key pattern", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () => ({
      collaborate_pattern: "toString",
      members: null,
      orchestrator: null,
      raw_markdown: "",
      revision: 1,
      task_goal: "Handle empty protocol gracefully.",
      updated_at: "2026-12-28T00:00:00Z",
    }));

    renderWorkMovesPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "Room collaboration" }),
    ).toBeVisible();
    expect(screen.getByText("Handle empty protocol gracefully.")).toBeVisible();
    expect(screen.queryByRole("list", { name: "Work path" })).toBeNull();
  });

  it.each([
    { label: "null", payload: null },
    { label: "string", payload: "malformed-root" },
    { label: "number", payload: 42 },
    { label: "array", payload: [] },
  ])(
    "renders empty state when /team-md returns non-object root payload ($label)",
    async ({ payload }) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () => payload);

      renderWorkMovesPage(runtime);

      expect(
        await screen.findByText(
          "No collaboration plan yet. When an agent publishes one, the path shows up here.",
        ),
      ).toBeVisible();
    },
  );

  it("preserves known pattern titles and accounts for standard team.md documents", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () =>
      structuredClone(seedTeamMd),
    );

    renderWorkMovesPage(runtime);

    expect(
      await screen.findByRole("heading", { name: "Cross verification" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "One person prepares the work. Another checks it and sends the findings back.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Codex starts the work.")).toBeVisible();
  });
});
