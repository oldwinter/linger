import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LifeAlchemyPage } from "./life-alchemy-page";
import { lifeAlchemyMessages as m } from "./life-alchemy.messages";
import type { LifeAlchemyOverview, LifeTicket } from "./queries";

const TENANT_ID = "ten_alpha";

function makeSampleTicket(overrides: Partial<LifeTicket> = {}): LifeTicket {
  return {
    flipped_note: "Example back-of-stub reflection.",
    generated_at: "2026-12-07T15:00:00Z",
    highlights: [
      {
        id: "hl_01",
        source_date: "2026-12-04",
        source_kind: "pocket_note",
        source_ref: "pocket_note:2026-12-04",
        text: "Wrapped [title] review early and saved notes in [path].",
      },
    ],
    id: "lt_sample_preview",
    is_sample: true,
    month_key: "2026-12",
    owner_actor_id: "act_human",
    redacted: true,
    redacted_title: "Sample receipt · 2026-12",
    redaction_count: 2,
    serial_no: "SAMPLE-202612",
    source_refs: [
      {
        source_date: "2026-12-04",
        source_kind: "pocket_note",
        source_ref: "pocket_note:2026-12-04",
      },
    ],
    stamp_kind: "lantern",
    stats_json: {
      active_days: 18,
      daily_reports: 9,
      meetings: 7,
      pocket_notes: 14,
      tasks_resolved: 8,
      tracking_done: 4,
      weekly_reports: 2,
    },
    subtitle: "Zero-privacy preview stub showing monthly scraps.",
    tenant_id: TENANT_ID,
    title: "Sample receipt · 2026-12",
    updated_at: "2026-12-07T15:00:00Z",
    ...overrides,
  };
}

