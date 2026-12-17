// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

  it("ignores global Escape during IME composition before closing the Living Flight Pill (#1768)", () => {
    const { container } = render(
      <MemoryRouter>
        <StudioMicroOffice
          agents={[
            {
              actor_id: "actor-a",
              avatar_key: "figure:fox:356B70",
              compacting: false,
              display_name: "Alpha Agent",
              error_streak: 0,
              state: "working",
            },
            {
              actor_id: "actor-b",
              avatar_key: "figure:owl:356B70",
              compacting: false,
              display_name: "Beta Agent",
              error_streak: 0,
              state: "working",
            },
          ]}
          handoffEdges={[
            {
              active: true,
              age_seconds: 5,
              count: 1,
              from_actor_id: "actor-a",
              from_name: "Alpha Agent",
              last_room_id: "room-1",
              last_summary: "Handing off build report",
              to_actor_id: "actor-b",
              to_name: "Beta Agent",
            },
          ]}
          lighting="day"
          onSelectAgent={vi.fn()}
          reducedMotion={true}
          tenantId="tenant-northstar"
          visible={true}
        />
      </MemoryRouter>,
    );

    const midpointBtn = container.querySelector<HTMLButtonElement>(
      ".live-studio-lane-midpoint-btn",
    );
    expect(midpointBtn).not.toBeNull();
    fireEvent.click(midpointBtn!);
    expect(container.querySelector(".live-studio-flight-pill")).not.toBeNull();

    // IME Escape (isComposing or keyCode 229) must keep the Living Flight Pill open.
    const composingEsc = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    Object.defineProperty(composingEsc, "isComposing", { value: true });
    window.dispatchEvent(composingEsc);
    expect(container.querySelector(".live-studio-flight-pill")).not.toBeNull();

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Escape",
        keyCode: 229,
      }),
    );
    expect(container.querySelector(".live-studio-flight-pill")).not.toBeNull();

    // Non-composing Escape closes the Living Flight Pill.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".live-studio-flight-pill")).toBeNull();
  });
});
