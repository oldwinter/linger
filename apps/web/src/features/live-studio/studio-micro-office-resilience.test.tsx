// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StudioMicroOffice } from "./studio-micro-office";

afterEach(() => {
  cleanup();
});

describe("StudioMicroOffice chaos resilience (#593)", () => {
  it("falls back cleanly when an agent reports an unknown state enum", () => {
    render(
      <MemoryRouter>
        <StudioMicroOffice
          agents={[
            {
              actor_id: "actor-unknown-state",
              avatar_key: "figure:fox:356B70",
              compacting: false,
              display_name: "Fox Agent",
              error_streak: 0,
              state: "rehydrating" as never,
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

    expect(screen.getByText("Fox Agent")).toBeVisible();
    expect(screen.getByText("rehydrating")).toBeVisible();
  });
});
