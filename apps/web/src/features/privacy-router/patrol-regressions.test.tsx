// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  LatencyWaterfall,
  formatDurationMs,
} from "@/components/ui/telemetry-viz";
import { mergeReleaseHighlights } from "@/features/desktop-update/release-unbox-model";
import { buildJumpPlaces } from "@/features/jump/jump-places";
import { previewAirlockRedaction } from "@/features/local-jury/redaction-preview";
import {
  createPrivacyRouterClient,
  normalizePrivacyRouterOverview,
  type PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import { categoryMessage } from "@/features/privacy-router/privacy-shield-popover";
import { networkMessages } from "@/features/system-monitor/network-activity.messages";
import { label as networkActivityLabel } from "@/features/system-monitor/network-activity-shared";

describe("2026-12-13 hidden-feature patrol regressions", () => {
  it("falls back safely in categoryMessage for lowercase and non-enum backend categories", () => {
    expect(categoryMessage("email")).toBe(categoryMessage("EMAIL"));
    expect(categoryMessage("custom_term")).toBe(categoryMessage("CUSTOM_TERM"));
    expect(categoryMessage("unknown_custom_tag")).toBe(
      categoryMessage("CUSTOM_TERM"),
    );
  });

  it("preserves direct-channel high-risk pre-send blocking when forceScan is true in off/permissive modes", () => {
    const sample = "Private key: -----BEGIN RSA PRIVATE KEY-----";
    const offForced = previewAirlockRedaction(sample, {
      policyMode: "off",
      forceScan: true,
    });
    expect(offForced.blockedCount).toBeGreaterThan(0);

    const permissiveForced = previewAirlockRedaction(sample, {
      policyMode: "permissive",
      forceScan: true,
    });
    expect(permissiveForced.blockedCount).toBeGreaterThan(0);

    const permissiveUnforced = previewAirlockRedaction(sample, {
      policyMode: "permissive",
      forceScan: false,
    });
    expect(permissiveUnforced.blockedCount).toBe(0);
  });

  it("falls back to replayLatest highlights when baseline >= current (e.g. after rollback)", () => {
    const merged = mergeReleaseHighlights({
      baselineVersion: "0.4.2",
      currentVersion: "0.4.1",
      isZh: false,
      feed: {
        schema: 1,
        generatedAt: "2026-12-12T00:00:00Z",
        releases: [
          {
            version: "0.4.1",
            publishedAt: "2026-12-12T00:00:00Z",
            en: {
              headline: "Release 0.4.1",
              highlights: [
                {
                  module: "rooms",
                  title: "Faster Rooms",
                  summary: "Snappier room navigation.",
                },
              ],
              fixes: [],
            },
            zh: {
              headline: "v0.4.1",
              highlights: [
                {
                  module: "rooms",
                  title: "Faster Rooms (zh)",
                  summary: "Snappier room navigation (zh).",
                },
              ],
              fixes: [],
            },
          },
        ],
      },
      replayLatest: true,
    });
    expect(merged.matchedReleaseCount).toBe(1);
    expect(merged.highlights).toHaveLength(1);
  });

  it("formats boundary durations cleanly and keeps LatencyWaterfall finite when a row has NaN", () => {
    expect(formatDurationMs(59_960)).toBe("1m");
    expect(formatDurationMs(119_600)).toBe("2m");

    const { container } = render(
      <LatencyWaterfall
        rows={[
          {
            id: "bad",
            label: "Corrupt",
            offsetMs: Number.NaN,
            durationMs: Number.NaN,
          },
          { id: "ok", label: "Model", offsetMs: 100, durationMs: 400 },
        ]}
      />,
    );
    const bars = container.querySelectorAll("[style*='width']");
    expect(bars.length).toBeGreaterThan(0);
    const okBar = bars[bars.length - 1] as HTMLElement;
    expect(okBar.style.width).not.toBe("0%");
    expect(okBar.style.width).not.toContain("NaN");
  });

  it("maps network activity pending state to its localized label instead of Unknown", () => {
    expect(networkActivityLabel("pending")).toBe(networkMessages.pending);
  });

  it("indexes contacts and clients Wiki collections with people/companies search keywords", () => {
    const places = buildJumpPlaces({
      meetings: [],
      rooms: [],
      tenantId: "tenant-1",
    });
    const contacts = places.find((p) =>
      p.path.endsWith("/library/wiki/contacts"),
    );
    const clients = places.find((p) =>
      p.path.endsWith("/library/wiki/clients"),
    );
    expect(contacts?.keywords).toContain("people");
    expect(clients?.keywords).toContain("companies");
  });

  it("normalizes Go null pending_decisions and recent_events in PrivacyRouterOverview (#1407)", async () => {
    const normalized = normalizePrivacyRouterOverview({
      computer_id: "computer-jenny-mac",
      policy: {
        mode: "standard",
        block_categories: null as unknown as [],
        max_high_risk_before_block: 1,
        local_classifier_enabled: false,
      },
      glossary: null as unknown as [],
      pending_decisions: null as unknown as [],
      recent_events: null as unknown as [],
      pricing_models: null as unknown as [],
    } as unknown as PrivacyRouterOverview);
    expect(normalized.pending_decisions).toEqual([]);
    expect(normalized.recent_events).toEqual([]);
    expect(normalized.glossary).toEqual([]);
    expect(normalized.policy.block_categories).toEqual([]);

    const client = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "computer-jenny-mac",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            computer_id: "computer-jenny-mac",
            policy: { mode: "standard", block_categories: null },
            pending_decisions: null,
            recent_events: null,
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          },
        ),
      tenantId: "ten_1",
    });
    const overview = await client.getOverview();
    expect(overview.pending_decisions).toEqual([]);
    expect(overview.recent_events).toEqual([]);
  });
});
