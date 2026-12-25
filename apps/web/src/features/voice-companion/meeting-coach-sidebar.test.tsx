import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { VoiceCompanionClient } from "./api";
import { MeetingCoachSidebar } from "./meeting-coach-sidebar";
import { usePinCoachCardMutation, voiceCompanionCoachKey } from "./queries";
import type { MeetingCoachStateSnapshot } from "./types";

const sampleCoachState: MeetingCoachStateSnapshot = {
  privacy: {
    localOnly: true,
    cloudUploadBlocked: true,
    asrEndpointHost: "127.0.0.1:8765",
    llmEndpointHost: "127.0.0.1:11434",
  },
  quietMode: false,
  pinnedCardIds: ["card-fig"],
  windowChunkCount: 4,
  cards: [
    {
      id: "card-jargon",
      category: "jargon_gloss",
      title: "NRR",
      summary:
        "Net Revenue Retention — revenue kept and expanded from existing customers over 12 months.",
      speaker: "Elena",
      sourceExcerpt: "Our Q3 NRR reached 118%.",
      dedupeKey: "jargon:nrr",
      confidence: 0.92,
      createdAtMs: 12_000,
      pinned: false,
      origin: "deterministic",
    },
    {
      id: "card-fig",
      category: "key_figure",
      title: "Budget / Price: $85k",
      summary: "Marcus cited $85k. Verify scope and billing period.",
      speaker: "Marcus",
      sourceExcerpt: "The pilot budget is $85k for Q3.",
      dedupeKey: "figure:usd:85000",
      confidence: 0.95,
      createdAtMs: 25_000,
      pinned: true,
      origin: "deterministic",
    },
    {
      id: "card-risk",
      category: "commitment_or_risk",
      title: "Security / Compliance Gate",
      summary: "Marcus surfaced a security review blocker.",
      followUpQuestion:
        "Does this need security sign-off before the target launch date?",
      speaker: "Marcus",
      sourceExcerpt: "We are blocked on security review.",
      dedupeKey: "risk:security_compliance_gate",
      confidence: 0.9,
      createdAtMs: 42_000,
      pinned: false,
      origin: "deterministic",
    },
  ],
};

afterEach(() => {
  cleanup();
});

