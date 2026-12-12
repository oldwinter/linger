import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { agentLookAroundMessages as m } from "./agent-look-around.messages";
import { AgentLookAroundSection } from "./agent-look-around-section";

// Covers commit a592335e3 (look-around-strict-range-and-prototype-safe-enum).

const KNOWN_STATUS_LABELS: Record<string, string> = {
  auto_disabled: translate(m.statusAutoDisabled),
  failed: translate(m.statusFailed),
  idle: translate(m.statusIdle),
  queued: translate(m.statusQueued),
  running: translate(m.statusRunning),
  skipped_asleep: translate(m.statusSkippedAsleep),
  skipped_unchanged: translate(m.statusSkippedUnchanged),
  succeeded: translate(m.statusSucceeded),
};

const KNOWN_PRIORITY_LABELS: Record<string, string> = {
  high: translate(m.priorityHigh),
  low: translate(m.priorityLow),
  medium: translate(m.priorityMedium),
  urgent: translate(m.priorityUrgent),
};

const KNOWN_CATEGORY_LABELS: Record<string, string> = {
  channel_followup: translate(m.categoryChannelFollowup),
  ci_failure: translate(m.categoryCiFailure),
  code_health: translate(m.categoryCodeHealth),
  general: translate(m.categoryGeneral),
  issue_triage: translate(m.categoryIssueTriage),
  pr_review: translate(m.categoryPrReview),
  stale_branch: translate(m.categoryStaleBranch),
};

