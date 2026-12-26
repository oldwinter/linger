import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComponentProps } from "react";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";

import {
  OnboardingLxProvider,
  setQuickPhonePairingModalLoaderForTest,
} from "./context";
import { useOnboardingLx } from "./bridge";

function renderProvider() {
  const interfaceValue = {
    simple: true,
    preview: false,
    inChat: true,
    direct: true,
    busy: false,
    showExplore: false,
    reason: null,
    invitation: null,
    rooms: [],
    choose: vi.fn(),
    explore: vi.fn(),
    returnToChat: vi.fn(),
    markExplored: vi.fn(),
    invite: vi.fn(),
    openActions: vi.fn(),
    openSettings: vi.fn(),
    createRoom: vi.fn(),
    setRequest: vi.fn(),
    track: vi.fn(),
  } as unknown as ComponentProps<typeof InterfaceContext>["value"];

  return render(
    <MemoryRouter>
      <InterfaceContext value={interfaceValue}>
        <OnboardingLxProvider
          accountId="acct_1"
          activeRoomId="room_1"
          anotherMeRoomId="room_1"
          hasChatHistory
          inChat
          inert={false}
          roomCount={1}
          tenantId="tenant_1"
        >
          <PairingTrigger />
        </OnboardingLxProvider>
      </InterfaceContext>
    </MemoryRouter>,
  );
}

function PairingTrigger() {
  const onboarding = useOnboardingLx();
  return (
    <button onClick={onboarding.openPhonePairing} type="button">
      Open phone pairing
    </button>
  );
}

afterEach(() => {
  setQuickPhonePairingModalLoaderForTest(null);
  cleanup();
  if (typeof localStorage !== "undefined") localStorage.clear();
  vi.restoreAllMocks();
});

describe("OnboardingLxProvider phone pairing lifecycle", () => {
  it("cancels pairing with Escape before the lazy modal commits", async () => {
    let resolveLazyModal!: () => void;
    const lazyModalReady = new Promise<void>((next) => {
      resolveLazyModal = next;
    });
    setQuickPhonePairingModalLoaderForTest(async () => {
      await lazyModalReady;
      return {
        OnboardingLxQuickPhonePairingModal: () => (
          <div data-testid="lazy-phone-pairing-modal" />
        ),
      };
    });
    renderProvider();

    fireEvent.click(screen.getByRole("button", { name: "Open phone pairing" }));
    expect(screen.queryByTestId("lazy-phone-pairing-modal")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    resolveLazyModal();
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByTestId("lazy-phone-pairing-modal")).toBeNull();
  });
});
