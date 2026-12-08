import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { OAuthCompletePage } from "./oauth-complete-page";

describe("OAuth completion page", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  function renderPage(
    implementation: () => Promise<void> = () => Promise.resolve(),
  ) {
    const runtime = createTestTeamHubRuntime();
    const complete = vi
      .spyOn(runtime.client, "completeExternalConnectionAuthorization")
      .mockImplementation(implementation);
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <OAuthCompletePage />
      </TeamHubRuntimeProvider>,
    );
    return complete;
  }

  it("shows Finishing authorization while pending, then Authorization complete and closes after a brief beat on success", async () => {
    window.history.replaceState(
      null,
      "",
      "/oauth/composio-complete?status=success&connected_account_id=ca_returned",
    );
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    let resolveComplete!: () => void;
    const outcome = new Promise<void>((resolve) => {
      resolveComplete = resolve;
    });

    const complete = renderPage(() => outcome);

    expect(complete).toHaveBeenCalledWith("ca_returned");
    expect(
      screen.getByRole("heading", { name: "Finishing authorization…" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Authorization complete" }),
    ).toBeNull();
    expect(close).not.toHaveBeenCalled();

    resolveComplete();

    expect(
      await screen.findByRole("heading", { name: "Authorization complete" }),
    ).toBeVisible();
    expect(screen.getByText("You can close this window.")).toBeVisible();
    expect(close).not.toHaveBeenCalled();

    await waitFor(() => expect(close).toHaveBeenCalledOnce(), {
      timeout: 2000,
    });
  });

  it("never auto-closes on failure and offers explicit Retry and Close window buttons", async () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/oauth/composio-complete");
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);

    const complete = renderPage(() => Promise.reject(new Error("offline")));

    expect(complete).toHaveBeenCalledWith(undefined);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Authorization could not be confirmed",
    );
    expect(
      screen.queryByRole("heading", { name: "Authorization complete" }),
    ).toBeNull();

    // Advancing past any close delay must never auto-close a failed callback window.
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(close).not.toHaveBeenCalled();

    // Clicking Close window closes explicitly.
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(close).toHaveBeenCalledOnce();
    close.mockClear();

    // Clicking Retry re-attempts verification.
    complete.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(complete).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      screen.getByRole("heading", { name: "Authorization complete" }),
    ).toBeVisible();
  });

  it("never auto-closes on timeout and keeps Retry and Close window actions visible", async () => {
    vi.useFakeTimers();
    window.history.replaceState(
      null,
      "",
      "/oauth/composio-complete?connected_account_id=ca_slow",
    );
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);

    const complete = renderPage(() => new Promise<void>(() => {}));
    expect(complete).toHaveBeenCalledWith("ca_slow");

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });

    expect(
      screen.getByRole("heading", { name: "Still verifying authorization" }),
    ).toBeVisible();

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(close).not.toHaveBeenCalled();

    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(close).toHaveBeenCalledOnce();
  });
});