function isStrictIntInRange(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/u.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

describe("AgentLookAroundSection strict range validation and prototype-safe enum resolution [a592335e3]", () => {
  afterEach(() => {
    cleanup();
  });

  it("safely hydrates partial configs and resolves arbitrary or prototype enum keys without throwing or leaking Object.prototype", async () => {
    const protoOrEnumArb = fc.oneof(
      fc.constantFrom(
        "constructor",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "__proto__",
        "isPrototypeOf",
        "toLocaleString",
      ),
      fc.constantFrom(null, undefined, "", "   ", 42, {}, []),
      fc.constantFrom(
        "idle",
        "queued",
        "running",
        "succeeded",
        "skipped_unchanged",
        "skipped_asleep",
        "failed",
        "auto_disabled",
        "low",
        "medium",
        "high",
        "urgent",
        "pr_review",
        "ci_failure",
        "general",
      ),
      fc.stringMatching(/^custom_[a-z0-9]{1,8}$/),
    );

    const scenarioArb = fc.record({
      activeHoursEnd: fc.oneof(
        fc.integer({ min: 1, max: 24 }),
        fc.constantFrom(null, undefined, Number.NaN, "bad"),
      ),
      activeHoursStart: fc.oneof(
        fc.integer({ min: 0, max: 23 }),
        fc.constantFrom(null, undefined, Number.NaN, "bad"),
      ),
      cadencePreset: fc.oneof(
        fc.constantFrom("weekdays_4h", "daily", "custom_hours", "", null),
      ),
      category: protoOrEnumArb,
      intervalHours: fc.oneof(
        fc.integer({ min: 1, max: 168 }),
        fc.constantFrom(null, undefined, Number.NaN, Number.POSITIVE_INFINITY),
      ),
      lastStatus: protoOrEnumArb,
      maxDurationSec: fc.oneof(
        fc.integer({ min: 60, max: 1800 }),
        fc.constantFrom(null, undefined, Number.NaN),
      ),
      priority: protoOrEnumArb,
      scopeChannels: fc.oneof(
        fc.array(fc.stringMatching(/^#[a-z0-9-]{1,8}$/), { maxLength: 3 }),
        fc.constantFrom(null, undefined, "not-an-array", 123),
      ),
      scopeRepos: fc.oneof(
        fc.array(fc.stringMatching(/^org\/repo[0-9]$/), { maxLength: 3 }),
        fc.constantFrom(null, undefined, "not-an-array", {}),
      ),
      timezone: fc.oneof(
        fc.constantFrom("UTC", "America/New_York", null, undefined, 99),
      ),
    });

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (s) => {
        cleanup();
        const runtime = createTestTeamHubRuntime();
        runtime.server.on(
          "GET",
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
          () => ({
            active_hours_end: s.activeHoursEnd,
            active_hours_start: s.activeHoursStart,
            cadence_preset: s.cadencePreset,
            consecutive_failures: 0,
            enabled: true,
            interval_hours: s.intervalHours,
            last_status: s.lastStatus,
            max_duration_sec: s.maxDurationSec,
            scope_channels: s.scopeChannels,
            scope_repos: s.scopeRepos,
            timezone: s.timezone,
          }),
        );
        runtime.server.on(
          "GET",
          "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
          () => ({
            active_count: 1,
            featured_suggestions_limit: 3,
            items: [
              {
                category: s.category,
                id: "sug-1",
                priority: s.priority,
                status: "open",
                summary: "Inspect branch",
                title: "Check stale branch",
              },
            ],
            max_active_suggestions: 20,
          }),
        );

        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const { container } = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <AgentLookAroundSection agentId="agent-1" tenantId="tenant-1" />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        await screen.findByRole("button", { name: translate(m.saveSettings) });
        await screen.findByText("Check stale branch");

        expect(container.textContent).not.toContain("[native code]");

        // Verify resolveEnumLabel output for last_status
        const expectedStatus =
          typeof s.lastStatus === "string" && s.lastStatus.trim().length > 0
            ? Object.prototype.hasOwnProperty.call(
                KNOWN_STATUS_LABELS,
                s.lastStatus,
              )
              ? KNOWN_STATUS_LABELS[s.lastStatus]!
              : s.lastStatus
            : translate(m.statusIdle);
        expect(container.textContent).toContain(expectedStatus);

        // Verify resolveEnumLabel output for priority & category
        const expectedPriority =
          typeof s.priority === "string" && s.priority.trim().length > 0
            ? Object.prototype.hasOwnProperty.call(
                KNOWN_PRIORITY_LABELS,
                s.priority,
              )
              ? KNOWN_PRIORITY_LABELS[s.priority]!
              : s.priority
            : translate(m.priorityMedium);
        const expectedCategory =
          typeof s.category === "string" && s.category.trim().length > 0
            ? Object.prototype.hasOwnProperty.call(
                KNOWN_CATEGORY_LABELS,
                s.category,
              )
              ? KNOWN_CATEGORY_LABELS[s.category]!
              : s.category
            : translate(m.categoryGeneral);
        expect(container.textContent).toContain(expectedPriority);
        expect(container.textContent).toContain(expectedCategory);

        // Verify draftFromConfig safely coerced timezone and scope arrays
        const tzInput = screen.getByLabelText<HTMLInputElement>(
          translate(m.timezoneLabel),
        );
        expect(tzInput.value).toBe(
          typeof s.timezone === "string" ? s.timezone : "UTC",
        );
        const reposInput = screen.getByLabelText<HTMLInputElement>(
          translate(m.scopeReposLabel),
        );
        expect(reposInput.value).toBe(
          Array.isArray(s.scopeRepos) ? s.scopeRepos.join(", ") : "",
        );
      }),
      { numRuns: 18 },
    );
  });

  it("enforces strict safe-integer range parsing on save, rejecting floats, scientific notation, unsafe integers, and out-of-range values", async () => {
    const candidateNumberArb = (min: number, max: number) =>
      fc.oneof(
        fc.integer({ min, max }).map(String),
        fc.constantFrom(
          String(min - 1),
          String(max + 1),
          `${min}.5`,
          `${min}.0`,
          "1e2",
          "9007199254740993",
          "-1",
          "",
          `${min}ms`,
        ),
      );

    const scenarioArb = fc.record({
      endRaw: candidateNumberArb(1, 24),
      intervalRaw: candidateNumberArb(1, 168),
      maxDurationRaw: candidateNumberArb(60, 1800),
      startRaw: candidateNumberArb(0, 23),
    });

    const runtime = createTestTeamHubRuntime();
    const patchSpy = vi.fn(({ body }: { body: unknown }) => ({
      active_hours_end: 18,
      active_hours_start: 9,
      cadence_preset: "custom_hours",
      consecutive_failures: 0,
      enabled: true,
      interval_hours: 4,
      last_status: "idle",
      max_duration_sec: 300,
      scope_channels: [],
      scope_repos: [],
      timezone: "UTC",
      ...(typeof body === "object" && body !== null ? body : {}),
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      () => ({
        active_hours_end: 18,
        active_hours_start: 9,
        cadence_preset: "custom_hours",
        consecutive_failures: 0,
        enabled: true,
        interval_hours: 4,
        last_status: "idle",
        max_duration_sec: 300,
        scope_channels: [],
        scope_repos: [],
        timezone: "UTC",
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
      () => ({
        active_count: 0,
        featured_suggestions_limit: 3,
        items: [],
        max_active_suggestions: 20,
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      patchSpy,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AgentLookAroundSection agentId="agent-1" tenantId="tenant-1" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const saveBtn = await screen.findByRole("button", {
      name: translate(m.saveSettings),
    });
    const intervalInput = screen.getByLabelText<HTMLInputElement>(
      translate(m.intervalHoursLabel),
    );
    const maxDurationInput = screen.getByLabelText<HTMLInputElement>(
      translate(m.maxDurationLabel),
    );
    const startInput = screen.getByLabelText<HTMLInputElement>(
      translate(m.windowStartLabel),
    );
    const endInput = screen.getByLabelText<HTMLInputElement>(
      translate(m.windowEndLabel),
    );

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (s) => {
        patchSpy.mockClear();

        fireEvent.change(intervalInput, { target: { value: s.intervalRaw } });
        fireEvent.change(maxDurationInput, {
          target: { value: s.maxDurationRaw },
        });
        fireEvent.change(startInput, { target: { value: s.startRaw } });
        fireEvent.change(endInput, { target: { value: s.endRaw } });

        // Read the exact values held by the inputs after DOM number-input normalization
        const actualInterval = isStrictIntInRange(intervalInput.value, 1, 168);
        const actualDuration = isStrictIntInRange(
          maxDurationInput.value,
          60,
          1800,
        );
        const actualStart = isStrictIntInRange(startInput.value, 0, 23);
        const actualEnd = isStrictIntInRange(endInput.value, 1, 24);

        const allValid =
          actualInterval !== null &&
          actualDuration !== null &&
          actualStart !== null &&
          actualEnd !== null &&
          actualStart < actualEnd;

        fireEvent.click(saveBtn);

        if (allValid) {
          await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
          const sent = patchSpy.mock.calls[0]![0].body as Record<
            string,
            unknown
          >;
          expect(sent.interval_hours).toBe(actualInterval);
          expect(sent.max_duration_sec).toBe(actualDuration);
          expect(sent.active_hours_start).toBe(actualStart);
          expect(sent.active_hours_end).toBe(actualEnd);
        } else {
          expect(patchSpy).not.toHaveBeenCalled();
          expect(intervalInput.getAttribute("aria-invalid")).toBe(
            actualInterval === null ? "true" : null,
          );
          expect(maxDurationInput.getAttribute("aria-invalid")).toBe(
            actualDuration === null ? "true" : null,
          );
          expect(startInput.getAttribute("aria-invalid")).toBe(
            actualStart === null ? "true" : null,
          );
          expect(endInput.getAttribute("aria-invalid")).toBe(
            actualEnd === null ? "true" : null,
          );
        }
      }),
      { numRuns: 30 },
    );
  });
});