function renderLifeAlchemy(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  const router = createMemoryRouter(
    [
      {
        element: <LifeAlchemyPage />,
        path: "/t/:tenantId/library/life-alchemy",
      },
      {
        element: <div>Wiki home</div>,
        path: "/t/:tenantId/library/wiki",
      },
    ],
    {
      initialEntries: [`/t/${TENANT_ID}/library/life-alchemy`],
    },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, router, runtime };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LifeAlchemyPage (#05 light)", () => {
  it("loads overview with redact=true by default, shows sample preview and collecting 14-day bar", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenRedact: Array<string | null> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/life-alchemy/overview",
      ({ query }) => {
        seenRedact.push(query.get("redact"));
        const body: LifeAlchemyOverview = {
          max_tickets: 36,
          redacted: true,
          reference_day: "2026-12-07",
          sample_preview: true,
          tickets: [makeSampleTicket()],
          undercurrent: {
            evidence_days: 6,
            required_days: 14,
            status: "collecting",
          },
        };
        return body;
      },
    );

    renderLifeAlchemy(runtime);

    expect(
      await screen.findByTestId("life-alchemy-sample-banner"),
    ).toBeInTheDocument();
    expect(seenRedact).toEqual(["true"]);
    expect(screen.getByTestId("life-ticket-2026-12")).toHaveAttribute(
      "data-sample",
      "true",
    );
    expect(screen.getByTestId("life-alchemy-undercurrent")).toHaveTextContent(
      "6 / 14 days",
    );
  });

  it("requires inline two-step confirmation before switching to redact=false without window.confirm", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const runtime = createTestTeamHubRuntime();
    const seenRedact: Array<string | null> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/life-alchemy/overview",
      ({ query }) => {
        const isRedacted = query.get("redact") !== "false";
        seenRedact.push(query.get("redact"));
        const body: LifeAlchemyOverview = {
          max_tickets: 36,
          redacted: isRedacted,
          reference_day: "2026-12-07",
          sample_preview: false,
          tickets: [
            makeSampleTicket({
              id: "lt_real_1",
              is_sample: false,
              redacted: isRedacted,
              serial_no: "LX-202612-18",
              title: isRedacted
                ? "Month receipt · 2026-12"
                : "Steady closure · 2026-12",
            }),
          ],
          undercurrent: {
            evidence_days: 10,
            required_days: 14,
            status: "collecting",
          },
        };
        return body;
      },
    );

    renderLifeAlchemy(runtime);
    await screen.findByText("Month receipt · 2026-12");

    fireEvent.click(screen.getByTestId("life-alchemy-redact-toggle"));
    expect(confirmSpy).not.toHaveBeenCalled();

    const strip = screen.getByTestId("life-alchemy-unredact-confirm");
    expect(strip).toBeInTheDocument();

    // Cancel keeps redact=true.
    fireEvent.click(
      within(strip).getByRole("button", { name: "Keep redacted" }),
    );
    expect(
      screen.queryByTestId("life-alchemy-unredact-confirm"),
    ).not.toBeInTheDocument();
    expect(seenRedact).toEqual(["true"]);

    // Escape also dismisses the inline unredact confirmation strip.
    fireEvent.click(screen.getByTestId("life-alchemy-redact-toggle"));
    expect(
      screen.getByTestId("life-alchemy-unredact-confirm"),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByTestId("life-alchemy-unredact-confirm"),
    ).not.toBeInTheDocument();

    // Confirm triggers redact=false.
    fireEvent.click(screen.getByTestId("life-alchemy-redact-toggle"));
    fireEvent.click(screen.getByRole("button", { name: "Show labels" }));
    await screen.findByText("Steady closure · 2026-12");
    expect(seenRedact).toEqual(["true", "false"]);
  });

  it("supports flipping stub, blocking 422 secret notes, saving clean back reflection, slow flashback, and 14-day undercurrent actions", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentTicket = makeSampleTicket({
      flipped_note: "",
      id: "lt_real_2",
      is_sample: false,
      redacted: true,
      serial_no: "LX-202612-15",
      stamp_kind: "paper",
      title: "Month receipt · 2026-12",
    });
    let showFlashback = true;
    let undercurrentStatus: "surfaced" | "trying" | "muted" = "surfaced";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/life-alchemy/overview",
      (): LifeAlchemyOverview => ({
        max_tickets: 36,
        redacted: true,
        reference_day: "2026-12-07",
        sample_preview: false,
        slow_flashback: showFlashback
          ? {
              days_ago: 30,
              distance_kind: "one_month",
              excerpt: "Kept mornings quiet before review.",
              redacted: true,
              redaction_count: 1,
              source_date: "2026-11-07",
              source_kind: "pocket_note",
              source_ref: "pocket_note:2026-11-07",
            }
          : undefined,
        tickets: [currentTicket],
        undercurrent:
          undercurrentStatus === "muted"
            ? {
                evidence_days: 16,
                required_days: 14,
                status: "muted",
              }
            : {
                evidence_days: 16,
                experiment: {
                  ends_at:
                    undercurrentStatus === "trying"
                      ? "2026-12-21T15:00:00Z"
                      : undefined,
                  evidence_days: 16,
                  evidence_summary:
                    "14 of 40 trailing entries landed on Tuesdays.",
                  feedback_note: "",
                  hypothesis: "Worth leaving one quiet block on Tuesdays.",
                  id: "lue_1",
                  pattern_key: "weekly_rhythm_peak",
                  required_days: 14,
                  signal: {
                    evidence_days: 16,
                    metric: "weekday_share",
                    peak_label: "Tuesday",
                    ratio: 0.35,
                    required_days: 14,
                  },
                  started_at:
                    undercurrentStatus === "trying"
                      ? "2026-12-07T15:00:00Z"
                      : undefined,
                  status: undercurrentStatus,
                  title: "Tuesdays carry the densest trace",
                  updated_at: "2026-12-07T15:00:00Z",
                },
                required_days: 14,
                status: undercurrentStatus,
              },
      }),
    );

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/life-alchemy/tickets/{ticketId}",
      ({ body }) => {
        const parsed = body as {
          flipped_note?: string;
          stamp_kind?: LifeTicket["stamp_kind"];
        };
        if (parsed.flipped_note?.includes("sk-proj-")) {
          return new Response(
            JSON.stringify({
              error: {
                code: "SENSITIVE_INPUT_BLOCKED",
                message: "Contains secret",
              },
            }),
            {
              headers: { "content-type": "application/json" },
              status: 422,
            },
          );
        }
        currentTicket = {
          ...currentTicket,
          flipped_note: parsed.flipped_note ?? currentTicket.flipped_note,
          stamp_kind: parsed.stamp_kind ?? currentTicket.stamp_kind,
          updated_at: "2026-12-07T16:00:00Z",
        };
        return currentTicket;
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/life-alchemy/flashback/action",
      () => {
        showFlashback = false;
        return {
          action: "save_note" as const,
          flashback_date: "2026-12-07",
          saved_to_pocket: true,
          source_ref: "pocket_note:2026-11-07",
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/life-alchemy/undercurrents/{experimentId}/action",
      ({ body }) => {
        const parsed = body as { action: "try" | "dismiss" | "mute" };
        if (parsed.action === "try") undercurrentStatus = "trying";
        if (parsed.action === "mute") undercurrentStatus = "muted";
        return {
          ends_at: "2026-12-21T15:00:00Z",
          evidence_days: 16,
          evidence_summary: "14 of 40 trailing entries landed on Tuesdays.",
          feedback_note: "",
          hypothesis: "Worth leaving one quiet block on Tuesdays.",
          id: "lue_1",
          pattern_key: "weekly_rhythm_peak",
          required_days: 14,
          signal: {
            evidence_days: 16,
            metric: "weekday_share",
            required_days: 14,
          },
          started_at: "2026-12-07T15:00:00Z",
          status: undercurrentStatus,
          title: "Tuesdays carry the densest trace",
          updated_at: "2026-12-07T16:00:00Z",
        };
      },
    );

    renderLifeAlchemy(runtime);

    // Save slow flashback line to Pocket Notes.
    const fb = await screen.findByTestId("life-alchemy-flashback");
    expect(fb).toHaveTextContent("One month ago");
    fireEvent.click(
      within(fb).getByRole("button", { name: "Save to Pocket Notes" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("life-alchemy-flashback"),
      ).not.toBeInTheDocument();
    });

    // Flip ticket, try saving secret -> 422 inline alert.
    fireEvent.click(screen.getByRole("button", { name: "Flip stub" }));
    const textarea = screen.getByLabelText("Margin reflection");
    fireEvent.change(textarea, { target: { value: "sk-proj-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save back" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "secret or credential",
    );

    // Switch stamp + save clean note (card stays flipped without remounting and shows status).
    fireEvent.click(screen.getByRole("button", { name: "Sprout" }));
    fireEvent.change(textarea, { target: { value: "Calm steady sprint." } });
    fireEvent.click(screen.getByRole("button", { name: "Save back" }));
    await waitFor(() => {
      expect(currentTicket.flipped_note).toBe("Calm steady sprint.");
      expect(currentTicket.stamp_kind).toBe("sprout");
    });
    expect(screen.getByLabelText("Margin reflection")).toBeVisible();
    expect(screen.getByText("Saved to this stub.")).toBeVisible();

    // Undercurrent try -> mute.
    const uc = screen.getByTestId("life-alchemy-undercurrent");
    fireEvent.click(
      within(uc).getByRole("button", { name: "Try for 14 days" }),
    );
    await waitFor(() => {
      expect(uc).toHaveTextContent("2026-12-21");
    });
    fireEvent.click(within(uc).getByRole("button", { name: "Mute" }));
    await waitFor(() => {
      expect(uc).toHaveTextContent("muted");
    });
  });

  it("keeps copy free of exclamation marks and fake $0.00 placeholders in English and Chinese", () => {
    const sampleParams = {
      count: 3,
      current: 5,
      date: "2026-12-07",
      days: 20,
      finished: 12,
      max: 280,
      meetings: 7,
      month: "2026-12",
      notes: 14,
      percent: 33,
      total: 14,
      weekday: "Tuesday",
    };
    for (const [key, value] of Object.entries(m)) {
      const en = translate(value, sampleParams as never);
      const zh = (zhCN.lifeAlchemy as Record<string, string>)[key] ?? "";
      expect(en).not.toMatch(/[!！]/u);
      expect(en).not.toContain("$0.00");
      expect(zh.length).toBeGreaterThan(0);
      expect(zh).not.toMatch(/[!！]/u);
      expect(zh).not.toContain("$0.00");
    }
  });
});
