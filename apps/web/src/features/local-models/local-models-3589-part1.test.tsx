import { QueryClient } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type {
  DesktopLocalGatewayApi,
  DesktopLocalGatewayInstallRequest,
  DesktopLocalGatewayInstallResult,
} from "./desktop-local-gateway";
import { MAGPIE_RELEASES_URL } from "./desktop-local-gateway";
import { MagpieInstallDialog } from "./magpie-install-dialog";

const TENANT_A = "tenant-qa";
const TENANT_B = "tenant-qa-b";
const COMP_A = "comp-mac-qa";
const COMP_B = "comp-mac-qa-2";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function clearDesktopMock() {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
}

afterEach(() => {
  cleanup();
  clearDesktopMock();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Chaos QA #3589 Part 1 (P1-2 & P1-3): local-computers runtime.models normalization and MagpieInstallDialog locks", () => {
  describe("P1-2: local-computers malformed runtime.models crash guard", () => {
    it("normalizes null, non-object, and malformed runtime.models entries at the local-computers query boundary", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              active_operations: 0,
              computer_id: COMP_A,
              display_name: "Mac mini QA",
              runtimes: [
                null,
                "invalid-runtime",
                { models: [], status: "ready", type: "unknown_runtime" },
                {
                  models: "not-an-array",
                  status: "ready",
                  type: "codex",
                },
                {
                  models: [
                    null,
                    "bad-model",
                    { id: { bad: 1 }, is_default: true },
                    { id: "   ", label: "Blank ID" },
                    {
                      allowed_reasoning_effort: ["low", null, 42, "  ", "high"],
                      context_window: Number.NaN,
                      default_reasoning_effort: { bad: 1 },
                      id: "localmodels-lib-qwen3-4b/Qwen3-4B",
                      is_default: "yes",
                      label: { bad: 1 },
                      link: { bad: 1 },
                    },
                    {
                      allowed_reasoning_effort: "not-an-array",
                      context_window: 32768,
                      default_reasoning_effort: "medium",
                      id: "localmodels-lib-gemma/Gemma",
                      is_default: true,
                      label: "  Gemma Local  ",
                      link: "local",
                    },
                  ],
                  message: { bad: 1 },
                  status: "ready",
                  type: "pi",
                  version: { bad: 1 },
                },
              ],
              status: "online",
              upgrade_required: false,
              workspace_grants: [],
            },
          ],
        }),
      );

      const queryClient = createQueryClient();
      const page = await queryClient.fetchQuery(
        localComputersQueryOptions(runtime.client, TENANT_A),
      );
      expect(page.items).toHaveLength(1);
      const runtimes = page.items[0]?.runtimes ?? [];
      expect(runtimes).toHaveLength(2);
      expect(runtimes[0]?.type).toBe("codex");
      expect(runtimes[0]?.models).toEqual([]);
      expect(runtimes[1]?.type).toBe("pi");
      expect(runtimes[1]?.message).toBeUndefined();
      expect(runtimes[1]?.version).toBeUndefined();
      expect(runtimes[1]?.models).toEqual([
        {
          allowed_reasoning_effort: ["low", "high"],
          id: "localmodels-lib-qwen3-4b/Qwen3-4B",
          is_default: false,
          label: "localmodels-lib-qwen3-4b/Qwen3-4B",
        },
        {
          context_window: 32768,
          default_reasoning_effort: "medium",
          id: "localmodels-lib-gemma/Gemma",
          is_default: true,
          label: "Gemma Local",
          link: "local",
        },
      ]);
    });

    it("keeps runtimes with object-typed or unknown status as unknown without dropping or promoting to ready", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              active_operations: 0,
              computer_id: COMP_A,
              display_name: "Mac mini QA",
              runtimes: [
                { models: [], status: { id: "ready" }, type: "claude" },
                { models: [], status: "upgrading_v2", type: "codex" },
                { models: [], status: "constructor", type: "cursor" },
                { models: [], status: null, type: "opencode" },
                { models: [], status: "   ", type: "hermes" },
                { models: [], status: "authentication_required", type: "dsh" },
                { models: [], type: "gemini" },
              ],
              status: "online",
              upgrade_required: false,
              workspace_grants: [],
            },
          ],
        }),
      );

      const queryClient = createQueryClient();
      const page = await queryClient.fetchQuery(
        localComputersQueryOptions(runtime.client, TENANT_A),
      );
      const runtimes = page.items[0]?.runtimes ?? [];
      expect(runtimes).toEqual([
        { models: [], status: "unknown", type: "claude" },
        { models: [], status: "unknown", type: "codex" },
        { models: [], status: "unknown", type: "cursor" },
        { models: [], status: "unknown", type: "opencode" },
        { models: [], status: "unknown", type: "hermes" },
        { models: [], status: "authentication_required", type: "dsh" },
        { models: [], type: "gemini" },
      ]);
      expect(Object.hasOwn(runtimes[6] ?? {}, "status")).toBe(false);
    });
  });

  describe("P1-3: MagpieInstallDialog synchronous useScopedActionLock", () => {
    it("locks Desktop homebrew_cask and open_releases to 1 IPC call on same-tick triple-click, unlocks after settle/error, and fences scope/reopen", async () => {
      const calls: DesktopLocalGatewayInstallRequest[] = [];
      const resolvers: Array<(res: DesktopLocalGatewayInstallResult) => void> =
        [];
      const rejecters: Array<(err: Error) => void> = [];

      const localGateway: DesktopLocalGatewayApi = {
        getInstallSpec: vi.fn().mockResolvedValue({
          disclosures: [],
          homebrewCask: "homebrew/cask/magpie",
          homebrewCommand: [
            "brew",
            "install",
            "--cask",
            "homebrew/cask/magpie",
          ],
          releasesUrl: MAGPIE_RELEASES_URL,
          shellPipeAllowed: false,
          sponsorConfirmationRequired: true,
        }),
        installMagpie: vi.fn((req: DesktopLocalGatewayInstallRequest) => {
          calls.push(req);
          return new Promise<DesktopLocalGatewayInstallResult>(
            (resolve, reject) => {
              resolvers.push(resolve);
              rejecters.push(reject);
            },
          );
        }),
      };

      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localGateway,
        platform: "darwin",
      };

      const onStartedWaiting = vi.fn();
      const { rerender } = render(
        <MagpieInstallDialog
          computerId={COMP_A}
          isLocalDesktop
          onClose={vi.fn()}
          onStartedWaiting={onStartedWaiting}
          status={undefined}
          tenantId={TENANT_A}
        />,
      );

      for (const cb of screen.getAllByRole("checkbox")) {
        fireEvent.click(cb);
      }

      const authBtn = screen.getByRole("button", {
        name: /Authorize and install/i,
      });
      act(() => {
        authBtn.click();
        authBtn.click();
        authBtn.click();
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe("homebrew_cask");

      // Reject -> lock releases cleanly for retry
      await act(async () => {
        rejecters.shift()?.(new Error("brew failed"));
        resolvers.shift();
        await Promise.resolve();
      });

      const openRelBtn = screen.getByRole("button", {
        name: /Open official Releases/i,
      });
      await waitFor(() => expect(openRelBtn).not.toBeDisabled());
      act(() => {
        openRelBtn.click();
        openRelBtn.click();
        openRelBtn.click();
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]?.method).toBe("open_releases");

      // Scope switch while COMP_A call #2 is in flight -> COMP_B can act immediately
      // and stale COMP_A completion does not fire onStartedWaiting or unlock COMP_B.
      rerender(
        <MagpieInstallDialog
          computerId={COMP_B}
          isLocalDesktop
          onClose={vi.fn()}
          onStartedWaiting={onStartedWaiting}
          status={undefined}
          tenantId={TENANT_B}
        />,
      );

      // Settle stale COMP_A open_releases while COMP_B is active
      await act(async () => {
        resolvers.shift()?.({
          message: "ok",
          method: "open_releases",
          ok: true,
          releasesUrl: MAGPIE_RELEASES_URL,
          status: "opened_releases",
        });
        rejecters.shift();
        await Promise.resolve();
      });
      expect(onStartedWaiting).not.toHaveBeenCalled();

      const compBAuthBtn = screen.getByRole("button", {
        name: /Authorize and install/i,
      });
      await waitFor(() => expect(compBAuthBtn).not.toBeDisabled());
      act(() => {
        compBAuthBtn.click();
        compBAuthBtn.click();
      });
      expect(calls).toHaveLength(3);

      await act(async () => {
        resolvers.shift()?.({
          message: "installed",
          method: "homebrew_cask",
          ok: true,
          releasesUrl: MAGPIE_RELEASES_URL,
          status: "installed",
        });
        rejecters.shift();
        await Promise.resolve();
      });
      expect(onStartedWaiting).toHaveBeenCalledTimes(1);
    });

    it("locks Web openOfficialReleases to 1 window.open + 1 onStartedWaiting on same-tick triple-click and unlocks after throw/settle", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const onStartedWaiting = vi.fn();

      render(
        <MagpieInstallDialog
          computerId={COMP_A}
          isLocalDesktop={false}
          onClose={vi.fn()}
          onStartedWaiting={onStartedWaiting}
          status={undefined}
          tenantId={TENANT_A}
        />,
      );

      for (const cb of screen.getAllByRole("checkbox")) {
        fireEvent.click(cb);
      }

      const confirmBtn = screen.getByRole("button", {
        name: /Confirm and open Releases/i,
      });
      act(() => {
        confirmBtn.click();
        confirmBtn.click();
        confirmBtn.click();
      });
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(onStartedWaiting).toHaveBeenCalledTimes(1);

      // After microtask settle, lock releases cleanly for a subsequent click.
      await act(async () => {
        await Promise.resolve();
      });

      // Throw on next click -> lock must release cleanly without unhandled rejection.
      openSpy.mockImplementationOnce(() => {
        throw new Error("popup blocked");
      });
      await act(async () => {
        confirmBtn.click();
        await Promise.resolve();
      });
      expect(openSpy).toHaveBeenCalledTimes(2);
      expect(onStartedWaiting).toHaveBeenCalledTimes(1);

      act(() => {
        confirmBtn.click();
      });
      expect(openSpy).toHaveBeenCalledTimes(3);
      expect(onStartedWaiting).toHaveBeenCalledTimes(2);
    });

    it("rejects stale Desktop install completion after same-instance round-trip scope switch (true -> false -> true)", async () => {
      const calls: DesktopLocalGatewayInstallRequest[] = [];
      const resolvers: Array<(res: DesktopLocalGatewayInstallResult) => void> =
        [];

      const localGateway: DesktopLocalGatewayApi = {
        getInstallSpec: vi.fn().mockResolvedValue({
          disclosures: [],
          homebrewCask: "homebrew/cask/magpie",
          homebrewCommand: [
            "brew",
            "install",
            "--cask",
            "homebrew/cask/magpie",
          ],
          releasesUrl: MAGPIE_RELEASES_URL,
          shellPipeAllowed: false,
          sponsorConfirmationRequired: true,
        }),
        installMagpie: vi.fn((req: DesktopLocalGatewayInstallRequest) => {
          calls.push(req);
          return new Promise<DesktopLocalGatewayInstallResult>((resolve) => {
            resolvers.push(resolve);
          });
        }),
      };

      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localGateway,
        platform: "darwin",
      };

      const onStartedWaiting = vi.fn();
      const { rerender } = render(
        <MagpieInstallDialog
          computerId={COMP_A}
          isLocalDesktop
          onClose={vi.fn()}
          onStartedWaiting={onStartedWaiting}
          status={undefined}
          tenantId={TENANT_A}
        />,
      );

      for (const cb of screen.getAllByRole("checkbox")) {
        fireEvent.click(cb);
      }

      // Start request #1 in Desktop mode on (TENANT_A, COMP_A).
      const authBtn = screen.getByRole("button", {
        name: /Authorize and install/i,
      });
      act(() => {
        authBtn.click();
      });
      expect(calls).toHaveLength(1);

      // Round-trip scope on the same mounted instance: Desktop -> Web -> Desktop.
      rerender(
        <MagpieInstallDialog
          computerId={COMP_A}
          isLocalDesktop={false}
          onClose={vi.fn()}
          onStartedWaiting={onStartedWaiting}
          status={undefined}
          tenantId={TENANT_A}
        />,
      );
      rerender(
        <MagpieInstallDialog
          computerId={COMP_A}
          isLocalDesktop
          onClose={vi.fn()}
          onStartedWaiting={onStartedWaiting}
          status={undefined}
          tenantId={TENANT_A}
        />,
      );

      // Start request #2 in Desktop mode on the same (TENANT_A, COMP_A).
      const authBtnAfterRoundTrip = screen.getByRole("button", {
        name: /Authorize and install/i,
      });
      await waitFor(() => expect(authBtnAfterRoundTrip).not.toBeDisabled());
      act(() => {
        authBtnAfterRoundTrip.click();
      });
      expect(calls).toHaveLength(2);
      const openRelBtn = screen.getByRole("button", {
        name: /Open official Releases/i,
      });
      expect(openRelBtn).toBeDisabled();

      // Complete stale request #1 first: must NOT trigger onStartedWaiting or clear installing.
      await act(async () => {
        resolvers.shift()?.({
          message: "stale installed",
          method: "homebrew_cask",
          ok: true,
          releasesUrl: MAGPIE_RELEASES_URL,
          status: "installed",
        });
        await Promise.resolve();
      });
      expect(onStartedWaiting).toHaveBeenCalledTimes(0);
      expect(openRelBtn).toBeDisabled();

      // Complete active request #2: triggers onStartedWaiting exactly once and unlocks UI.
      await act(async () => {
        resolvers.shift()?.({
          message: "fresh installed",
          method: "homebrew_cask",
          ok: true,
          releasesUrl: MAGPIE_RELEASES_URL,
          status: "installed",
        });
        await Promise.resolve();
      });
      expect(onStartedWaiting).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(openRelBtn).not.toBeDisabled());
    });

    it("deduplicates same-turn triple-clicks when Web or Desktop install calls throw synchronously, while preserving next-turn retry", async () => {
      // 1. Web openOfficialReleases synchronous throw
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => {
        throw new Error("popup blocked sync");
      });
      const webWaiting = vi.fn();
      const { unmount: unmountWeb } = render(
        <MagpieInstallDialog
          computerId={COMP_A}
          isLocalDesktop={false}
          onClose={vi.fn()}
          onStartedWaiting={webWaiting}
          status={undefined}
          tenantId={TENANT_A}
        />,
      );

      for (const cb of screen.getAllByRole("checkbox")) {
        fireEvent.click(cb);
      }

      const webBtn = screen.getByRole("button", {
        name: /Confirm and open Releases/i,
      });
      act(() => {
        webBtn.click();
        webBtn.click();
        webBtn.click();
      });
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(webWaiting).toHaveBeenCalledTimes(0);

      // Next turn retry works cleanly
      await act(async () => {
        await Promise.resolve();
      });
      openSpy.mockImplementationOnce(() => null);
      act(() => {
        webBtn.click();
      });
      expect(openSpy).toHaveBeenCalledTimes(2);
      expect(webWaiting).toHaveBeenCalledTimes(1);
      unmountWeb();

      // 2. Desktop Homebrew & Desktop Releases synchronous throws
      let shouldThrowSync = true;
      const installCalls: DesktopLocalGatewayInstallRequest[] = [];
      const localGateway: DesktopLocalGatewayApi = {
        getInstallSpec: vi.fn().mockResolvedValue({
          disclosures: [],
          homebrewCask: "homebrew/cask/magpie",
          homebrewCommand: [
            "brew",
            "install",
            "--cask",
            "homebrew/cask/magpie",
          ],
          releasesUrl: MAGPIE_RELEASES_URL,
          shellPipeAllowed: false,
          sponsorConfirmationRequired: true,
        }),
        installMagpie: vi.fn((req: DesktopLocalGatewayInstallRequest) => {
          installCalls.push(req);
          if (shouldThrowSync) {
            throw new Error(`sync bridge throw: ${req.method}`);
          }
          const result: DesktopLocalGatewayInstallResult = {
            message: "ok",
            method: req.method,
            ok: true,
            releasesUrl: MAGPIE_RELEASES_URL,
            status:
              req.method === "homebrew_cask" ? "installed" : "opened_releases",
          };
          return Promise.resolve(result);
        }),
      };

      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localGateway,
        platform: "darwin",
      };

      const desktopWaiting = vi.fn();
      render(
        <MagpieInstallDialog
          computerId={COMP_A}
          isLocalDesktop
          onClose={vi.fn()}
          onStartedWaiting={desktopWaiting}
          status={undefined}
          tenantId={TENANT_A}
        />,
      );

      for (const cb of screen.getAllByRole("checkbox")) {
        fireEvent.click(cb);
      }

      const brewBtn = screen.getByRole("button", {
        name: /Authorize and install/i,
      });
      act(() => {
        brewBtn.click();
        brewBtn.click();
        brewBtn.click();
      });
      expect(installCalls).toHaveLength(1);
      expect(installCalls[0]?.method).toBe("homebrew_cask");
      expect(desktopWaiting).toHaveBeenCalledTimes(0);

      // Flush microtask, then retry Homebrew on next turn
      await act(async () => {
        await Promise.resolve();
      });
      shouldThrowSync = false;
      await act(async () => {
        brewBtn.click();
        await Promise.resolve();
      });
      expect(installCalls).toHaveLength(2);
      expect(desktopWaiting).toHaveBeenCalledTimes(1);

      // Desktop Releases synchronous throw triple-click
      shouldThrowSync = true;
      const releasesBtn = screen.getByRole("button", {
        name: /Open official Releases/i,
      });
      await waitFor(() => expect(releasesBtn).not.toBeDisabled());
      act(() => {
        releasesBtn.click();
        releasesBtn.click();
        releasesBtn.click();
      });
      expect(installCalls).toHaveLength(3);
      expect(installCalls[2]?.method).toBe("open_releases");
      expect(desktopWaiting).toHaveBeenCalledTimes(1);

      // Next-turn retry for Desktop Releases
      await act(async () => {
        await Promise.resolve();
      });
      shouldThrowSync = false;
      await act(async () => {
        releasesBtn.click();
        await Promise.resolve();
      });
      expect(installCalls).toHaveLength(4);
      expect(desktopWaiting).toHaveBeenCalledTimes(2);
    });
  });
});
