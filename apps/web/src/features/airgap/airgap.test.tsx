import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { AirgapCapsule } from "./airgap-capsule";
import {
  AIRGAP_CLOUD_MODEL_BLOCKED_CODE,
  AirgapCloudBlockedCard,
  isAirgapCloudModelBlockedFailure,
} from "./airgap-cloud-blocked-card";
import { AirgapProvider, type AirgapRuntimeState } from "./airgap-context";

function renderWithAirgap(
  ui: React.ReactElement,
  initialState: Partial<AirgapRuntimeState>,
) {
  return render(
    <MemoryRouter>
      <AirgapProvider initialState={initialState}>{ui}</AirgapProvider>
    </MemoryRouter>,
  );
}

describe("Air-Gapped Mode Web UI", () => {
  it("renders capsule, blocked count, honest boundary, unreachable warning, and toggles cleanly", async () => {
    const setEnabled = vi.fn(async () => {});
    renderWithAirgap(<AirgapCapsule tenantId="tenant_1" />, {
      available: true,
      enabled: true,
      blockedCount: 4,
      enforcement: {
        desktop: "active",
        daemon: "unreachable",
        teamhub: "active",
        nodeServices: "active",
      },
      setEnabled,
    });

    const trigger = screen.getByTestId("airgap-capsule-trigger");
    expect(trigger).toHaveAttribute("data-airgap-active", "true");
    expect(trigger.textContent).toContain("4 blocked");

    fireEvent.click(trigger);

    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();
    expect(
      screen.getByTestId("airgap-unreachable-warning"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("airgap-honest-boundary")).toBeInTheDocument();
    expect(screen.getByText(/Not an OS kernel firewall/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("airgap-popover-toggle"));
    expect(setEnabled).toHaveBeenCalledWith(false, "topbar");
  });

  it("matches only structured AIRGAP_CLOUD_MODEL_BLOCKED failure markers and renders recovery card", () => {
    expect(
      isAirgapCloudModelBlockedFailure({
        code: AIRGAP_CLOUD_MODEL_BLOCKED_CODE,
      }),
    ).toBe(true);
    expect(
      isAirgapCloudModelBlockedFailure({
        providerCode: "airgap_cloud_model_blocked",
      }),
    ).toBe(true);
    expect(
      isAirgapCloudModelBlockedFailure({
        code: "network_error",
        detail: "normal network timeout",
      }),
    ).toBe(false);

    const onSwitchLocalModel = vi.fn();
    renderWithAirgap(
      <AirgapCloudBlockedCard
        onSwitchLocalModel={onSwitchLocalModel}
        tenantId="tenant_1"
      />,
      { available: true, enabled: true },
    );

    expect(screen.getByTestId("airgap-cloud-blocked-card")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("airgap-switch-local-model"));
    expect(onSwitchLocalModel).toHaveBeenCalledTimes(1);
  });
});
