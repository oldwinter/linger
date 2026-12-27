import { StrictMode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { AirgapCapsule } from "./airgap-capsule";
import { AirgapProvider, type AirgapRuntimeState } from "./airgap-context";

function renderCapsuleInStrictMode(initialState: Partial<AirgapRuntimeState>) {
  return render(
    <StrictMode>
      <MemoryRouter>
        <AirgapProvider initialState={initialState}>
          <AirgapCapsule tenantId="tenant_1" />
        </AirgapProvider>
      </MemoryRouter>
    </StrictMode>,
  );
}

describe("AirgapCapsule visibility guardrails (StrictMode)", () => {
  it("renders zero DOM footprint when Air-Gapped Mode is off and idle", () => {
    const { container } = renderCapsuleInStrictMode({
      available: true,
      enabled: false,
      busy: false,
      error: null,
      orgPolicyLocked: false,
      blockedCount: 0,
      enforcement: {
        desktop: "inactive",
        daemon: "inactive",
        teamhub: "inactive",
        nodeServices: "inactive",
      },
    });

    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("airgap-capsule-trigger")).toBeNull();
  });

  it("keeps rendering the capsule trigger when enabled is false but a process is unreachable", async () => {
    renderCapsuleInStrictMode({
      available: true,
      enabled: false,
      busy: false,
      error: null,
      orgPolicyLocked: false,
      blockedCount: 0,
      enforcement: {
        desktop: "inactive",
        daemon: "unreachable",
        teamhub: "inactive",
        nodeServices: "inactive",
      },
    });

    const trigger = screen.getByTestId("airgap-capsule-trigger");
    expect(trigger).toBeVisible();
    expect(trigger).toHaveAttribute("data-airgap-active", "false");

    fireEvent.click(trigger);
    expect(
      await screen.findByTestId("airgap-unreachable-warning"),
    ).toBeVisible();
  });

  it("keeps rendering the capsule trigger when enabled is false but orgPolicyLocked is true", () => {
    renderCapsuleInStrictMode({
      available: true,
      enabled: false,
      busy: false,
      error: null,
      orgPolicyLocked: true,
      blockedCount: 0,
      enforcement: {
        desktop: "inactive",
        daemon: "inactive",
        teamhub: "inactive",
        nodeServices: "inactive",
      },
    });

    const trigger = screen.getByTestId("airgap-capsule-trigger");
    expect(trigger).toBeVisible();
    expect(trigger).toHaveAttribute("data-airgap-active", "false");
    expect(trigger).toHaveAttribute("data-airgap-org-locked", "true");
  });
});
