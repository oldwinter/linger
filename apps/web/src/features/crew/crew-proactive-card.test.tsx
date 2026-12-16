import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeQuietUntil } from "@/features/rooms/another-me-quiet";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import {
  TeamHubError,
  TeamHubTransportError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type {
  CrewOverview,
  CrewRevisionSummary,
  CrewSuggestion,
} from "./crew-model";
import { CrewMyRulesSection } from "./crew-my-rules-section";
import { CrewProactiveCard } from "./crew-proactive-card";
import { crewOverviewQueryKey } from "./crew-queries";
import type { CrewApiAdapter } from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";

function createTestSuggestion(
  overrides: Partial<CrewSuggestion> = {},
): CrewSuggestion {
  return {
    base_crew_version: 2,
    bottlenecks: [],
    created_at: "2026-12-13T08:00:00Z",
    evidence_items: [],
    expires_at: FUTURE_ISO,
    facts: [],
    headline: "Let Mina wrap up the weekly issue.",
    id: "csug-proactive-1",
    matter_key: "scenario:weekly_newsletter:manual_handoff",
    operations: [],
    origin: "proactive",
    out_of_scope_followups: [],
    recommended_template: "expert_panel",
    stale: false,
    status: "proposed",
    summary:
      "In 3 of the last 4 issues, you forwarded Kai's notes to Mina by hand.",
    template_lens: "expert_panel",
    unchanged_guarantees: [{ code: "history_preserved" }],
    verdict: "propose",
    ...overrides,
  };
}

function createDueReviewRevision(
  overrides: Partial<CrewRevisionSummary> = {},
): CrewRevisionSummary {
  return {
    applied_at: "2026-12-13T16:00:00Z",
    applied_crew_version: 3,
    applied_operation_ids: ["op_exp_role"],
    base_crew_version: 2,
    id: "crev-due-1",
    review: {
      after: {
        comparable_task_count: 2,
        manual_handoff_count: 0,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 1,
      },
      before: {
        comparable_task_count: 4,
        manual_handoff_count: 0,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 28,
      },
      feedback: [],
      minimum_comparable_tasks: 2,
      readiness: "ready",
      revision_id: "crev-due-1",
    },
    summary:
      '\u5c0f\u590f asks you first in "Weekend Outing" (1 change applied)',
    template_kind: "expert_panel",
    undoable: true,
    ...overrides,
  };
}

function createTestOverview(
  overrides: Partial<CrewOverview> = {},
): CrewOverview {
  return {
    active_suggestion: createTestSuggestion(),
    another_me_room_id: "room-am",
    availability: { status: "ready" },
    crew_state_version: 2,
    groups: [],
    helpers: [],
    preferences: {
      declined_matter_keys: [],
      preferred_templates: ["expert_panel"],
      proactive_enabled: true,
      updated_at: "2026-12-13T08:00:00Z",
    },
    recent_revisions: [],
    recent_suggestions: [],
    scenarios: [],
    templates: [],
    ...overrides,
  };
}

function createMockAdapter(
  overrides: Partial<CrewApiAdapter> = {},
): CrewApiAdapter {
  return {
    actOnSuggestion: vi.fn(),
    applySuggestion: vi.fn(),
    diagnose: vi.fn(),
    dryRun: vi.fn(),
    getOverview: vi.fn().mockResolvedValue(createTestOverview()),
    getRevisionReview: vi.fn(),
    submitRevisionFeedback: vi.fn(),
    undoRevision: vi.fn(),
    updatePreferences: vi.fn(),
    ...overrides,
  };
}

function renderWithProviders(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider
        runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
      >
        {ui}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("CrewProactiveCard & CrewMyRulesSection", () => {
  beforeEach(() => {
    writeQuietUntil("acct-1", undefined);
  });

  afterEach(() => {
    resetLanguageForTest();
  });

  it("renders in Another Me direct room and opens the shared organizer with suggestionId", async () => {
    const adapter = createMockAdapter();
    const onOpenOrganizer = vi.fn();

    renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-am"
        adapter={adapter}
        anotherMeRoomId="room-am"
        isDirectRoom
        onOpenOrganizer={onOpenOrganizer}
        tenantId="tenant-1"
      />,
    );

    expect(
      await screen.findByTestId("crew-proactive-card"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Review how your helpers work together"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("crew-proactive-open"));
    expect(onOpenOrganizer).toHaveBeenCalledWith({
      entry: "proactive",
      initialStep: "preview",
      suggestionId: "csug-proactive-1",
    });
  });

  it("never renders in group rooms or when quiet hold is active", async () => {
    const adapter = createMockAdapter();

    renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-group-1"
        adapter={adapter}
        anotherMeRoomId="room-am"
        isDirectRoom={false}
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );
    expect(screen.queryByTestId("crew-proactive-card")).toBeNull();
    expect(adapter.getOverview).not.toHaveBeenCalled();

    writeQuietUntil("acct-1", Date.now() + 60_000);
    renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-am"
        adapter={adapter}
        anotherMeRoomId="room-am"
        isDirectRoom
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("crew-proactive-card")).toBeNull();
    });
  });

  it("persists snooze via actOnSuggestion and hides only after server confirms", async () => {
    const actOnSuggestion = vi.fn().mockResolvedValue({
      preferences: {
        declined_matter_keys: [],
        preferred_templates: ["expert_panel"],
        proactive_enabled: true,
        snoozed_until: FUTURE_ISO,
        updated_at: "2026-12-13T08:05:00Z",
      },
      suggestion: createTestSuggestion({ status: "snoozed" }),
    });
    const overview = createTestOverview();
    Reflect.deleteProperty(overview, "preferences");
    const adapter = createMockAdapter({
      actOnSuggestion,
      getOverview: vi.fn().mockResolvedValue(overview),
    });

    renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-am"
        adapter={adapter}
        anotherMeRoomId="room-am"
        isDirectRoom
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    await screen.findByTestId("crew-proactive-card");
    fireEvent.click(screen.getByTestId("crew-proactive-snooze"));

    await waitFor(() => {
      expect(actOnSuggestion).toHaveBeenCalledWith(
        "tenant-1",
        "csug-proactive-1",
        { action: "snooze", snooze_hours: 168 },
      );
      expect(screen.queryByTestId("crew-proactive-card")).toBeNull();
    });
  });

  it("persists all_proactive opt-out and never fakes success on network failure", async () => {
    const actOnSuggestion = vi
      .fn()
      .mockRejectedValueOnce(new TeamHubTransportError())
      .mockResolvedValueOnce({
        preferences: {
          declined_matter_keys: ["scenario:weekly_newsletter:manual_handoff"],
          preferred_templates: [],
          proactive_enabled: false,
          updated_at: "2026-12-13T08:06:00Z",
        },
        suggestion: createTestSuggestion({ status: "dismissed" }),
      });
    const adapter = createMockAdapter({ actOnSuggestion });

    renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-am"
        adapter={adapter}
        anotherMeRoomId="room-am"
        isDirectRoom
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    await screen.findByTestId("crew-proactive-card");
    fireEvent.click(screen.getByTestId("crew-proactive-optout"));
    expect(await screen.findByTestId("crew-proactive-error")).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.getByTestId("crew-proactive-card")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("crew-proactive-optout"));
    await waitFor(() => {
      expect(actOnSuggestion).toHaveBeenLastCalledWith(
        "tenant-1",
        "csug-proactive-1",
        { action: "dismiss", suppress_scope: "all_proactive" },
      );
      expect(screen.queryByTestId("crew-proactive-card")).toBeNull();
    });
  });

  it("allows re-enabling proactive suggestions in My Rules without faking failures", async () => {
    const updatePreferences = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "internal",
          message: "Try later",
          status: 500,
        }),
      )
      .mockResolvedValueOnce({
        declined_matter_keys: [],
        preferred_templates: [],
        proactive_enabled: true,
        updated_at: "2026-12-13T08:07:00Z",
      });
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        createTestOverview({
          preferences: {
            declined_matter_keys: [],
            preferred_templates: [],
            proactive_enabled: false,
            updated_at: "2026-12-13T08:00:00Z",
          },
        }),
      ),
      updatePreferences,
    });

    renderWithProviders(
      <CrewMyRulesSection
        accountId="acct-1"
        adapter={adapter}
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    const toggle = await screen.findByTestId("my-rules-crew-toggle");
    await waitFor(() => {
      expect(toggle).toHaveTextContent("Turn on suggestions");
    });

    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(toggle).toHaveTextContent("Turn on suggestions");

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle).toHaveTextContent("Pause suggestions");
    });
    expect(updatePreferences).toHaveBeenLastCalledWith("tenant-1", {
      clear_snooze: true,
      proactive_enabled: true,
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Proactive crew suggestions are turned back on.",
    );
  });

  it("refetches GET /crew/overview when Another Me finishes a turn (busy true -> false)", async () => {
    const getOverview = vi
      .fn()
      .mockResolvedValueOnce(
        createTestOverview({ active_suggestion: undefined }),
      )
      .mockResolvedValueOnce(createTestOverview());
    const adapter = createMockAdapter({ getOverview });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewProactiveCard
            accountId="acct-1"
            activeRoomId="room-am"
            adapter={adapter}
            anotherMeRoomId="room-am"
            busy
            isDirectRoom
            onOpenOrganizer={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(getOverview).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("crew-proactive-card")).toBeNull();

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewProactiveCard
            accountId="acct-1"
            activeRoomId="room-am"
            adapter={adapter}
            anotherMeRoomId="room-am"
            busy={false}
            isDirectRoom
            onOpenOrganizer={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("crew-proactive-card"),
    ).toBeInTheDocument();
    expect(getOverview).toHaveBeenCalledTimes(2);
  });

  it("drops late snooze resolve and error in the same scope when a newer suggestion replaces the card", async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    let rejectSecond: ((reason: unknown) => void) | undefined;
    const actOnSuggestion = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectSecond = reject;
          }),
      ) as unknown as CrewApiAdapter["actOnSuggestion"];

    const adapter = createMockAdapter({ actOnSuggestion });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewProactiveCard
            accountId="acct-1"
            activeRoomId="room-am"
            adapter={adapter}
            anotherMeRoomId="room-am"
            isDirectRoom
            onOpenOrganizer={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("crew-proactive-card")).toHaveAttribute(
      "data-crew-suggestion-id",
      "csug-proactive-1",
    );

    // Start snooze for csug-proactive-1, then replace cache with newer csug-proactive-2 in the SAME scope.
    fireEvent.click(screen.getByTestId("crew-proactive-snooze"));
    act(() => {
      queryClient.setQueryData<CrewOverview>(
        crewOverviewQueryKey("tenant-1", "acct-1"),
        createTestOverview({
          active_suggestion: createTestSuggestion({
            id: "csug-proactive-2",
          }),
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId("crew-proactive-card")).toHaveAttribute(
        "data-crew-suggestion-id",
        "csug-proactive-2",
      );
    });

    // Late resolve for csug-proactive-1 must NOT overwrite csug-proactive-2.
    await act(async () => {
      resolveFirst?.({
        preferences: createTestOverview().preferences,
        suggestion: createTestSuggestion({
          id: "csug-proactive-1",
          status: "snoozed",
        }),
      });
    });
    expect(screen.getByTestId("crew-proactive-card")).toHaveAttribute(
      "data-crew-suggestion-id",
      "csug-proactive-2",
    );

    // Now start snooze on csug-proactive-2, replace with csug-proactive-3, then reject csug-proactive-2 late.
    fireEvent.click(screen.getByTestId("crew-proactive-snooze"));
    act(() => {
      queryClient.setQueryData<CrewOverview>(
        crewOverviewQueryKey("tenant-1", "acct-1"),
        createTestOverview({
          active_suggestion: createTestSuggestion({
            id: "csug-proactive-3",
          }),
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("crew-proactive-card")).toHaveAttribute(
        "data-crew-suggestion-id",
        "csug-proactive-3",
      );
    });

    await act(async () => {
      rejectSecond?.(new TeamHubTransportError("Network timeout"));
    });
    expect(screen.queryByTestId("crew-proactive-error")).toBeNull();
  });

  it("drops late snooze resolve and error across account switch, A->B->A bounce, and unmount", async () => {
    let rejectAcct1: ((reason: unknown) => void) | undefined;
    let resolveUnmounted: ((value: unknown) => void) | undefined;
    const actOnSuggestion = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectAcct1 = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveUnmounted = resolve;
          }),
      ) as unknown as CrewApiAdapter["actOnSuggestion"];

    const adapter = createMockAdapter({ actOnSuggestion });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewProactiveCard
            accountId="acct-1"
            activeRoomId="room-am"
            adapter={adapter}
            anotherMeRoomId="room-am"
            isDirectRoom
            onOpenOrganizer={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("crew-proactive-card");
    fireEvent.click(screen.getByTestId("crew-proactive-snooze"));

    // Rapid A -> B -> A bounce before first snooze rejects.
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewProactiveCard
            accountId="acct-2"
            activeRoomId="room-am"
            adapter={adapter}
            anotherMeRoomId="room-am"
            isDirectRoom
            onOpenOrganizer={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewProactiveCard
            accountId="acct-1"
            activeRoomId="room-am"
            adapter={adapter}
            anotherMeRoomId="room-am"
            isDirectRoom
            onOpenOrganizer={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      rejectAcct1?.(new TeamHubTransportError("Stale error after bounce"));
    });
    expect(screen.queryByTestId("crew-proactive-error")).toBeNull();

    // Unmount while second snooze is in-flight -> late resolve must NOT mutate cache.
    fireEvent.click(screen.getByTestId("crew-proactive-snooze"));
    unmount();
    await act(async () => {
      resolveUnmounted?.({
        preferences: {
          ...createTestOverview().preferences,
          proactive_enabled: false,
        },
        suggestion: createTestSuggestion({ status: "snoozed" }),
      });
    });
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey("tenant-1", "acct-1"),
    );
    expect(cached?.active_suggestion?.status).toBe("proposed");
  });

  it("shows honest layered data-scope disclosure in My Rules proactive check settings", async () => {
    const adapter = createMockAdapter();
    renderWithProviders(
      <CrewMyRulesSection
        accountId="acct-1"
        adapter={adapter}
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    const notice = await screen.findByTestId(
      "crew-data-scope-notice-proactive",
    );
    expect(notice).toHaveAttribute("data-crew-data-scope", "proactive");
    expect(notice).toHaveTextContent(
      "helpers, groups, scenarios, and structured usage records across areas",
    );
    expect(notice).toHaveTextContent("Chat message text is not scanned.");

    fireEvent.click(screen.getByTestId("crew-data-scope-toggle-proactive"));
    const details = screen.getByTestId("crew-data-scope-details-proactive");
    expect(details).toHaveTextContent("task titles");
    expect(details).toHaveTextContent("external model service");
    expect(details).toHaveTextContent(
      "Diagnosis records are kept by the system",
    );
    expect(details).toHaveTextContent("turn off proactive checks anytime");
  });

  it("localizes proactive follow-up review card from structured fields in zh-CN without leaking raw English receipt while preserving open and opt-out", async () => {
    await setLanguage("zh-CN");
    const updatePreferences = vi.fn().mockResolvedValue({
      declined_matter_keys: [],
      preferred_templates: ["expert_panel"],
      proactive_enabled: false,
      updated_at: "2026-12-13T17:00:00Z",
    });
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        createTestOverview({
          active_suggestion: undefined,
          recent_revisions: [createDueReviewRevision()],
        }),
      ),
      updatePreferences,
    });
    const onOpenOrganizer = vi.fn();

    renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-am"
        adapter={adapter}
        anotherMeRoomId="room-am"
        isDirectRoom
        onOpenOrganizer={onOpenOrganizer}
        tenantId="tenant-1"
      />,
    );

    const card = await screen.findByTestId("crew-proactive-card");
    expect(card).toHaveAttribute("data-crew-suggestion-id", "crev-due-1");
    expect(card.textContent).toContain(zhCN.crewProactive.reviewBadge);
    expect(card.textContent).toContain(
      zhCN.crewProactive.reviewHeadline.other
        .replace("{template}", zhCN.crewProactive.reviewTemplateExpertPanel)
        .replace("{count}", "1"),
    );
    expect(card.textContent).toContain(
      zhCN.crewProactive.reviewDetailWithTasks.other.replace("{count}", "2"),
    );
    expect(card.textContent).not.toContain("asks you first");
    expect(card.textContent).not.toContain("Weekend Outing");
    expect(card.textContent).not.toContain("1 change applied");
    expect(screen.queryByTestId("crew-proactive-snooze")).toBeNull();

    fireEvent.click(screen.getByTestId("crew-proactive-open"));
    expect(onOpenOrganizer).toHaveBeenCalledWith({
      entry: "proactive",
      initialStep: "review",
      revisionId: "crev-due-1",
    });

    fireEvent.click(screen.getByTestId("crew-proactive-optout"));
    await waitFor(() => {
      expect(updatePreferences).toHaveBeenCalledWith("tenant-1", {
        proactive_enabled: false,
      });
      expect(screen.queryByTestId("crew-proactive-card")).toBeNull();
    });
  });

  it("renders accurate English singular/plural and zero-count fallback on the proactive follow-up review card", async () => {
    const firstRevision = createDueReviewRevision({
      applied_operation_ids: ["op_exp_role"],
      id: "crev-en-1",
      review: {
        ...createDueReviewRevision().review,
        after: {
          ...createDueReviewRevision().review.after,
          comparable_task_count: 1,
        },
        revision_id: "crev-en-1",
      },
      template_kind: "expert_panel",
    });
    const firstRender = renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-am"
        adapter={createMockAdapter({
          getOverview: vi.fn().mockResolvedValue(
            createTestOverview({
              active_suggestion: undefined,
              recent_revisions: [firstRevision],
            }),
          ),
        })}
        anotherMeRoomId="room-am"
        isDirectRoom
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    const singularCard = await screen.findByTestId("crew-proactive-card");
    expect(singularCard.textContent).toContain(
      "Check how 1 recent \u201cSpecialist team\u201d change is working",
    );
    expect(singularCard.textContent).toContain(
      "1 comparable task completed since this update. Open to review before/after metrics and the original record.",
    );
    expect(singularCard.textContent).not.toContain("asks you first");
    expect(singularCard.textContent).not.toContain("1 changes");
    expect(singularCard.textContent).not.toContain("1 tasks");
    firstRender.unmount();

    const pluralRevision = createDueReviewRevision({
      applied_operation_ids: ["op_1", "op_2"],
      id: "crev-en-2",
      template_kind: "life_wheel",
    });
    const secondRender = renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-am"
        adapter={createMockAdapter({
          getOverview: vi.fn().mockResolvedValue(
            createTestOverview({
              active_suggestion: undefined,
              recent_revisions: [pluralRevision],
            }),
          ),
        })}
        anotherMeRoomId="room-am"
        isDirectRoom
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    const pluralCard = await screen.findByTestId("crew-proactive-card");
    expect(pluralCard.textContent).toContain(
      "Check how 2 recent \u201cLife wheel \u00b7 8 areas\u201d changes are working",
    );
    expect(pluralCard.textContent).toContain(
      "2 comparable tasks completed since this update. Open to review before/after metrics and the original record.",
    );
    secondRender.unmount();

    const fallbackRevision = createDueReviewRevision({
      applied_operation_ids: [],
      id: "crev-en-fallback",
      review: {
        ...createDueReviewRevision().review,
        after: {
          ...createDueReviewRevision().review.after,
          comparable_task_count: 0,
        },
        revision_id: "crev-en-fallback",
      },
      template_kind: "by_purpose",
    });
    renderWithProviders(
      <CrewProactiveCard
        accountId="acct-1"
        activeRoomId="room-am"
        adapter={createMockAdapter({
          getOverview: vi.fn().mockResolvedValue(
            createTestOverview({
              active_suggestion: undefined,
              recent_revisions: [fallbackRevision],
            }),
          ),
        })}
        anotherMeRoomId="room-am"
        isDirectRoom
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    const fallbackCard = await screen.findByTestId("crew-proactive-card");
    expect(fallbackCard.textContent).toContain(
      "Check how your recent \u201cBy purpose\u201d adjustment is working",
    );
    expect(fallbackCard.textContent).toContain(
      "Open to review before/after metrics, feedback, and the original record.",
    );
  });

  it("renders CrewMyRulesSection safely when overview returns null preferences/suggestions and blocks rapid double-click toggles (#1214, #1215)", async () => {
    let resolveUpdate!: (value: CrewOverview["preferences"]) => void;
    const updatePreferences = vi.fn(
      () =>
        new Promise<CrewOverview["preferences"]>((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue({
        preferences: null,
        suggestions: null,
      }),
      updatePreferences,
    });

    renderWithProviders(
      <CrewMyRulesSection
        accountId="acct-1"
        adapter={adapter}
        onOpenOrganizer={vi.fn()}
        tenantId="tenant-1"
      />,
    );

    const toggle = await screen.findByTestId("my-rules-crew-toggle");
    await waitFor(() => {
      expect(toggle).toBeEnabled();
      expect(toggle).toHaveTextContent("Pause suggestions");
    });

    // Rapid synchronous double-click before React flushes disabled state must only fire once.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(updatePreferences).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      resolveUpdate({
        declined_matter_keys: [],
        preferred_templates: [],
        proactive_enabled: false,
        updated_at: "2026-12-14T08:00:00Z",
      });
    });

    await waitFor(() => {
      expect(toggle).toHaveTextContent("Turn on suggestions");
      expect(toggle).toBeEnabled();
    });
    expect(updatePreferences).toHaveBeenCalledTimes(1);
  });
});
