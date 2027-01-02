import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { TelegramChannelCard } from "./providers/telegram-channel-card";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderCard(
  api: Record<string, ReturnType<typeof vi.fn>>,
  binding?: Record<string, unknown>,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = {
    client: { api },
  } as unknown as TeamHubRuntime;
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TelegramChannelCard
            available
            binding={binding as never}
            defaultOpen
            loading={false}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("TokenPairingChannelCard synchronous in-flight mutation locks", () => {
  it("sends strictly one Test connection request with the valid token on rapid same-tick double-click and unlocks after settlement", async () => {
    const first = deferred<{ data: Record<string, unknown> }>();
    const second = deferred<{ data: Record<string, unknown> }>();
    const api = {
      POST: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise),
      PUT: vi.fn(),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    renderCard(api);

    const tokenInput = screen.getByLabelText("Bot Token");
    fireEvent.change(tokenInput, {
      target: { value: "123456:SYNTHETIC-TOKEN-PLACEHOLDER" },
    });

    const testButton = screen.getByRole("button", { name: "Test connection" });
    // Same-tick double-click before React commits disabled/isPending state.
    act(() => {
      testButton.click();
      testButton.click();
    });
    await flushMicrotasks();

    expect(api.POST).toHaveBeenCalledTimes(1);
    expect(api.POST).toHaveBeenCalledWith("/v0/channels/{provider}/test", {
      params: { path: { provider: "telegram" } },
      body: {
        credentials: { bot_token: "123456:SYNTHETIC-TOKEN-PLACEHOLDER" },
      },
    });

    first.resolve({
      data: {
        ok: true,
        bot_id: "123456",
        bot_username: "my_lingerx_bot",
        display_label: "My LingerX Bot",
      },
    });
    expect(
      await screen.findByText("Verified bot @my_lingerx_bot"),
    ).toBeVisible();

    // After settlement, a subsequent click succeeds with the valid token.
    fireEvent.click(testButton);
    await flushMicrotasks();
    expect(api.POST).toHaveBeenCalledTimes(2);
    expect(api.POST).toHaveBeenLastCalledWith("/v0/channels/{provider}/test", {
      params: { path: { provider: "telegram" } },
      body: {
        credentials: { bot_token: "123456:SYNTHETIC-TOKEN-PLACEHOLDER" },
      },
    });
    second.resolve({
      data: {
        ok: true,
        bot_id: "123456",
        bot_username: "my_lingerx_bot",
        display_label: "My LingerX Bot",
      },
    });
    await waitFor(() => expect(testButton).toBeEnabled());
  });

  it("sends strictly one Save request with the valid token on rapid double-submit and prevents concurrent Test + Save races", async () => {
    const testDeferred = deferred<{ data: Record<string, unknown> }>();
    const saveFirst = deferred<{ data: Record<string, unknown> }>();
    const saveSecond = deferred<{ data: Record<string, unknown> }>();
    const api = {
      POST: vi.fn().mockReturnValueOnce(testDeferred.promise),
      PUT: vi
        .fn()
        .mockReturnValueOnce(saveFirst.promise)
        .mockReturnValueOnce(saveSecond.promise),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    renderCard(api);

    const tokenInput = screen.getByLabelText("Bot Token");
    fireEvent.change(tokenInput, {
      target: { value: "123456:SYNTHETIC-TOKEN-PLACEHOLDER" },
    });

    const testButton = screen.getByRole("button", { name: "Test connection" });
    const form = screen.getByTestId("telegram-token-form");

    // Same-tick Test click followed immediately by form submit must not race pendingTokenRef.
    act(() => {
      testButton.click();
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flushMicrotasks();

    expect(api.POST).toHaveBeenCalledTimes(1);
    expect(api.PUT).not.toHaveBeenCalled();

    testDeferred.resolve({
      data: {
        ok: true,
        bot_id: "123456",
        bot_username: "my_lingerx_bot",
        display_label: "My LingerX Bot",
      },
    });
    await waitFor(() => expect(testButton).toBeEnabled());

    // Rapid same-tick double-submit on Save must send strictly one PUT with the token.
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await flushMicrotasks();

    expect(api.PUT).toHaveBeenCalledTimes(1);
    expect(api.PUT).toHaveBeenCalledWith("/v0/channels/{provider}/config", {
      params: { path: { provider: "telegram" } },
      body: {
        credentials: { bot_token: "123456:SYNTHETIC-TOKEN-PLACEHOLDER" },
      },
    });

    // Reject first save -> lock must release so retry works.
    saveFirst.reject(new Error("transient failure"));
    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());

    fireEvent.submit(form);
    await flushMicrotasks();
    expect(api.PUT).toHaveBeenCalledTimes(2);
    expect(api.PUT).toHaveBeenLastCalledWith("/v0/channels/{provider}/config", {
      params: { path: { provider: "telegram" } },
      body: {
        credentials: { bot_token: "123456:SYNTHETIC-TOKEN-PLACEHOLDER" },
      },
    });

    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    saveSecond.resolve({
      data: {
        binding: {
          id: "imc_tg_1",
          provider: "telegram",
          enabled: true,
          bot_username: "my_lingerx_bot",
          pairing_active: true,
          pairing_expires_at: expiresAt,
          runtime_status: "connected",
        },
        pairing_code: "ABC123",
        pairing_expires_at: expiresAt,
      },
    });
    await waitFor(() => expect(tokenInput).toHaveValue(""));

    // Verify configureMutation.reset() in onSuccess did not leak configureInFlightRef.
    const postSaveTest = deferred<{ data: Record<string, unknown> }>();
    api.POST.mockReturnValueOnce(postSaveTest.promise);
    fireEvent.change(tokenInput, {
      target: { value: "987654:FOLLOWUP-TOKEN" },
    });
    fireEvent.click(testButton);
    await flushMicrotasks();
    expect(api.POST).toHaveBeenCalledTimes(2);
    expect(api.POST).toHaveBeenLastCalledWith("/v0/channels/{provider}/test", {
      params: { path: { provider: "telegram" } },
      body: { credentials: { bot_token: "987654:FOLLOWUP-TOKEN" } },
    });
    postSaveTest.resolve({
      data: {
        ok: true,
        bot_id: "987654",
        bot_username: "my_lingerx_bot",
        display_label: "My LingerX Bot",
      },
    });
    await waitFor(() => expect(testButton).toBeEnabled());
  });

  it("deduplicates rapid same-tick double-clicks on Generate new code and Re-pair", async () => {
    const first = deferred<{ data: Record<string, unknown> }>();
    const second = deferred<{ data: Record<string, unknown> }>();
    const third = deferred<{ data: Record<string, unknown> }>();
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const api = {
      POST: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockReturnValueOnce(third.promise),
      PUT: vi.fn(),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    const view = renderCard(api, {
      id: "imc_tg_unpaired",
      provider: "telegram",
      enabled: true,
      bot_username: "my_lingerx_bot",
      pairing_active: true,
      pairing_expires_at: expiresAt,
      runtime_status: "connected",
    });

    const refreshButton = screen.getByRole("button", {
      name: "Generate new code",
    });
    act(() => {
      refreshButton.click();
      refreshButton.click();
    });
    await flushMicrotasks();

    expect(api.POST).toHaveBeenCalledTimes(1);
    expect(api.POST).toHaveBeenCalledWith(
      "/v0/channels/{provider}/pairing-code",
      {
        params: { path: { provider: "telegram" } },
      },
    );

    first.resolve({
      data: {
        binding: {
          id: "imc_tg_unpaired",
          provider: "telegram",
          enabled: true,
          bot_username: "my_lingerx_bot",
          pairing_active: true,
          pairing_expires_at: expiresAt,
          runtime_status: "connected",
        },
        pairing_code: "XYZ789",
        pairing_expires_at: expiresAt,
      },
    });
    expect(
      await screen.findByTestId("telegram-pairing-code"),
    ).toHaveTextContent("XYZ 789");

    // Lock released after settlement -> second click works.
    fireEvent.click(refreshButton);
    await flushMicrotasks();
    expect(api.POST).toHaveBeenCalledTimes(2);
    second.resolve({
      data: {
        binding: {
          id: "imc_tg_unpaired",
          provider: "telegram",
          enabled: true,
          bot_username: "my_lingerx_bot",
          pairing_active: true,
          pairing_expires_at: expiresAt,
          runtime_status: "connected",
        },
        pairing_code: "LMN456",
        pairing_expires_at: expiresAt,
      },
    });
    expect(
      await screen.findByTestId("telegram-pairing-code"),
    ).toHaveTextContent("LMN 456");

    view.unmount();

    // Paired binding: rapid same-tick double-click on Re-pair sends strictly one request.
    renderCard(api, {
      id: "imc_tg_paired",
      provider: "telegram",
      enabled: true,
      bot_username: "my_lingerx_bot",
      remote_user_id: "777001",
      runtime_status: "connected",
    });
    const repairButton = screen.getByRole("button", { name: "Re-pair" });
    act(() => {
      repairButton.click();
      repairButton.click();
    });
    await flushMicrotasks();

    expect(api.POST).toHaveBeenCalledTimes(3);
    third.resolve({
      data: {
        binding: {
          id: "imc_tg_paired",
          provider: "telegram",
          enabled: true,
          bot_username: "my_lingerx_bot",
          pairing_active: true,
          pairing_expires_at: expiresAt,
          runtime_status: "connected",
        },
        pairing_code: "RST123",
        pairing_expires_at: expiresAt,
      },
    });
    await waitFor(() => expect(repairButton).toBeEnabled());
  });

  it("deduplicates rapid same-tick double-toggles on the channel switch", async () => {
    const first = deferred<{ data: Record<string, unknown> }>();
    const second = deferred<{ data: Record<string, unknown> }>();
    const binding = {
      id: "imc_tg_paired",
      provider: "telegram",
      enabled: true,
      bot_username: "my_lingerx_bot",
      remote_user_id: "777001",
      runtime_status: "connected",
    };
    const api = {
      POST: vi.fn(),
      PUT: vi.fn(),
      PATCH: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise),
      DELETE: vi.fn(),
    };

    renderCard(api, binding);

    const toggle = screen.getByRole("switch", { name: "Use Telegram" });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await flushMicrotasks();

    expect(api.PATCH).toHaveBeenCalledTimes(1);
    expect(api.PATCH).toHaveBeenCalledWith("/v0/channels/{provider}", {
      params: { path: { provider: "telegram" } },
      body: { enabled: false },
    });

    first.resolve({ data: { ...binding, enabled: false } });
    await waitFor(() => expect(toggle).toBeEnabled());

    // After settlement, toggling again works.
    fireEvent.click(toggle);
    await flushMicrotasks();
    expect(api.PATCH).toHaveBeenCalledTimes(2);
    second.resolve({ data: { ...binding, enabled: false } });
    await waitFor(() => expect(toggle).toBeEnabled());
  });

  it("handles null pairing_code on save and refresh without crashing formatCodeDisplay", async () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const binding = {
      id: "imc_tg_null_code",
      provider: "telegram",
      enabled: true,
      bot_username: "my_lingerx_bot",
      pairing_active: false,
      pairing_expires_at: expiresAt,
      runtime_status: "connected",
    };
    const api = {
      POST: vi.fn(async () => ({
        data: {
          binding,
          pairing_code: null,
          pairing_expires_at: expiresAt,
        },
      })),
      PUT: vi.fn(async () => ({
        data: {
          binding,
          pairing_code: null,
          pairing_expires_at: expiresAt,
        },
      })),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    const view = renderCard(api);
    fireEvent.change(screen.getByLabelText("Bot Token"), {
      target: { value: "123456:SYNTHETIC-TOKEN-PLACEHOLDER" },
    });
    fireEvent.submit(screen.getByTestId("telegram-token-form"));
    await waitFor(() => expect(api.PUT).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("telegram-pairing-code")).toBeNull();
    view.unmount();

    renderCard(api, binding);
    fireEvent.click(screen.getByRole("button", { name: "Generate new code" }));
    await waitFor(() => expect(api.POST).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("telegram-pairing-code")).toBeNull();
    expect(
      screen.getByText(
        "No active pairing code. Generate a new code to pair your Telegram account.",
      ),
    ).toBeVisible();
  });

  it("rejects empty or null /test and /config responses while preserving entered token and surfacing an error alert", async () => {
    for (const malformedBody of [null, {}]) {
      const api = {
        POST: vi.fn(async () => ({ data: malformedBody })),
        PUT: vi.fn(async () => ({ data: malformedBody })),
        PATCH: vi.fn(),
        DELETE: vi.fn(),
      };

      const view = renderCard(api);
      const tokenInput = screen.getByLabelText("Bot Token");
      fireEvent.change(tokenInput, {
        target: { value: "123456:PRESERVE-ME-TOKEN" },
      });

      fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(tokenInput).toHaveValue("123456:PRESERVE-ME-TOKEN");

      fireEvent.submit(screen.getByTestId("telegram-token-form"));
      await waitFor(() => expect(api.PUT).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(tokenInput).toHaveValue("123456:PRESERVE-ME-TOKEN");
      expect(screen.getByTestId("telegram-token-form")).toBeVisible();
      view.unmount();
    }
  });

  it("preserves displayed active pairing code and edit-token form when /pairing-code or /config returns empty or null", async () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const binding = {
      id: "imc_tg_preserve",
      provider: "telegram",
      enabled: true,
      bot_username: "my_lingerx_bot",
      pairing_active: true,
      pairing_expires_at: expiresAt,
      runtime_status: "connected",
    };
    const api = {
      POST: vi
        .fn()
        .mockResolvedValueOnce({
          data: {
            binding,
            pairing_code: "ABC123",
            pairing_expires_at: expiresAt,
          },
        })
        .mockResolvedValueOnce({ data: {} })
        .mockResolvedValueOnce({ data: null }),
      PUT: vi.fn(async () => ({ data: {} })),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    renderCard(api, binding);
    const refreshButton = screen.getByRole("button", {
      name: "Generate new code",
    });

    fireEvent.click(refreshButton);
    expect(
      await screen.findByTestId("telegram-pairing-code"),
    ).toHaveTextContent("ABC 123");

    // Empty {} response must NOT erase ABC 123 and must show an error alert.
    fireEvent.click(refreshButton);
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByTestId("telegram-pairing-code")).toHaveTextContent(
      "ABC 123",
    );

    // Null response must also preserve ABC 123 and show an error alert.
    fireEvent.click(refreshButton);
    await waitFor(() => expect(api.POST).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByTestId("telegram-pairing-code")).toHaveTextContent(
      "ABC 123",
    );

    // Updating token with empty {} response must keep edit form open and preserve entered token.
    fireEvent.click(screen.getByRole("button", { name: "Change token" }));
    const editInput = screen.getByLabelText("Bot Token");
    fireEvent.change(editInput, { target: { value: "999999:NEW-TOKEN" } });
    fireEvent.submit(screen.getByTestId("telegram-token-form"));
    await waitFor(() => expect(api.PUT).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByTestId("telegram-token-form")).toBeVisible();
    expect(editInput).toHaveValue("999999:NEW-TOKEN");
  });

  it("rejects half-malformed /config responses missing binding.id on an unconfigured card without clearing the form", async () => {
    for (const halfMalformed of [
      { pairing_code: "ABC123" },
      { binding: {}, pairing_code: "ABC123" },
      { binding: { id: "   " }, pairing_code: "ABC123" },
    ]) {
      const api = {
        POST: vi.fn(),
        PUT: vi.fn(async () => ({ data: halfMalformed })),
        PATCH: vi.fn(),
        DELETE: vi.fn(),
      };

      const view = renderCard(api);
      const tokenInput = screen.getByLabelText("Bot Token");
      fireEvent.change(tokenInput, {
        target: { value: "123456:KEEP-TOKEN-ON-MISSING-BINDING" },
      });
      fireEvent.submit(screen.getByTestId("telegram-token-form"));
      await waitFor(() => expect(api.PUT).toHaveBeenCalledTimes(1));
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(tokenInput).toHaveValue("123456:KEEP-TOKEN-ON-MISSING-BINDING");
      expect(screen.getByTestId("telegram-token-form")).toBeVisible();
      expect(screen.queryByTestId("telegram-pairing-code")).toBeNull();
      view.unmount();
    }
  });

  it("keeps card expanded, preserves displayed pairing code, and shows an alert when PATCH returns empty, null, or malformed binding", async () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const binding = {
      id: "imc_tg_patch_guard",
      provider: "telegram",
      enabled: true,
      bot_username: "my_lingerx_bot",
      pairing_active: true,
      pairing_expires_at: expiresAt,
      runtime_status: "connected",
    };

    for (const malformedPatch of [
      {},
      null,
      { id: "imc_tg_patch_guard", provider: "telegram" },
    ]) {
      const api = {
        POST: vi.fn(async () => ({
          data: {
            binding,
            pairing_code: "XYZ789",
            pairing_expires_at: expiresAt,
          },
        })),
        PUT: vi.fn(),
        PATCH: vi
          .fn()
          .mockResolvedValueOnce({ data: malformedPatch })
          .mockResolvedValueOnce({ data: { ...binding, enabled: false } }),
        DELETE: vi.fn(),
      };

      const view = renderCard(api, binding);
      fireEvent.click(
        screen.getByRole("button", { name: "Generate new code" }),
      );
      expect(
        await screen.findByTestId("telegram-pairing-code"),
      ).toHaveTextContent("XYZ 789");

      const toggle = screen.getByRole("switch", { name: "Use Telegram" });
      fireEvent.click(toggle);

      expect(await screen.findByRole("alert")).toBeVisible();
      expect(screen.getByTestId("telegram-pairing-code")).toHaveTextContent(
        "XYZ 789",
      );
      expect(screen.getByTestId("telegram-pairing-panel")).toBeVisible();

      // A subsequent valid PATCH collapses the card and clears the active code.
      fireEvent.click(toggle);
      await waitFor(() => expect(api.PATCH).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(screen.queryByTestId("telegram-pairing-code")).toBeNull(),
      );
      view.unmount();
    }
  });

  it("rejects 200 OK PATCH responses with mismatched provider or enabled state while keeping card expanded and pairing code intact", async () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const binding = {
      id: "imc_tg_patch_mismatch",
      provider: "telegram",
      enabled: true,
      bot_username: "my_lingerx_bot",
      pairing_active: true,
      pairing_expires_at: expiresAt,
      runtime_status: "connected",
    };

    for (const mismatchedPatch of [
      { ...binding, provider: "slack", enabled: false },
      { ...binding, provider: "telegram", enabled: true },
    ]) {
      const api = {
        POST: vi.fn(async () => ({
          data: {
            binding,
            pairing_code: "MISM99",
            pairing_expires_at: expiresAt,
          },
        })),
        PUT: vi.fn(),
        PATCH: vi.fn().mockResolvedValueOnce({ data: mismatchedPatch }),
        DELETE: vi.fn(),
      };

      const view = renderCard(api, binding);
      fireEvent.click(
        screen.getByRole("button", { name: "Generate new code" }),
      );
      expect(
        await screen.findByTestId("telegram-pairing-code"),
      ).toHaveTextContent("MIS M99");

      fireEvent.click(screen.getByRole("switch", { name: "Use Telegram" }));

      expect(await screen.findByRole("alert")).toBeVisible();
      expect(screen.getByTestId("telegram-pairing-code")).toHaveTextContent(
        "MIS M99",
      );
      expect(screen.getByTestId("telegram-pairing-panel")).toBeVisible();
      view.unmount();
    }
  });
});
