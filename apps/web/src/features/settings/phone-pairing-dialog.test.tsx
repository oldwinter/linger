// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { PhonePairingDialog } from "./phone-pairing-dialog";
import type { PairedPhone, PhonePairingCode } from "./phone-queries";

function makePairingCode(
  overrides: Partial<PhonePairingCode> = {},
): PhonePairingCode {
  return {
    computer_name: "Studio Mac",
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    host_id: "ab12",
    lan_urls: ["ws://192.168.1.20:7300"],
    pairing_uri: "linger://pair?d=eyJ2IjoxfQ",
    relay_url: "wss://relay.example.test",
    ...overrides,
  };
}

function renderDialog(
  setup: (runtime: ReturnType<typeof createTestTeamHubRuntime>) => void,
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/mobile/relays", () => ({
    enabled: true,
    items: [],
    links_off: false,
  }));
  setup(runtime);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onClose = vi.fn();
  const onPaired = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <PhonePairingDialog
          knownPhoneIds={[]}
          onClose={onClose}
          onPaired={onPaired}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime, onClose, onPaired };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("PhonePairingDialog resilience (#2525)", () => {
  it("renders accessible QR fallback guidance when pairing_uri exceeds QR capacity", async () => {
    const overlongUri = `linger://pair?d=${"A".repeat(4_000)}`;
    renderDialog((runtime) => {
      runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
      runtime.server.on("POST", "/v0/me/phone-pairings", () =>
        makePairingCode({ pairing_uri: overlongUri }),
      );
    });

    const fallback = await screen.findByTestId("pairing-qr-fallback");
    expect(fallback).toBeVisible();
    expect(fallback).toHaveAttribute("role", "status");
    expect(fallback).toHaveTextContent("QR code unavailable");
    expect(fallback).toHaveTextContent("Copy the pairing link below");
    expect(screen.queryByRole("img", { name: "Pairing code" })).toBeNull();
    expect(screen.getByTestId("copy-pairing-uri-button")).toBeVisible();
  });

  it.each(["invalid-date", ""])(
    "treats invalid or missing expires_at (%j) as expired instead of staying active forever",
    async (badExpiresAt) => {
      renderDialog((runtime) => {
        runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
        runtime.server.on("POST", "/v0/me/phone-pairings", () =>
          makePairingCode({ expires_at: badExpiresAt }),
        );
      });

      expect(await screen.findByText("This code has expired.")).toBeVisible();
      expect(screen.getByRole("button", { name: "New code" })).toBeVisible();
      expect(screen.queryByRole("img", { name: "Pairing code" })).toBeNull();
    },
  );

  it("blocks rapid double-click on Approve and concurrent Reject via sync ref lock, and unlocks on error", async () => {
    const pendingPhone: PairedPhone = {
      connected: false,
      confirmation_code: "042137",
      id: "phone-pending-1",
      last_seen_at: "2026-12-26T00:00:00Z",
      name: "Test iPhone",
      paired_at: "2026-12-26T00:00:00Z",
      platform: "ios",
      push_enabled: false,
      status: "pending",
    };

    let resolveApprove: (() => void) | undefined;
    let shouldFail = true;
    const approveHandler = vi.fn(
      () =>
        new Promise<Response | undefined>((resolve) => {
          resolveApprove = () => {
            if (shouldFail) {
              resolve(teamHubErrorResponse(500, "INTERNAL", "Temporary error"));
            } else {
              resolve(undefined);
            }
          };
        }),
    );
    const rejectHandler = vi.fn(() => undefined);

    renderDialog((runtime) => {
      runtime.server.on("GET", "/v0/me/phones", () => ({
        items: [pendingPhone],
      }));
      runtime.server.on("POST", "/v0/me/phone-pairings", () =>
        makePairingCode(),
      );
      runtime.server.on(
        "POST",
        "/v0/me/phones/{phoneId}/approve",
        approveHandler,
      );
      runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", rejectHandler);
    });

    const dialog = await screen.findByRole("dialog", {
      name: "Is this your phone?",
    });
    const approveBtn = within(dialog).getByRole("button", { name: "Approve" });
    const rejectBtn = within(dialog).getByRole("button", {
      name: "Not my phone",
    });

    // Rapid double-click on Approve + immediate click on Reject before first request settles.
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    fireEvent.click(rejectBtn);

    await waitFor(() => expect(approveHandler).toHaveBeenCalledTimes(1));
    expect(rejectHandler).not.toHaveBeenCalled();

    // First attempt fails -> lock must unlock in onSettled so retry works.
    await act(async () => {
      resolveApprove?.();
      await Promise.resolve();
    });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Temporary error",
    );

    // Retry succeeds and sends strictly 1 additional approve request even on double-click.
    shouldFail = false;
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    await waitFor(() => expect(approveHandler).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveApprove?.();
      await Promise.resolve();
    });
  });

  it("blocks rapid double-click on Reject via sync ref lock", async () => {
    const pendingPhone: PairedPhone = {
      connected: false,
      confirmation_code: "998877",
      id: "phone-pending-2",
      last_seen_at: "2026-12-26T00:00:00Z",
      name: "Unknown Phone",
      paired_at: "2026-12-26T00:00:00Z",
      platform: "android",
      push_enabled: false,
      status: "pending",
    };

    let resolveReject: (() => void) | undefined;
    const rejectHandler = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          resolveReject = () => resolve(undefined);
        }),
    );

    renderDialog((runtime) => {
      runtime.server.on("GET", "/v0/me/phones", () => ({
        items: [pendingPhone],
      }));
      runtime.server.on("POST", "/v0/me/phone-pairings", () =>
        makePairingCode(),
      );
      runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", rejectHandler);
    });

    const dialog = await screen.findByRole("dialog", {
      name: "Is this your phone?",
    });
    const rejectBtn = within(dialog).getByRole("button", {
      name: "Not my phone",
    });

    fireEvent.click(rejectBtn);
    fireEvent.click(rejectBtn);

    await waitFor(() => expect(rejectHandler).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveReject?.();
      await Promise.resolve();
    });
  });

  it("handles 200 OK null and malformed { toString: null } fields from POST /v0/me/phone-pairings without crashing (#3688 P1-6)", async () => {
    let calls = 0;
    renderDialog((runtime) => {
      runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
      runtime.server.on("POST", "/v0/me/phone-pairings", () => {
        calls += 1;
        if (calls === 1) return null;
        return {
          computer_name: { toString: null },
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          host_id: "ab12",
          lan_urls: ["ws://192.168.1.20:7300"],
          pairing_uri: "linger://pair?d=eyJ2IjoxfQ",
          relay_url: "wss://relay.example.test",
        };
      });
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(/TypeError|relay_url/i);
    fireEvent.click(screen.getByRole("button", { name: "New code" }));
    expect(await screen.findByTestId("copy-pairing-uri-button")).toBeVisible();
    expect(screen.queryByText(/Pairs with/i)).toBeNull();
    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("omits dangling 'Pairs with' text when computer_name is malformed or blank and renders it when valid (#3688 P1-6)", async () => {
    renderDialog((runtime) => {
      runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
      runtime.server.on("POST", "/v0/me/phone-pairings", () =>
        makePairingCode({
          computer_name: { toString: null } as unknown as string,
        }),
      );
    });

    expect(await screen.findByTestId("copy-pairing-uri-button")).toBeVisible();
    expect(screen.queryByText(/Pairs with/i)).toBeNull();

    cleanup();

    renderDialog((runtime) => {
      runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
      runtime.server.on("POST", "/v0/me/phone-pairings", () =>
        makePairingCode({ computer_name: "   " }),
      );
    });

    expect(await screen.findByTestId("copy-pairing-uri-button")).toBeVisible();
    expect(screen.queryByText(/Pairs with/i)).toBeNull();

    cleanup();

    renderDialog((runtime) => {
      runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
      runtime.server.on("POST", "/v0/me/phone-pairings", () =>
        makePairingCode({ computer_name: "Studio Mac" }),
      );
    });

    expect(await screen.findByText("Pairs with Studio Mac")).toBeVisible();
  });
});