describe("MeetingCoachSidebar", () => {
  it("omits a duplicate local-only badge, filters hint cards, pins to notes, and toggles quiet mode", () => {
    const onTogglePinCard = vi.fn();
    const onToggleQuietMode = vi.fn();

    render(
      <MeetingCoachSidebar
        onTogglePinCard={onTogglePinCard}
        onToggleQuietMode={onToggleQuietMode}
        state={sampleCoachState}
      />,
    );

    // Local-audio badge lives once in the page header, never duplicated in the sidebar.
    expect(screen.queryByTestId("local-only-privacy-badge")).toBeNull();
    expect(screen.queryByText(/127\.0\.0\.1/)).toBeNull();

    // All three cards visible initially.
    expect(screen.getByText("NRR")).toBeInTheDocument();
    expect(screen.getByText("Budget / Price: $85k")).toBeInTheDocument();
    expect(screen.getByText("Security / Compliance Gate")).toBeInTheDocument();

    // Filter to Jargon only.
    fireEvent.click(screen.getByRole("tab", { name: "Jargon" }));
    expect(screen.getByText("NRR")).toBeInTheDocument();
    expect(screen.queryByText("Budget / Price: $85k")).not.toBeInTheDocument();

    // Filter to Risks & Questions and inspect suggested follow-up.
    fireEvent.click(screen.getByRole("tab", { name: "Risks & Questions" }));
    expect(
      screen.getByText(
        "Does this need security sign-off before the target launch date?",
      ),
    ).toBeInTheDocument();

    // Pin the risk card.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Pin Security / Compliance Gate to notes",
      }),
    );
    expect(onTogglePinCard).toHaveBeenCalledWith("card-risk", true);

    // Switch back to All and filter to Pinned only.
    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    fireEvent.click(screen.getByRole("button", { name: "1 pinned" }));
    expect(screen.getByText("Budget / Price: $85k")).toBeInTheDocument();
    expect(screen.queryByText("NRR")).not.toBeInTheDocument();

    // Toggle Quiet mode.
    fireEvent.click(screen.getByRole("button", { name: "Active" }));
    expect(onToggleQuietMode).toHaveBeenCalledWith(true);
  });

  it("ignores malformed cards in the list and pinned count", () => {
    render(
      <MeetingCoachSidebar
        onTogglePinCard={vi.fn()}
        onToggleQuietMode={vi.fn()}
        state={{ ...sampleCoachState, cards: [null as never, true as never] }}
      />,
    );
    expect(screen.getByText("Listening quietly on device")).toBeVisible();
  });

  it("renders the quiet-mode status banner when quietMode is enabled", () => {
    render(
      <MeetingCoachSidebar
        onTogglePinCard={vi.fn()}
        onToggleQuietMode={vi.fn()}
        state={{ ...sampleCoachState, quietMode: true }}
      />,
    );

    expect(screen.getByRole("status").textContent).toContain(
      "Quiet mode is on",
    );
    expect(screen.getByRole("button", { name: "Quiet" })).toBeInTheDocument();
  });

  it("falls back safely when a coach card has an unknown or empty category enum", () => {
    render(
      <MeetingCoachSidebar
        onTogglePinCard={vi.fn()}
        onToggleQuietMode={vi.fn()}
        state={{
          ...sampleCoachState,
          cards: [
            {
              ...sampleCoachState.cards[0]!,
              id: "card-unknown-enum",
              category: "action_item" as never,
              title: "Unknown category card",
            },
            {
              ...sampleCoachState.cards[0]!,
              id: "card-empty-enum",
              category: "" as never,
              title: "Empty category card",
            },
          ],
        }}
      />,
    );

    expect(screen.getByText("Unknown category card")).toBeVisible();
    expect(screen.getByText("action_item")).toBeVisible();
    expect(screen.getByText("Empty category card")).toBeVisible();
    expect(screen.getByText("Hint")).toBeVisible();
  });

  it("formats Unix epoch createdAtMs as wall-clock time while preserving relative mm:ss offsets", () => {
    const epochMs = Date.UTC(2026, 11, 8, 10, 30, 5);
    render(
      <MeetingCoachSidebar
        onTogglePinCard={vi.fn()}
        onToggleQuietMode={vi.fn()}
        state={{
          ...sampleCoachState,
          cards: [
            sampleCoachState.cards[0]!,
            {
              ...sampleCoachState.cards[1]!,
              id: "card-epoch",
              createdAtMs: epochMs,
            },
          ],
        }}
      />,
    );

    expect(screen.getByText("0:12")).toBeVisible();
    expect(screen.queryByText(/299\d+:\d{2}/)).toBeNull();
    expect(screen.getByText(/^\d{2}:\d{2}:05$/)).toBeVisible();
  });

  it("applies break-words and overflow-wrap:anywhere to long unbroken coach card text (#723)", () => {
    const longToken = "super_long_unbroken_token_".repeat(5);
    render(
      <MeetingCoachSidebar
        onTogglePinCard={vi.fn()}
        onToggleQuietMode={vi.fn()}
        state={{
          ...sampleCoachState,
          cards: [
            {
              ...sampleCoachState.cards[2]!,
              followUpQuestion: `FollowUp_${longToken}`,
              id: "card-long",
              sourceExcerpt: `Excerpt_${longToken}`,
              summary: `Summary_${longToken}`,
              title: `Title_${longToken}`,
            },
          ],
        }}
      />,
    );

    const titleEl = screen.getByText(`Title_${longToken}`);
    const summaryEl = screen.getByText(`Summary_${longToken}`);
    const excerptEl = screen.getByText(`"Excerpt_${longToken}"`);
    const followUpContainer = screen
      .getByText(`FollowUp_${longToken}`)
      .closest("div");

    for (const element of [titleEl, summaryEl, excerptEl, followUpContainer]) {
      expect(element).toHaveClass("break-words", "[overflow-wrap:anywhere]");
    }
  });

  it.each([{ cards: null }, { cards: [null, 42] }])(
    "handles invalid cached cards in usePinCoachCardMutation %#",
    async ({ cards }) => {
      const pinnedCard = { ...sampleCoachState.cards[0]!, pinned: true };
      const client = {
        setMeetingCoachCardPinned: vi
          .fn()
          .mockResolvedValue({ card: pinnedCard }),
      } as unknown as VoiceCompanionClient;

      const queryClient = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
      });
      queryClient.setQueryData<MeetingCoachStateSnapshot>(
        voiceCompanionCoachKey("local"),
        {
          ...sampleCoachState,
          cards: cards as never,
        },
      );

      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      );

      const { result } = renderHook(
        () => usePinCoachCardMutation(client, "local"),
        { wrapper },
      );

      result.current.mutate({ cardId: pinnedCard.id, pinned: true });

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true);
      });

      const updated = queryClient.getQueryData<MeetingCoachStateSnapshot>(
        voiceCompanionCoachKey("local"),
      );
      expect(updated?.cards).toEqual([]);
      expect(updated?.pinnedCardIds).toEqual([]);
    },
  );
});
