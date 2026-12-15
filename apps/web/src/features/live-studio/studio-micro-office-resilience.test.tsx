// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { StudioMicroOffice } from "./studio-micro-office";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("StudioMicroOffice chaos resilience (#593 / #1402)", () => {
  it("falls back cleanly with localized label on unknown state enum and filters null agents/edges (#1402)", async () => {
    render(
      <MemoryRouter>
        <StudioMicroOffice
          agents={[
            null as never,
            {
              actor_id: "actor-unknown-state",
              avatar_key: "figure:fox:356B70",
              compacting: false,
              display_name: "Fox Agent",
              error_streak: 0,
              state: "rehydrating" as never,
            },
          ]}
          handoffEdges={[null as never]}
          lighting="day"
          onSelectAgent={vi.fn()}
          reducedMotion={true}
          tenantId="tenant-northstar"
          visible={true}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Fox Agent")).toBeVisible();
    expect(screen.getByText("Unknown status")).toBeVisible();
    expect(screen.queryByText("rehydrating")).toBeNull();

    cleanup();
    await setLanguage("zh-CN");
    render(
      <MemoryRouter>
        <StudioMicroOffice
          agents={[
            {
              actor_id: "actor-unknown-zh",
              avatar_key: "figure:fox:356B70",
              compacting: false,
              display_name: "Fox Agent",
              error_streak: 0,
              state: "migrating_cluster" as never,
            },
          ]}
          handoffEdges={[]}
          lighting="day"
          onSelectAgent={vi.fn()}
          reducedMotion={true}
          tenantId="tenant-northstar"
          visible={true}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(zhCN.liveStudio.stateUnknown)).toBeVisible();
    expect(screen.queryByText("migrating_cluster")).toBeNull();
  });
});
