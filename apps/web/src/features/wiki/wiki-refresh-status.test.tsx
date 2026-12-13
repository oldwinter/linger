import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type {
  WikiRefreshDiagnostics,
  WikiRefreshFailureReason,
} from "./wiki-refresh";
import { clearAllWikiRefreshDismissals } from "./wiki-refresh-dismissal";
import {
  WikiRefreshBanner,
  WikiRefreshDiagnosticsBar,
  WikiRefreshFailureNotice,
} from "./wiki-refresh-status";

afterEach(() => {
  clearAllWikiRefreshDismissals();
});

describe("WikiRefreshBanner", () => {
  it("shows one quiet line only while a refresh writes pages", () => {
    const { rerender } = render(<WikiRefreshBanner refreshing />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Another Me is writing your Wiki",
    );
    expect(screen.getByRole("status")).not.toHaveTextContent(/ready/u);

    rerender(<WikiRefreshBanner refreshing={false} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("WikiRefreshFailureNotice", () => {
  function renderNotice(
    props: Partial<Parameters<typeof WikiRefreshFailureNotice>[0]> = {},
  ) {
    return render(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed
          hasPublishedWiki
          latestRefreshId="refresh-1"
          refreshing={false}
          tenantId="tenant-northstar"
          {...props}
        />
      </MemoryRouter>,
    );
  }

  it("hides transient generic failures when a published Wiki already exists", () => {
    renderNotice({ failureReason: undefined, hasPublishedWiki: true });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a collapsed indicator for initial-build generic failures without a Settings link", () => {
    renderNotice({
      failureReason: "future_reason" as WikiRefreshFailureReason,
      hasPublishedWiki: false,
    });
    const trigger = screen.getByRole("button", {
      name: "Wiki couldn't update right now.",
    });
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(trigger);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wiki couldn't update right now.",
    );
    expect(
      screen.queryByRole("link", { name: "Open Settings › Computers" }),
    ).toBeNull();
  });

  it.each([
    [
      "runtime_incompatible",
      "Wiki update paused — update your local Runtime or check its model setting.",
    ],
    [
      "runtime_auth_required",
      "Wiki update paused — sign in to your local Runtime to resume.",
    ],
    [
      "runtime_unavailable",
      "Wiki update paused — your local Runtime isn't ready right now.",
    ],
    [
      "computer_offline",
      "Wiki hasn't updated because your Computer was offline. Open LingerX on your Computer to resume.",
    ],
  ] as const)(
    "reveals actionable guidance and Settings link for %s",
    (reason, detail) => {
      renderNotice({ failureReason: reason });
      const trigger = screen.getByRole("button", { name: detail });
      expect(screen.queryByRole("alert")).toBeNull();

      fireEvent.click(trigger);
      expect(screen.getByRole("alert")).toHaveTextContent(detail);
      expect(
        screen.getByRole("link", { name: "Open Settings › Computers" }),
      ).toHaveAttribute("href", "/t/tenant-northstar/settings/computers");
    },
  );

  it("keeps the popover pinned when clicking a hovered trigger and opens on first touch tap", () => {
    renderNotice({ failureReason: "runtime_auth_required" });
    const trigger = screen.getByRole("button", {
      name: /sign in to your local Runtime/,
    });

    // Mouse hover opens the popover; clicking pins it open instead of closing it.
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("alert")).toBeVisible();
    fireEvent.pointerDown(trigger, { pointerType: "mouse" });
    fireEvent.focus(trigger);
    fireEvent.pointerUp(trigger, { pointerType: "mouse" });
    fireEvent.click(trigger);
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("alert")).toBeVisible();

    // A second click toggles the pinned popover closed.
    fireEvent.pointerDown(trigger, { pointerType: "mouse" });
    fireEvent.pointerUp(trigger, { pointerType: "mouse" });
    fireEvent.click(trigger);
    expect(screen.queryByRole("alert")).toBeNull();

    // Touch tap focuses the button before click; the first tap still opens it.
    fireEvent.pointerEnter(trigger, { pointerType: "touch" });
    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.focus(trigger);
    fireEvent.pointerUp(trigger, { pointerType: "touch" });
    fireEvent.click(trigger);
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("closes on Escape even when focus is inside the popover without reopening", () => {
    renderNotice({ failureReason: "runtime_auth_required" });
    const trigger = screen.getByRole("button", {
      name: /sign in to your local Runtime/,
    });
    fireEvent.click(trigger);
    const link = screen.getByRole("link", {
      name: "Open Settings › Computers",
    });
    link.focus();
    expect(document.activeElement).toBe(link);

    fireEvent.keyDown(link, { key: "Escape" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps a pinned popover open when clicking text inside it and recovers keyboard focus after pointer drag-off", () => {
    renderNotice({ failureReason: "runtime_auth_required" });
    const trigger = screen.getByRole("button", {
      name: /sign in to your local Runtime/,
    });

    // Pin open via touch tap, then blur with relatedTarget === null (as when
    // tapping non-focusable message prose inside the popover).
    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.focus(trigger);
    fireEvent.pointerUp(trigger, { pointerType: "touch" });
    fireEvent.click(trigger);
    expect(screen.getByRole("alert")).toBeVisible();

    fireEvent.blur(trigger, { relatedTarget: null });
    expect(screen.getByRole("alert")).toBeVisible();

    // Tapping outside closes the pinned popover.
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("alert")).toBeNull();

    // Pressing down and dragging off the trigger must not disable later Tab focus.
    fireEvent.pointerDown(trigger, { pointerType: "mouse" });
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    fireEvent.focus(trigger);
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("persists dismissal in memory when sessionStorage writes fail while reads still succeed", () => {
    const originalSetItem = Storage.prototype.setItem;
    const setItemError = new DOMException(
      "Quota exceeded",
      "QuotaExceededError",
    );
    Storage.prototype.setItem = () => {
      throw setItemError;
    };
    try {
      renderNotice({
        failureReason: "runtime_auth_required",
        latestRefreshId: "refresh-quota",
      });
      fireEvent.click(
        screen.getByRole("button", { name: /sign in to your local Runtime/ }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Dismiss Wiki update notice" }),
      );
      expect(
        screen.queryByRole("button", { name: /sign in to your local Runtime/ }),
      ).toBeNull();
    } finally {
      Storage.prototype.setItem = originalSetItem;
    }
  });

  it("resets open state across refresh cycles and tenant switches", () => {
    const { rerender } = renderNotice({
      failureReason: "runtime_auth_required",
      latestRefreshId: "refresh-1",
    });
    fireEvent.click(
      screen.getByRole("button", { name: /sign in to your local Runtime/ }),
    );
    expect(screen.getByRole("alert")).toBeVisible();

    // A refresh cycle unmounts the notice; the next failure starts collapsed.
    rerender(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed={false}
          hasPublishedWiki
          latestRefreshId="refresh-2"
          refreshing
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );
    rerender(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed
          failureReason="runtime_auth_required"
          hasPublishedWiki
          latestRefreshId="refresh-2"
          refreshing={false}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("alert")).toBeNull();

    // Switching tenants while open also starts collapsed.
    fireEvent.click(
      screen.getByRole("button", { name: /sign in to your local Runtime/ }),
    );
    expect(screen.getByRole("alert")).toBeVisible();
    rerender(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed
          failureReason="runtime_auth_required"
          hasPublishedWiki
          latestRefreshId="refresh-2"
          refreshing={false}
          tenantId="tenant-other"
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("persists dismissal for the same refresh failure and reappears on a newer failure", () => {
    const { rerender } = renderNotice({
      failureReason: "runtime_auth_required",
      latestRefreshId: "refresh-1",
    });
    fireEvent.click(
      screen.getByRole("button", { name: /sign in to your local Runtime/ }),
    );
    const dismissButton = screen.getByRole("button", {
      name: "Dismiss Wiki update notice",
    });
    expect(dismissButton).toHaveAttribute("data-voice-close", "");

    fireEvent.click(dismissButton);
    expect(
      screen.queryByRole("button", { name: /sign in to your local Runtime/ }),
    ).toBeNull();

    rerender(
      <MemoryRouter>
        <WikiRefreshFailureNotice
          failed
          failureReason="runtime_auth_required"
          hasPublishedWiki
          latestRefreshId="refresh-2"
          refreshing={false}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole("button", { name: /sign in to your local Runtime/ }),
    ).toBeVisible();
  });
});

describe("WikiRefreshDiagnosticsBar", () => {
  function renderBar(
    props: Partial<Parameters<typeof WikiRefreshDiagnosticsBar>[0]> = {},
    onRefresh?: (body: unknown) => {
      outcome: "accepted" | "already_latest" | "in_progress" | "no_sources";
    },
  ) {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/refresh",
      ({ body }) => onRefresh?.(body) ?? { outcome: "accepted" as const },
    );
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    return render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WikiRefreshDiagnosticsBar
              failed={false}
              refreshing={false}
              tenantId="tenant-northstar"
              {...props}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
  }

  const failedDiagnostics: WikiRefreshDiagnostics = {
    last_succeeded_at: "2026-12-04T19:47:06Z",
    last_failed_at: "2026-12-05T17:58:54Z",
    latest_refresh: {
      id: "refresh_1206",
      status: "failed",
      outcome: "failed",
      error_code: "candidate_unavailable",
      created_at: "2026-12-05T16:00:00Z",
      updated_at: "2026-12-05T17:58:54Z",
      sources_deferred: false,
      followup_requested: false,
    },
    sources: {
      usable_count: 353,
      published_count: 165,
      pending_count: 190,
      deferred_count: 1,
      excluded_count: 2,
      deferred_samples: [
        {
          source_id: "doc_arch",
          source_kind: "document",
          title: "Architecture.md",
          status: "unsettled",
          tries: 2,
        },
        {
          source_id: "sess_1",
          source_kind: "session",
          title: "Core Room 2026-12-05",
          status: "pending",
          tries: 0,
        },
      ],
      excluded_samples: [
        {
          document_id: "doc_patch",
          title: "fix.patch",
          source: "my_pages",
          reason: "unsupported_type",
        },
        {
          document_id: "doc_scan",
          title: "scan.pdf",
          source: "gmail",
          reason: "scanned",
        },
      ],
    },
    collections: {
      projects: 5,
      topics: 0,
      contacts: 0,
      clients: 0,
      sessions: 0,
      total: 5,
    },
  };

  it("renders nothing when diagnostics are absent and refresh has not failed", () => {
    const { container } = renderBar();
    expect(container).toBeEmptyDOMElement();
  });

  it("surfaces candidate_unavailable failure, drawer details, and targeted document refresh", async () => {
    const bodies: unknown[] = [];
    renderBar(
      {
        diagnostics: failedDiagnostics,
        failed: true,
        failureReason: undefined,
      },
      (body) => {
        bodies.push(body);
        return { outcome: "accepted" };
      },
    );

    expect(
      screen.getByText(
        "Wiki refresh failed during page generation. Retry to process pending sources.",
      ),
    ).toBeVisible();
    expect(screen.getByText("165 synced")).toBeVisible();
    expect(screen.getByText("190 pending")).toBeVisible();
    expect(screen.getByText("1 deferred")).toBeVisible();
    expect(screen.getByText("2 skipped")).toBeVisible();

    const toggle = screen.getByRole("button", { name: "Details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    expect(screen.getByText("candidate_unavailable")).toBeVisible();
    expect(screen.getByText("Projects: 5")).toBeVisible();
    expect(screen.getByText("Topics: 0")).toBeVisible();
    expect(screen.getByText("Architecture.md")).toBeVisible();
    expect(screen.getByText("Deferred (attempt 2)")).toBeVisible();
    expect(screen.getByText("Core Room 2026-12-05")).toBeVisible();
    expect(screen.getByText("fix.patch")).toBeVisible();
    expect(screen.getByText("Unsupported file type")).toBeVisible();
    expect(screen.getByText("scan.pdf")).toBeVisible();
    expect(screen.getByText("Scanned PDF without text layer")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Refresh source Architecture.md" }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Wiki refresh started.",
    );
    expect(bodies).toEqual([{ document_ids: ["doc_arch"] }]);
  });

  it("retries full refresh on Retry click and links Computer Settings for runtime errors", async () => {
    const bodies: unknown[] = [];
    renderBar(
      {
        diagnostics: {
          ...failedDiagnostics,
          latest_refresh: {
            ...failedDiagnostics.latest_refresh!,
            error_code: "runtime_auth_required",
          },
        },
        failed: true,
        failureReason: "runtime_auth_required",
      },
      (body) => {
        bodies.push(body);
        return { outcome: "in_progress" };
      },
    );

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(
      screen.getByRole("link", { name: "Open Settings › Computers" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/computers");

    fireEvent.click(screen.getByRole("button", { name: "Retry refresh" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "A Wiki refresh is already running.",
    );
    expect(bodies).toEqual([undefined]);
  });

  it("links Background models for runtime_rate_limited and shows effective generator engine", async () => {
    renderBar({
      diagnostics: {
        ...failedDiagnostics,
        latest_refresh: {
          ...failedDiagnostics.latest_refresh!,
          error_code: "runtime_rate_limited",
        },
      },
      failed: true,
      failureReason: "runtime_rate_limited",
    });

    expect(
      screen.getByText(
        "Wiki update paused — the configured Runtime reached its rate or quota limit. Switch its model or retry once quota resets.",
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(
      screen.getByRole("link", {
        name: "Open Settings › Background models",
      }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/system-models");
    expect(
      screen.getByRole("link", { name: "Configure model" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/system-models");
    expect(await screen.findByText("Following Another Me")).toBeVisible();
  });

  it("renders a 4-segment source pipeline bar for published, pending, deferred, and excluded counts", () => {
    const { container } = renderBar({
      diagnostics: {
        ...failedDiagnostics,
        latest_refresh: {
          ...failedDiagnostics.latest_refresh!,
          status: "settled",
          error_code: undefined,
        },
        sources: {
          ...failedDiagnostics.sources,
          published_count: 10,
          pending_count: 3,
          deferred_count: 2,
          excluded_count: 5,
        },
      },
      failed: false,
      failureReason: undefined,
    });

    expect(screen.getByTestId("wiki-source-pipeline-bar")).toBeVisible();
    expect(
      screen.getByRole("img", { name: "Wiki source pipeline breakdown" }),
    ).toBeVisible();
    expect(
      container.querySelector('[data-segment-id="published"]'),
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-segment-id="pending"]'),
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-segment-id="deferred"]'),
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-segment-id="excluded"]'),
    ).toBeInTheDocument();
  });

  it("keeps the pipeline status headline readable without mid-word truncation on narrow viewports (#938)", () => {
    const { container } = renderBar({
      diagnostics: {
        ...failedDiagnostics,
        last_succeeded_at: undefined,
        latest_refresh: undefined,
        sources: {
          ...failedDiagnostics.sources,
          published_count: 0,
          pending_count: 2,
          deferred_count: 0,
          excluded_count: 0,
        },
      },
      failed: false,
      failureReason: undefined,
    });

    const statusRow = container.querySelector('[data-status="ok"]');
    expect(statusRow).toHaveClass("min-w-[min(100%,14rem)]");
    const headline = screen.getByText("Wiki has not been published yet");
    expect(headline).not.toHaveClass("truncate");
  });
});
