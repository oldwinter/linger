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
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopUnifiedGatewayStatus } from "@/app/desktop-shell";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import AirgapPopover from "@/features/airgap/airgap-popover";
import AirgapSyncController from "@/features/airgap/airgap-sync";
import type { AutoReviewClient } from "@/features/autoreview/api";
import { AutoreviewConsoleSection } from "@/features/autoreview/autoreview-console-section";
import { CompanionGardenSection } from "@/features/companion/companion-garden-section";
import { CompanionRecoveryDialog } from "@/features/companion/companion-recovery-dialog";
import type { CompanionStatus } from "@/features/companion/companion-queries";
import { CredentialVaultEntryDialog } from "@/features/credential-vault/credential-vault-entry-dialog";
import type { DesktopCredentialVaultBridge } from "@/features/credential-vault/desktop-bridge";
import { LocalCredentialVaultSection } from "@/features/credential-vault/local-credential-vault-section";
import { EnterpriseInferenceTab } from "@/features/enterprise/enterprise-inference-tab";
import { AgentExternalChannelsSection } from "@/features/external-channels/agent-external-channels-section";
import { HelperRoomWorkspace } from "@/features/helpers/helper-room-workspace";
import { HelperWorkspaceBar } from "@/features/helpers/helper-workspace-bar";
import { ComputersPage } from "@/features/local-computer/computers-page";
import { LivePanelShareDialog } from "@/features/pinned-widgets/live-panel-share-dialog";
import {
  generateKeyPair,
  encodeKey,
  NoiseXKResponder,
} from "@/features/remote-relay/noise-xk";
import { formatPairUri } from "@/features/remote-relay/pair-uri";
import {
  decodeFrame,
  encodeFrame,
  FRAME_TYPES,
  type BinaryWebSocket,
  type RequestHead,
} from "@/features/remote-relay/relay-mux-client";
import { RemoteConnectPage } from "@/features/remote-relay/remote-connect-page";
import { PersonalStyleProfileCard } from "@/features/style-profile/personal-style-profile-card";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubHelperKnowledgeSource,
  TeamHubRoom,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { TrustNetworkPage } from "@/features/trust-network/trust-network-page";
import { UnifiedGatewayPage } from "@/features/unified-gateway/unified-gateway-page";
import { UsageTelemetryView } from "@/features/usage-telemetry/usage-telemetry-view";
import { WebSearchKeyForm } from "@/features/web-search/web-search-key-form";
import { TaskBudget } from "@/features/work-items/task-budget";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ChannelsSettingsPage } from "./channels-settings-page";
import { TelegramChannelCard } from "./channels/providers/telegram-channel-card";

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false, gcTime: 0 },
    },
  });
}

function mockClipboard(writeText: ReturnType<typeof vi.fn>) {
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return () => {
    if (previous) {
      Object.defineProperty(navigator, "clipboard", previous);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  };
}

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("UX Wave 6A — P2 Resilience & Security UX Hardening", () => {
  describe("Modal focus trap, safe initial focus, Escape defaultPrevented & opener restore", () => {
    it("focuses safe Cancel button with data-voice-close, traps Tab/Shift+Tab including root Shift+Tab, respects defaultPrevented Escape, and restores opener focus", async () => {
      const opener = document.createElement("button");
      opener.textContent = "Open confirm";
      document.body.appendChild(opener);
      opener.focus();

      const onCancel = vi.fn();
      const onConfirm = vi.fn();

      const { rerender } = render(
        <ConfirmDialog
          confirmLabel="Delete item"
          confirmTone="danger"
          description="This action cannot be undone."
          onCancel={onCancel}
          onConfirm={onConfirm}
          title="Delete item?"
          voiceRisk="never"
        />,
      );

      const dialog = document.querySelector("dialog")!;
      expect(dialog).not.toBeNull();

      const cancelBtn = screen.getByRole("button", { name: "Cancel" });
      const confirmBtn = screen.getByRole("button", { name: "Delete item" });
      expect(cancelBtn).toHaveAttribute("data-voice-close", "");
      expect(cancelBtn).not.toHaveAttribute("data-voice-risk");
      expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");

      // Initial focus lands on safe Cancel button, not destructive Confirm.
      expect(document.activeElement).toBe(cancelBtn);

      // Shift+Tab from root dialog container wraps cleanly to last focusable (Confirm).
      dialog.setAttribute("tabindex", "-1");
      dialog.focus();
      fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(confirmBtn);

      // Tab from last focusable wraps to first focusable (header Close button).
      fireEvent.keyDown(dialog, { key: "Tab" });
      const closeBtn = within(dialog).getByRole("button", { name: "Close" });
      expect(document.activeElement).toBe(closeBtn);

      // Shift+Tab from first focusable wraps back to last focusable.
      fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(confirmBtn);

      // Escape with defaultPrevented must NOT call onCancel.
      const preventedEsc = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      preventedEsc.preventDefault();
      dialog.dispatchEvent(preventedEsc);
      expect(onCancel).not.toHaveBeenCalled();

      // Normal Escape calls onCancel.
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(onCancel).toHaveBeenCalledTimes(1);

      // Closing restores opener focus via queueMicrotask.
      rerender(<div />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(opener);
      opener.remove();
    });
  });

  describe("Group 1A: Two-step confirmations, Channels collapse & Retry, Trust Network, Enterprise Quota, Unified Gateway", () => {
    it("collapses unconfigured Feishu/Slack/DingTalk/Matrix/Mattermost channels by default, shows load Retry, and gates WeChat disconnect behind two-step confirmation", async () => {
      const runtime = createTestTeamHubRuntime();
      let shouldFail = true;
      const deleteSpy = vi.fn();

      runtime.server.on("GET", "/v0/channels", () => {
        if (shouldFail) {
          throw Object.assign(new Error("boom"), { status: 500 });
        }
        return {
          available: true,
          supported_providers: [
            "wechat",
            "feishu",
            "slack",
            "dingtalk",
            "matrix",
            "mattermost",
          ],
          bindings: [
            {
              id: "ch-wechat",
              provider: "wechat",
              enabled: true,
              runtime_status: "connected",
              remote_user_id: "wx-owner-1",
            },
          ],
        };
      });
      runtime.server.on("DELETE", "/v0/channels/{provider}", () => {
        deleteSpy();
        return null;
      });
      runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: [],
      }));

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider>
              <MemoryRouter initialEntries={["/t/ten-1/settings/channels"]}>
                <Routes>
                  <Route
                    element={<ChannelsSettingsPage />}
                    path="/t/:tenantId/settings/channels"
                  />
                </Routes>
              </MemoryRouter>
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // Load error exposes a read-only Retry button with NO data-voice-risk.
      const retryBtn = await screen.findByTestId("channels-load-retry");
      expect(retryBtn).not.toHaveAttribute("data-voice-risk");

      shouldFail = false;
      fireEvent.click(retryBtn);

      // All 5 unconfigured providers start collapsed (wrapped in inert collapsed container).
      await waitFor(() => {
        expect(
          document.querySelector('[data-channel-settings-provider="feishu"]'),
        ).not.toBeNull();
      });
      for (const provider of [
        "feishu",
        "slack",
        "dingtalk",
        "matrix",
        "mattermost",
      ]) {
        const form = screen.getByTestId(`${provider}-token-form`);
        expect(form.closest("[inert]")).not.toBeNull();
      }

      // Expand WeChat card and click Disconnect -> opens ConfirmDialog first.
      const wechatCard = document.querySelector(
        '[data-channel-settings-provider="wechat"]',
      ) as HTMLElement;
      fireEvent.click(within(wechatCard).getByText("WeChat"));
      fireEvent.click(
        within(wechatCard).getByRole("button", { name: "Disconnect" }),
      );
      expect(deleteSpy).not.toHaveBeenCalled();

      // Cancel dismisses without disconnecting.
      const cancelBtn = screen.getByRole("button", { name: "Cancel" });
      expect(cancelBtn).toHaveAttribute("data-voice-close", "");
      fireEvent.click(cancelBtn);
      expect(deleteSpy).not.toHaveBeenCalled();

      // Confirm triggers disconnect with data-voice-risk="never".
      fireEvent.click(
        within(wechatCard).getByRole("button", { name: "Disconnect" }),
      );
      const confirmBtn = screen.getByRole("button", {
        name: "Disconnect channel",
      });
      expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");
      fireEvent.click(confirmBtn);

      await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    });

    it("gates TokenPairingChannelCard disconnect behind two-step Cancel/Confirm dialog", async () => {
      const runtime = createTestTeamHubRuntime();
      const deleteSpy = vi.fn();
      runtime.server.on("DELETE", "/v0/channels/{provider}", () => {
        deleteSpy();
        return null;
      });

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider>
              <TelegramChannelCard
                available
                binding={{
                  id: "tg-1",
                  provider: "telegram",
                  enabled: true,
                  runtime_status: "connected",
                  bot_username: "demo_bot",
                  remote_user_id: "tg-user-1",
                  created_at: "2026-12-25T00:00:00Z",
                  updated_at: "2026-12-25T00:00:00Z",
                }}
                defaultOpen
                loading={false}
              />
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      expect(deleteSpy).not.toHaveBeenCalled();

      const cancelBtn = screen.getByRole("button", { name: "Cancel" });
      expect(cancelBtn).toHaveAttribute("data-voice-close", "");
      fireEvent.click(cancelBtn);
      expect(deleteSpy).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      const confirmBtn = screen.getByRole("button", {
        name: "Disconnect channel",
      });
      expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    });

    it("gates Trust Network revoke/close actions behind ConfirmDialog, highlights selected group, renders tabular-nums countdown, and surfaces clipboard errors", async () => {
      const runtime = createTestTeamHubRuntime();
      const revokeInviteSpy = vi.fn();
      const revokePeerSpy = vi.fn();
      const closeGroupSpy = vi.fn();
      const futureIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/status",
        () => ({
          air_gapped: false,
          active_peer_count: 1,
          pending_approval_count: 0,
          pending_consent_count: 0,
          active_group_count: 2,
          relay_url: "https://relay.example",
          identity: { host_id: "host-a", safety_fingerprint: "fp-a" },
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/invites",
        () => ({
          items: [
            {
              id: "inv-1",
              label: "Invite Alpha",
              status: "pending",
              expires_at: futureIso,
            },
          ],
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/trust-network/invites",
        () => ({
          id: "inv-2",
          label: "Fresh Invite",
          status: "pending",
          qr_uri: "https://example.com/invite/inv-2",
          invite_code: "INVITE-CODE-123",
          expires_at: futureIso,
        }),
      );
      runtime.server.on(
        "DELETE",
        "/v0/tenants/{tenantId}/trust-network/invites/{inviteId}",
        () => {
          revokeInviteSpy();
          return {};
        },
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/peers",
        () => ({
          items: [
            {
              id: "peer-1",
              display_name: "Alex",
              peer_host_id: "host-alex",
              safety_fingerprint: "fp-alex",
              status: "active",
            },
          ],
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/trust-network/peers/{peerId}/revoke",
        () => {
          revokePeerSpy();
          return {};
        },
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/exchanges",
        () => ({
          items: [],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/groups",
        () => ({
          items: [
            {
              id: "grp-1",
              title: "Alpha Group",
              purpose: "Design sync",
              status: "active",
              expires_at: futureIso,
              allow_personal_memory: false,
              allow_local_vault: false,
              allow_personal_connectors: false,
            },
            {
              id: "grp-2",
              title: "Beta Group",
              purpose: "Release prep",
              status: "active",
              expires_at: futureIso,
              allow_personal_memory: false,
              allow_local_vault: false,
              allow_personal_connectors: false,
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/groups/{groupId}/messages",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/trust-network/groups/{groupId}/close",
        () => {
          closeGroupSpy();
          return {};
        },
      );

      // Force clipboard failure to verify error is surfaced visibly.
      const restoreClipboard = mockClipboard(
        vi.fn().mockRejectedValue(new Error("Clipboard blocked")),
      );
      const prevExec = Object.getOwnPropertyDescriptor(document, "execCommand");
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: vi.fn().mockReturnValue(false),
      });
      const restoreExec = () => {
        if (prevExec) Object.defineProperty(document, "execCommand", prevExec);
        else delete (document as { execCommand?: unknown }).execCommand;
      };

      try {
        render(
          <QueryClientProvider client={makeQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter
                initialEntries={["/t/ten-1/settings/trust-network"]}
              >
                <Routes>
                  <Route
                    element={<TrustNetworkPage />}
                    path="/t/:tenantId/settings/trust-network"
                  />
                </Routes>
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        // Pending invite shows tabular-nums countdown.
        const countdown = await screen.findByTestId(
          "trust-invite-countdown-inv-1",
        );
        expect(countdown.className).toContain("tabular-nums");

        // Revoke invite requires confirmation.
        fireEvent.click(screen.getByRole("button", { name: "Revoke invite" }));
        expect(revokeInviteSpy).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(revokeInviteSpy).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Revoke invite" }));
        const confirmInvite = within(
          document.querySelector("dialog")!,
        ).getByRole("button", {
          name: "Revoke invite",
        });
        expect(confirmInvite).toHaveAttribute("data-voice-risk", "never");
        fireEvent.click(confirmInvite);
        await waitFor(() => expect(revokeInviteSpy).toHaveBeenCalledTimes(1));

        // Create invite & copy failure surfaces alert visibly.
        fireEvent.click(
          screen.getByRole("button", { name: "Generate invite & QR" }),
        );
        const copyBtn = await screen.findByRole("button", {
          name: "Copy invite code",
        });
        fireEvent.click(copyBtn);
        expect(
          await screen.findByText(
            "Could not copy to clipboard. Copy the value manually.",
          ),
        ).toBeVisible();

        // Revoke peer requires confirmation.
        fireEvent.click(screen.getByRole("button", { name: "Revoke trust" }));
        expect(revokePeerSpy).not.toHaveBeenCalled();
        const confirmPeer = within(document.querySelector("dialog")!).getByRole(
          "button",
          { name: "Revoke trust" },
        );
        expect(confirmPeer).toHaveAttribute("data-voice-risk", "never");
        fireEvent.click(confirmPeer);
        await waitFor(() => expect(revokePeerSpy).toHaveBeenCalledTimes(1));

        // Switch to Groups tab: verify selected group highlight + Close group confirm.
        fireEvent.click(screen.getByRole("tab", { name: "Isolated Groups" }));
        const grp1 = await waitFor(() =>
          document.querySelector('[data-trust-group-card="grp-1"]'),
        );
        const grp2 = document.querySelector('[data-trust-group-card="grp-2"]')!;
        expect(grp1).toHaveAttribute("data-selected", "true");
        expect(grp2).toHaveAttribute("data-selected", "false");

        fireEvent.click(within(grp2 as HTMLElement).getByText("Beta Group"));
        expect(grp2).toHaveAttribute("data-selected", "true");
        expect(grp1).toHaveAttribute("data-selected", "false");

        const closeBtn = within(grp2 as HTMLElement).getByRole("button", {
          name: "Close group",
        });
        fireEvent.click(closeBtn);
        expect(closeGroupSpy).not.toHaveBeenCalled();
        const confirmClose = screen.getByRole("button", { name: "End group" });
        expect(confirmClose).toHaveAttribute("data-voice-risk", "never");
        fireEvent.click(confirmClose);
        await waitFor(() => expect(closeGroupSpy).toHaveBeenCalledTimes(1));
      } finally {
        restoreClipboard();
        restoreExec();
      }
    });

    it("keeps TrustNetworkPage ConfirmDialog open and surfaces alert error when destructive action fails", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/status",
        () => ({
          air_gapped: false,
          active_peer_count: 1,
          pending_approval_count: 0,
          pending_consent_count: 0,
          active_group_count: 1,
          relay_url: "https://relay.example",
          identity: {
            host_id: "host-a",
            safety_fingerprint: "fp-a",
          },
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/invites",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/peers",
        () => ({
          items: [
            {
              id: "peer-err-1",
              display_name: "Casey",
              peer_host_id: "host-casey",
              safety_fingerprint: "fp-casey",
              status: "active",
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/exchanges",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/trust-network/groups",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/trust-network/peers/{peerId}/revoke",
        () =>
          new Response(
            JSON.stringify({
              error: {
                code: "CONFLICT",
                message: "Relay revoke rejected: peer sync in progress",
              },
            }),
            {
              headers: { "Content-Type": "application/json" },
              status: 409,
            },
          ),
      );

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/ten-1/settings/trust-network"]}>
              <Routes>
                <Route
                  element={<TrustNetworkPage />}
                  path="/t/:tenantId/settings/trust-network"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const revokeTrigger = await screen.findByRole("button", {
        name: "Revoke trust",
      });
      fireEvent.click(revokeTrigger);
      const dialog = document.querySelector("dialog");
      expect(dialog).not.toBeNull();
      const confirmBtn = within(dialog!).getByRole("button", {
        name: "Revoke trust",
      });
      fireEvent.click(confirmBtn);

      const alert = await within(dialog!).findByRole("alert");
      expect(alert).toHaveTextContent(
        "Relay revoke rejected: peer sync in progress",
      );
      expect(document.querySelector("dialog")).not.toBeNull();
    });

    it("gates Enterprise Delete quota behind ConfirmDialog with data-voice-risk='never' and data-voice-close cancel", async () => {
      const runtime = createTestTeamHubRuntime();
      const deleteQuotaSpy = vi.fn();

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes",
        () => ({ nodes: [], max_inference_nodes: 4 }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/quotas",
        () => ({
          quotas: [
            {
              id: "quota-org-1",
              scope_type: "org",
              scope_id: "org-default",
              daily_token_limit: 500000,
              monthly_token_limit: 10000000,
              daily_request_limit: 1000,
              max_concurrent_requests: 8,
              enabled: true,
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
        () => ({ tokens: [] }),
      );
      runtime.server.on(
        "DELETE",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/quotas/{quotaId}",
        () => {
          deleteQuotaSpy();
          return null;
        },
      );

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <EnterpriseInferenceTab
              canWrite
              client={runtime.client}
              tenantId="ten-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const deleteBtn = await screen.findByRole("button", {
        name: "Delete quota for org-default",
      });
      fireEvent.click(deleteBtn);
      expect(deleteQuotaSpy).not.toHaveBeenCalled();

      const cancelBtn = screen.getByRole("button", { name: "Cancel" });
      expect(cancelBtn).toHaveAttribute("data-voice-close", "");
      fireEvent.click(cancelBtn);
      expect(deleteQuotaSpy).not.toHaveBeenCalled();

      fireEvent.click(deleteBtn);
      const confirmBtn = screen.getByRole("button", { name: "Delete quota" });
      expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");
      fireEvent.click(confirmBtn);
      await waitFor(() => expect(deleteQuotaSpy).toHaveBeenCalledTimes(1));
    });

    it("gates Unified Gateway LAN HTTP bind & Stop behind ConfirmDialog and auto-hides revealed Gateway API key after 30s with unmount cleanup", async () => {
      const status: DesktopUnifiedGatewayStatus = {
        running: true,
        enabled: true,
        daemonReachable: true,
        port: 23333,
        boundPort: 23333,
        baseUrl: "http://127.0.0.1:23333",
        lanEnabled: false,
        lanEffective: false,
        lanAddresses: [],
        lanBaseUrls: [],
        airgapEnabled: false,
        airgapLanSuspended: false,
        allowUnauthenticatedLocalhost: false,
        authRequiredEffective: true,
        autoLoadIdle: true,
        idleUnloadTtlSec: 300,
        hasApiKey: true,
        maskedApiKey: "sk-lx-****7890",
        keyVersion: 1,
        activeRequests: 0,
        modelCount: 0,
        exposedModelCount: 0,
        loadedModelCount: 0,
        modelExposure: {},
        endpoints: {
          base: "http://127.0.0.1:23333/v1",
          models: "http://127.0.0.1:23333/v1/models",
          openaiChat: "http://127.0.0.1:23333/v1/chat/completions",
          openaiResponses: "http://127.0.0.1:23333/v1/responses",
          anthropicMessages: "http://127.0.0.1:23333/v1/messages",
        },
      };
      const updateConfig = vi
        .fn()
        .mockResolvedValue({ ok: true, data: status });
      const stop = vi.fn().mockResolvedValue({
        ok: true,
        data: { ...status, running: false },
      });
      const getSecret = vi.fn().mockResolvedValue({
        ok: true,
        data: {
          apiKey: "sk-lx-SecretGatewayKey999999",
          maskedKey: "sk-lx-****7890",
        },
      });
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        unifiedGateway: {
          getStatus: vi.fn().mockResolvedValue(status),
          listModels: vi.fn().mockResolvedValue([]),
          getMetrics: vi.fn().mockResolvedValue({ totalRequests: 0 }),
          start: vi.fn().mockResolvedValue({ ok: true, data: status }),
          stop,
          updateConfig,
          getSecret,
          rotateKey: vi.fn(),
        },
      };

      const { unmount } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <AirgapProvider>
            <MemoryRouter>
              <UnifiedGatewayPage />
            </MemoryRouter>
          </AirgapProvider>
        </QueryClientProvider>,
      );

      await screen.findByTestId("unified-gateway-page");

      // LAN HTTP bind toggle opens confirmation dialog first.
      fireEvent.click(screen.getByTestId("unified-gateway-lan-toggle"));
      expect(updateConfig).not.toHaveBeenCalled();
      const lanConfirm = screen.getByRole("button", {
        name: "Enable LAN access",
      });
      expect(lanConfirm).toHaveAttribute("data-voice-risk", "never");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(updateConfig).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId("unified-gateway-lan-toggle"));
      fireEvent.click(
        screen.getByRole("button", { name: "Enable LAN access" }),
      );
      await waitFor(() => expect(updateConfig).toHaveBeenCalledTimes(1));

      // Stop gateway requires two-step confirmation.
      fireEvent.click(screen.getByTestId("unified-gateway-stop-btn"));
      expect(stop).not.toHaveBeenCalled();
      const stopConfirm = screen.getByRole("button", { name: "Stop gateway" });
      expect(stopConfirm).toHaveAttribute("data-voice-risk", "never");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(stop).not.toHaveBeenCalled();

      // Reveal Gateway API key and assert 30s auto-hide with fake timers.
      fireEvent.click(screen.getByTestId("unified-gateway-advanced-toggle"));
      vi.useFakeTimers();
      await act(async () => {
        fireEvent.click(screen.getByTestId("unified-gateway-api-key-reveal"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-SecretGatewayKey999999");

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-****7890");
      expect(
        screen.getByTestId("unified-gateway-api-key-autohidden"),
      ).toBeVisible();

      // Re-reveal and hide manually before 30s -> timer cleared so auto-hidden notice does NOT appear after 30s.
      await act(async () => {
        fireEvent.click(screen.getByTestId("unified-gateway-api-key-reveal"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        screen.getByTestId("unified-gateway-api-key-value"),
      ).toHaveTextContent("sk-lx-SecretGatewayKey999999");
      fireEvent.click(screen.getByTestId("unified-gateway-api-key-reveal"));
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(
        screen.queryByTestId("unified-gateway-api-key-autohidden"),
      ).toBeNull();
      unmount();
    });
  });

  describe("Group 1B: Sensitive credential hygiene, Vault TOTP/password persistence, Companion 30s auto-hide & Deep-Link", () => {
    it("never stores plaintext keys in TanStack Query MutationCache for WebSearchKeyForm or AgentExternalChannelsSection", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = makeQueryClient();

      runtime.server.on("PUT", "/v0/web-search/backends/{backend}/key", () => ({
        ok: true,
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () => ({ items: [], active_count: 0, max_active: 200 }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({
          id: "bind-1",
          provider: "slack",
          workspace_id: "T-SECRET",
          enabled: true,
        }),
      );

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WebSearchKeyForm backend={{ id: "tavily", name: "Tavily" }} />
            <AgentExternalChannelsSection agentId="ag-1" tenantId="ten-1" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const webSearchSecret = "tvly-PLAINTEXT-DO-NOT-CACHE-123";
      const keyInput = screen.getByLabelText("Tavily API key");
      fireEvent.change(keyInput, { target: { value: webSearchSecret } });
      fireEvent.click(screen.getByRole("button", { name: "Save key" }));

      await waitFor(() => expect(keyInput).toHaveValue(""));

      const signingSecret = "slack-signing-PLAINTEXT-DO-NOT-CACHE-999";
      fireEvent.click(screen.getByRole("button", { name: "Connect channel" }));
      fireEvent.change(screen.getByLabelText("Workspace / repo / org ID"), {
        target: { value: "T-SECRET" },
      });
      fireEvent.change(
        screen.getByLabelText("Webhook signing secret (optional, write-only)"),
        {
          target: { value: signingSecret },
        },
      );
      fireEvent.click(screen.getByRole("button", { name: "Save connection" }));

      await waitFor(() =>
        expect(
          screen.queryByLabelText(
            "Webhook signing secret (optional, write-only)",
          ),
        ).toBeNull(),
      );

      const serializedCache = JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((entry) => entry.state),
      );
      expect(serializedCache).not.toContain(webSearchSecret);
      expect(serializedCache).not.toContain(signingSecret);
    });

    it("ticks Vault TOTP remaining-seconds live every second with fake timers and cleans up interval on unmount", async () => {
      const bridge: DesktopCredentialVaultBridge = {
        status: vi.fn().mockResolvedValue({
          available: true,
          storageBackend: "keychain",
          entryCount: 1,
        }),
        list: vi.fn().mockResolvedValue([
          {
            vault_ref: "totp-demo",
            kind: "totp",
            title: "Staging 2FA",
            domains: ["staging.example.com"],
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ]),
        reveal: vi.fn().mockResolvedValue({
          vault_ref: "totp-demo",
          kind: "totp",
          totp_code: "482910",
          totp_remaining_seconds: 25,
        }),
        save: vi.fn(),
        delete: vi.fn(),
        clearAll: vi.fn(),
        submitSecureForm: vi.fn(),
      };

      const { unmount } = render(
        <LocalCredentialVaultSection bridgeOverride={bridge} />,
      );

      const revealBtn = await screen.findByRole("button", {
        name: "Reveal Staging 2FA",
      });

      vi.useFakeTimers();
      await act(async () => {
        fireEvent.click(revealBtn);
        await Promise.resolve();
        await Promise.resolve();
      });

      const countdown = screen.getByTestId("vault-totp-countdown-totp-demo");
      expect(countdown.className).toContain("tabular-nums");
      expect(countdown).toHaveTextContent("25");

      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });
      expect(countdown).toHaveTextContent("22");

      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("preserves typed password input and displays inline error when CredentialVaultEntryDialog save fails", async () => {
      const onSave = vi
        .fn()
        .mockRejectedValue(new Error("Keychain permission denied"));

      render(
        <CredentialVaultEntryDialog
          editingEntry={null}
          onClose={vi.fn()}
          onSave={onSave}
        />,
      );

      fireEvent.change(screen.getByLabelText(/Entry name/i), {
        target: { value: "Acme Portal" },
      });
      fireEvent.change(screen.getByLabelText(/Bound site domains/i), {
        target: { value: "portal.acme.test" },
      });
      const passwordInput = screen.getByLabelText(/Password/i);
      fireEvent.change(passwordInput, {
        target: { value: "KeepMyTypedPassword!42" },
      });

      fireEvent.click(screen.getByRole("button", { name: "Save encrypted" }));

      expect(
        await screen.findByText("Keychain permission denied"),
      ).toBeVisible();
      expect(passwordInput).toHaveValue("KeepMyTypedPassword!42");
    });

    it("auto-hides Companion recovery mnemonic after 30s and cleans up timer on unmount", async () => {
      const runtime = createTestTeamHubRuntime();
      const words = Array.from({ length: 24 }, (_, idx) => `word${idx + 1}`);
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/companion/recovery-phrase",
        () => ({
          vault_id: "vault-demo-1",
          verify_tag: "tag-01",
          mnemonic: words.join(" "),
        }),
      );

      const { unmount } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CompanionRecoveryDialog
              initialMode="generate"
              onClose={vi.fn()}
              tenantId="ten-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      vi.useFakeTimers();
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Generate 24-word phrase" }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const list = screen.getByTestId("companion-recovery-words");
      expect(list).toHaveTextContent("word1");
      expect(
        screen.getByTestId("companion-recovery-autohide"),
      ).toHaveTextContent("30");

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(list).not.toHaveTextContent("word1");
      expect(list).toHaveTextContent("••••••");
      expect(screen.getByTestId("companion-recovery-autohidden")).toBeVisible();

      // Re-show and hide manually before 30s -> timer cleared cleanly, then unmount.
      fireEvent.click(screen.getByRole("button", { name: "Reveal words" }));
      expect(list).toHaveTextContent("word1");
      fireEvent.click(screen.getByRole("button", { name: "Hide words" }));
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(screen.queryByTestId("companion-recovery-autohidden")).toBeNull();
      unmount();
    });

    it("keeps generated and unlocked Companion recovery mnemonics out of TanStack Query MutationCache", async () => {
      const runtime = createTestTeamHubRuntime();
      const generatedWords = Array.from(
        { length: 24 },
        (_, idx) => `genword${idx + 1}`,
      );
      const unlockWords = Array.from(
        { length: 24 },
        (_, idx) => `unlockword${idx + 1}`,
      );
      const generatedMnemonic = generatedWords.join(" ");
      const unlockMnemonic = unlockWords.join(" ");

      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/companion/recovery-phrase",
        ({ body }) => {
          const payload = body as { action?: string };
          if (payload.action === "unlock") {
            return {
              vault_id: "vault-unlock-1",
              verify_tag: "tag-unlock",
              mnemonic: unlockMnemonic,
            };
          }
          return {
            vault_id: "vault-gen-1",
            verify_tag: "tag-gen",
            mnemonic: generatedMnemonic,
          };
        },
      );

      const queryClient = makeQueryClient();
      const { unmount } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CompanionRecoveryDialog
              initialMode="generate"
              onClose={vi.fn()}
              tenantId="ten-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // 1. Generate 24-word phrase and verify UI displays words while MutationCache stores zero plaintext words.
      fireEvent.click(
        screen.getByRole("button", { name: "Generate 24-word phrase" }),
      );
      expect(
        await screen.findByTestId("companion-recovery-words"),
      ).toHaveTextContent("genword1");

      // 2. Switch to Unlock tab, submit 24-word mnemonic, and verify completion.
      fireEvent.click(
        screen.getByRole("tab", { name: "Unlock existing vault" }),
      );
      const mnemonicTextarea = document.querySelector("textarea")!;
      fireEvent.change(mnemonicTextarea, { target: { value: unlockMnemonic } });
      fireEvent.click(screen.getByRole("button", { name: "Unlock vault" }));
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Unlock vault" }),
        ).toBeNull(),
      );

      const cacheSnapshot = JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => ({
            data: mutation.state.data,
            variables: mutation.state.variables,
          })),
      );
      for (const word of [...generatedWords, ...unlockWords]) {
        expect(cacheSnapshot).not.toContain(word);
      }

      unmount();
    });

    it("selects the matching computer when ComputersPage is opened with ?computer= deep-link", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "comp-primary",
              display_name: "Primary Mac",
              status: "online",
              platform: "darwin",
              last_seen_at: "2026-12-25T10:00:00Z",
            },
            {
              computer_id: "comp-studio",
              display_name: "Studio Mac",
              status: "online",
              platform: "darwin",
              last_seen_at: "2026-12-25T09:00:00Z",
            },
          ],
        }),
      );
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
        () => ({ status: {} }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/permissions",
        () => ({ permissions: [] }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/app-grants",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/browser-connection",
        () => ({ connected: false }),
      );

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={[
                "/t/ten-1/settings/computers?computer=comp-studio",
              ]}
            >
              <Routes>
                <Route
                  element={<ComputersPage />}
                  path="/t/:tenantId/settings/computers"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByText("Studio Mac")).toBeVisible();
    });
  });

  describe("Group 2: Helper overflow badges & delete lock, AutoReview reset & CLS placeholder, TaskBudget limit=0/NaN", () => {
    it("renders +N overflow badges for >6 materials and >3 completed goals in HelperWorkspaceBar", () => {
      const knowledgeSources: TeamHubHelperKnowledgeSource[] = Array.from(
        { length: 8 },
        (_, idx) => ({
          id: `ks-${idx + 1}`,
          agent_actor_id: "ag-ref",
          source_kind: "note",
          title: `Material ${idx + 1}`,
          content: `Preview ${idx + 1}`,
          created_at: "2026-12-25T00:00:00Z",
          updated_at: "2026-12-25T00:00:00Z",
        }),
      );

      const { rerender } = render(
        <HelperWorkspaceBar
          helper={{
            actorId: "ag-ref",
            archived: false,
            canArchive: true,
            canEdit: true,
            canWriteMaterials: true,
            configurationRevision: 1,
            description: "",
            isAnotherMe: false,
            name: "Docs Helper",
            purpose: "reference",
            roomId: "room-1",
          }}
          knowledgeSources={knowledgeSources}
        />,
      );

      const matBadge = screen.getByTestId("helper-materials-overflow-badge");
      expect(matBadge).toHaveTextContent("+2");
      expect(matBadge.className).toContain("tabular-nums");

      const completedGoals = Array.from({ length: 5 }, (_, idx) => ({
        id: `wi-${idx + 1}`,
        tenant_id: "ten-1",
        kind: "task",
        title: `Done Goal ${idx + 1}`,
        description: "",
        referenced_actors: [],
        state: "resolved",
        number: idx + 1,
        created_at: "2026-12-25T00:00:00Z",
        updated_at: "2026-12-25T00:00:00Z",
      })) as unknown as TeamHubWorkItem[];

      rerender(
        <HelperWorkspaceBar
          helper={{
            actorId: "ag-goal",
            archived: false,
            canArchive: true,
            canEdit: true,
            canWriteMaterials: true,
            configurationRevision: 1,
            description: "",
            isAnotherMe: false,
            name: "Goal Helper",
            purpose: "goal",
            roomId: "room-2",
          }}
          workItems={completedGoals}
        />,
      );

      const goalBadge = screen.getByTestId("helper-goals-overflow-badge");
      expect(goalBadge).toHaveTextContent("+2");
      expect(goalBadge.className).toContain("tabular-nums");
    });

    it("locks double-click delete and surfaces inline error in HelperRoomWorkspace", async () => {
      const runtime = createTestTeamHubRuntime();
      let rejectDelete!: (err: Error) => void;
      const deleteSpy = vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectDelete = reject;
          }),
      );

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
        () => ({
          knowledge_sources: [
            {
              id: "ks-fail-1",
              title: "Handbook",
              content: "Guidelines",
              source_type: "snippet",
              created_at: "2026-12-25T00:00:00Z",
              updated_at: "2026-12-25T00:00:00Z",
            },
          ],
          routines: [],
          pending_decisions: [],
          active_run_count: 0,
        }),
      );
      runtime.server.on("GET", "/v0/rooms/{roomId}/documents", () => ({
        items: [],
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/memory",
        () => ({ memory: "" }),
      );
      runtime.server.on(
        "DELETE",
        "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources/{sourceId}",
        () => deleteSpy(),
      );

      const directAgent: TeamHubTenantAgent = {
        actor: { id: "ag-1", display_name: "Ref Helper", kind: "agent" },
        agent_type: "helper",
        configuration_revision: 1,
        created_by: { id: "user-1", display_name: "Owner", kind: "human" },
        status: "active",
        helper_purpose: "reference",
        sponsor_actor_id: "user-1",
        runtime: {},
      } as unknown as TeamHubTenantAgent;

      const room: TeamHubRoom = {
        id: "room-ref",
        name: "Ref Helper",
        kind: "direct",
      } as unknown as TeamHubRoom;

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <HelperRoomWorkspace
              accountId="acc-1"
              agentActorId="ag-1"
              archiveOpen={false}
              currentActorId="user-1"
              directAgent={directAgent}
              editOpen={false}
              isRunning={false}
              onCloseArchive={vi.fn()}
              onCloseEdit={vi.fn()}
              onCloseRestore={vi.fn()}
              onOpenRestore={vi.fn()}
              onOpenRoutines={vi.fn()}
              onOpenTaskPanel={vi.fn()}
              restoreOpen={false}
              room={room}
              rooms={[]}
              tenantAgents={[directAgent]}
              tenantId="ten-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const toggleBtn = await screen.findByRole("button", {
        name: /1 saved/i,
      });
      fireEvent.click(toggleBtn);

      const delBtn = await screen.findByRole("button", {
        name: "Remove material Handbook",
      });
      // Rapid double-click must only dispatch one DELETE.
      fireEvent.click(delBtn);
      fireEvent.click(delBtn);
      await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));

      rejectDelete(new Error("Delete failed"));
      expect(
        await screen.findByTestId("helper-delete-knowledge-error"),
      ).toBeVisible();
    });

    it("renders stable loading placeholder and resets local drafts when AutoreviewConsoleSection switches computers", async () => {
      let resolveOverview!: (val: unknown) => void;
      const clientA: AutoReviewClient = {
        getOverview: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveOverview = resolve;
            }),
        ) as AutoReviewClient["getOverview"],
        updateConfig: vi.fn(),
        upsertRule: vi.fn(),
        deleteRule: vi.fn(),
        resetBreaker: vi.fn(),
        revokeAutonomy: vi.fn(),
        evaluateDryRun: vi.fn(),
      };
      const clientB: AutoReviewClient = {
        getOverview: vi.fn().mockResolvedValue({
          online: true,
          local_model_status: { ready: false },
          enterprise_lock: { locked: false },
          config: {
            enabled: true,
            circuit_breaker: {
              enabled: true,
              max_requests_per_minute: 20,
              max_requests_per_hour: 100,
              consecutive_error_threshold: 4,
            },
          },
          personal_rules: [],
          irreversible_boundaries: [],
          autonomy_categories: [],
          circuit_breaker_alerts: [],
        }),
        updateConfig: vi.fn(),
        upsertRule: vi.fn(),
        deleteRule: vi.fn(),
        resetBreaker: vi.fn(),
        revokeAutonomy: vi.fn(),
        evaluateDryRun: vi.fn(),
      };

      const qc = makeQueryClient();
      const { rerender } = render(
        <QueryClientProvider client={qc}>
          <AutoreviewConsoleSection
            client={clientA}
            computerId="comp-a"
            tenantId="ten-1"
          />
        </QueryClientProvider>,
      );

      // Initial pending state renders stable placeholder instead of null.
      expect(
        screen.getByTestId("autoreview-console-loading"),
      ).toBeInTheDocument();

      await act(async () => {
        resolveOverview({
          online: true,
          local_model_status: { ready: false },
          enterprise_lock: { locked: false },
          config: {
            enabled: true,
            circuit_breaker: {
              enabled: true,
              max_requests_per_minute: 15,
              max_requests_per_hour: 80,
              consecutive_error_threshold: 3,
            },
          },
          personal_rules: [],
          irreversible_boundaries: [],
          autonomy_categories: [],
          circuit_breaker_alerts: [],
        });
      });

      const ruleInput = await screen.findByLabelText("Natural-language rule");
      fireEvent.change(ruleInput, {
        target: { value: "Ask before emailing external domains" },
      });
      expect(ruleInput).toHaveValue("Ask before emailing external domains");

      // Switching computers resets local draft cleanly.
      rerender(
        <QueryClientProvider client={qc}>
          <AutoreviewConsoleSection
            client={clientB}
            computerId="comp-b"
            tenantId="ten-1"
          />
        </QueryClientProvider>,
      );
      await waitFor(() =>
        expect(screen.getByLabelText("Natural-language rule")).toHaveValue(""),
      );
    });

    it("guards TaskBudget against limit === 0, negative, or NaN without rendering NaN% or Infinity%", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tasks/{taskId}/budget", () => ({
        root_task_id: "task-1",
        revision: 2,
        unit: "tokens",
        state: "active",
        used: 0,
        limit: 0,
        remaining: 0,
        sources: [],
      }));

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TaskBudget taskId="task-1" tenantId="ten-1" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText("Usage budget");
      expect(document.body.innerHTML).not.toContain("NaN%");
      expect(document.body.innerHTML).not.toContain("Infinity%");
      expect(screen.queryByRole("progressbar")).toBeNull();
    });
  });

  describe("Group 3: Surface swallowed errors & release inFlightRef in finally", () => {
    it("shows explicit error + Retry instead of empty room when Remote Relay loadRoomMessages fails", async () => {
      const hostKeyPair = generateKeyPair();
      let failMessages = true;

      const webSocketFactory = () => {
        let readyState = 0;
        const responder = new NoiseXKResponder({ staticKeyPair: hostKeyPair });
        let step = 0;
        let serverSend:
          | ReturnType<NoiseXKResponder["readThird"]>["send"]
          | null = null;
        let serverRecv:
          | ReturnType<NoiseXKResponder["readThird"]>["recv"]
          | null = null;
        const heads = new Map<number, RequestHead>();
        const encoder = new TextEncoder();
        const decoder = new TextDecoder("utf-8");

        const socket: BinaryWebSocket = {
          binaryType: "arraybuffer",
          get readyState() {
            return readyState;
          },
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(data) {
            const bytes =
              data instanceof Uint8Array
                ? data.slice()
                : data instanceof ArrayBuffer
                  ? new Uint8Array(data)
                  : new Uint8Array(
                      data.buffer,
                      data.byteOffset,
                      data.byteLength,
                    );
            if (step === 0) {
              responder.readFirst(bytes);
              const second = responder.writeSecond();
              step = 1;
              queueMicrotask(() => {
                socket.onmessage?.({ data: second } as MessageEvent);
              });
              return;
            }
            if (step === 1) {
              const third = responder.readThird(bytes);
              serverRecv = third.recv;
              serverSend = third.send;
              step = 2;
              const welcome = {
                type: "welcome",
                phone_id: "phone_remote_1",
                name: "Demo Host",
                lan: [],
                relays: [
                  {
                    id: "r1",
                    url: "wss://relay.example.test/ws",
                    label: "Relay",
                  },
                ],
              };
              const ct = serverSend.encryptWithAd(
                new Uint8Array(0),
                encoder.encode(JSON.stringify(welcome)),
              );
              queueMicrotask(() => {
                socket.onmessage?.({ data: ct } as MessageEvent);
              });
              return;
            }
            if (!serverRecv || !serverSend) return;
            const plain = serverRecv.decryptWithAd(new Uint8Array(0), bytes);
            const frame = decodeFrame(plain);
            if (frame.streamId === 0) return;
            if (frame.kind === FRAME_TYPES.REQUEST) {
              heads.set(
                frame.streamId,
                JSON.parse(decoder.decode(frame.payload)) as RequestHead,
              );
              return;
            }
            if (frame.kind !== FRAME_TYPES.END) return;
            const head = heads.get(frame.streamId);
            heads.delete(frame.streamId);
            if (!head) return;

            const respond = (status: number, body: unknown) => {
              const headF = encodeFrame(
                FRAME_TYPES.RESPONSE,
                frame.streamId,
                encoder.encode(
                  JSON.stringify({
                    status,
                    headers: { "Content-Type": ["application/json"] },
                  }),
                ),
              );
              const dataF = encodeFrame(
                FRAME_TYPES.DATA,
                frame.streamId,
                encoder.encode(JSON.stringify(body)),
              );
              const endF = encodeFrame(
                FRAME_TYPES.END,
                frame.streamId,
                new Uint8Array(0),
              );
              for (const f of [headF, dataF, endF]) {
                const ct = serverSend!.encryptWithAd(new Uint8Array(0), f);
                queueMicrotask(() => {
                  socket.onmessage?.({ data: ct } as MessageEvent);
                });
              }
            };
            if (head.path === "/v0/tenants") {
              respond(200, { items: [{ id: "t-1", name: "Demo" }] });
            } else if (head.path === "/v0/tenants/t-1/rooms") {
              respond(200, {
                items: [{ id: "r-1", name: "General", latest_room_seq: 1 }],
              });
            } else if (head.path === "/v0/tenants/t-1/inbox/needs-you") {
              respond(200, { decisions: [] });
            } else if (head.path.startsWith("/v0/rooms/r-1/messages")) {
              if (failMessages) {
                respond(500, { error: "db down" });
              } else {
                respond(200, {
                  items: [
                    {
                      id: "m-1",
                      room_id: "r-1",
                      room_seq: 1,
                      raw_message: "Recovered message",
                      author: { display_name: "Sam", kind: "human" },
                    },
                  ],
                });
              }
            }
          },
          close() {
            readyState = 3;
          },
        };
        queueMicrotask(() => {
          readyState = 1;
          socket.onopen?.(new Event("open"));
        });
        return socket;
      };

      const pairUri = formatPairUri({
        hostKey: encodeKey(hostKeyPair.publicKey),
        invite: "tok-123",
        name: "Demo Host",
        relays: [
          { id: "r1", url: "wss://relay.example.test/ws", label: "Relay" },
        ],
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });

      render(
        <RemoteConnectPage
          keepaliveIntervalMs={0}
          pageProtocol="https:"
          webSocketFactory={webSocketFactory}
        />,
      );

      fireEvent.change(screen.getByLabelText("Pairing URI"), {
        target: { value: pairUri },
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Connect Encrypted" }),
      );

      // Failure shows explicit error + Retry instead of falsely showing empty room!
      expect(await screen.findByTestId("remote-messages-error")).toBeVisible();
      expect(screen.queryByText("No messages yet.")).toBeNull();

      failMessages = false;
      fireEvent.click(screen.getByTestId("remote-messages-retry"));
      expect(await screen.findByText("Recovered message")).toBeVisible();
    });

    it("surfaces Airgap toggle error with Retry and releases inFlightRef cleanly in finally", async () => {
      const setEnabledDesktop = vi
        .fn()
        .mockRejectedValueOnce(new Error("Daemon IPC refused"))
        .mockResolvedValueOnce({
          enabled: true,
          blockedCount: 0,
          enforcement: {
            desktop: "active",
            daemon: "active",
            teamhub: "active",
            nodeServices: "active",
          },
        });
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        airgap: {
          getState: vi.fn().mockResolvedValue({
            enabled: false,
            blockedCount: 0,
            enforcement: {
              desktop: "inactive",
              daemon: "inactive",
              teamhub: "inactive",
              nodeServices: "inactive",
            },
          }),
          setEnabled: setEnabledDesktop,
          onState: vi.fn().mockReturnValue(() => undefined),
        },
      };

      const patches: Record<string, unknown>[] = [];
      render(
        <AirgapSyncController
          onPatch={(p) => patches.push(p)}
          tenantId="ten-1"
        />,
      );

      await waitFor(() =>
        expect(patches.some((p) => typeof p.setEnabled === "function")).toBe(
          true,
        ),
      );
      const setEnabledFn = [...patches]
        .reverse()
        .find((p) => typeof p.setEnabled === "function")!.setEnabled as (
        next: boolean,
        source?: string,
      ) => Promise<void>;

      // First call rejects -> error patch emitted & lock released in finally.
      await act(async () => {
        await setEnabledFn(true, "topbar");
      });
      expect(patches.some((p) => p.error === "Daemon IPC refused")).toBe(true);

      // Second call succeeds because inFlightRef was released cleanly!
      await act(async () => {
        await setEnabledFn(true, "topbar");
      });
      expect(setEnabledDesktop).toHaveBeenCalledTimes(2);
      expect(patches.some((p) => p.enabled === true)).toBe(true);

      // AirgapPopover renders the surfaced error and Retry button.
      const setEnabledSpy = vi.fn().mockResolvedValue(undefined);
      render(
        <MemoryRouter>
          <AirgapProvider
            initialState={{
              available: true,
              enabled: false,
              error: "Daemon IPC refused",
              setEnabled: setEnabledSpy,
            }}
          >
            <AirgapPopover
              onClose={vi.fn()}
              popoverId="airgap-test-popover"
              tenantId="ten-1"
            />
          </AirgapProvider>
        </MemoryRouter>,
      );

      expect(screen.getByTestId("airgap-toggle-error")).toHaveTextContent(
        "Daemon IPC refused",
      );
      fireEvent.click(screen.getByTestId("airgap-toggle-retry"));
      expect(setEnabledSpy).toHaveBeenCalledWith(true, "topbar");
    });

    it("surfaces errors visibly across Style Profile, Companion Garden clipboard, LivePanelShareDialog, and Usage Telemetry refresh", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/style-profile", () => {
        throw Object.assign(new Error("profile failed"), { status: 500 });
      });
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}/shares",
        () => {
          throw Object.assign(new Error("shares failed"), { status: 500 });
        },
      );
      let failUsage = false;
      runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => {
        if (failUsage) {
          throw Object.assign(new Error("refresh failed"), { status: 500 });
        }
        return {
          kpi: {
            total_tokens: 1000,
            local_tokens: 400,
            cloud_tokens: 600,
            cache_read_tokens: 200,
            cache_hit_pct: 20,
            estimated_cloud_cost_usd: 0.05,
            local_savings_usd: 0.02,
            total_runs: 2,
            succeeded_runs: 2,
            failed_runs: 0,
            canceled_runs: 0,
            compaction_count: 0,
          },
          daily: [],
          by_failure_code: [],
          by_agent: [],
          by_model: [],
          recent_runs: [],
        };
      });

      const restoreClipboard = mockClipboard(
        vi.fn().mockRejectedValue(new Error("denied")),
      );

      const companionStatus: CompanionStatus = {
        mode: "cloud",
        configured: true,
        authenticated: true,
        vault_unlocked: true,
        air_gapped: false,
        air_gapped_by_env: false,
        sync_enabled: true,
        open_conflict_count: 0,
        gardens: [
          {
            slug: "demo-garden",
            title: "Demo Garden",
            status: "published",
            public_url: "https://garden.example.test/demo",
            local_only: false,
            page_count: 3,
            bundle_sha256: "abcdef123456",
            published_at: "2026-12-25T00:00:00Z",
          },
        ],
      } as unknown as CompanionStatus;

      try {
        render(
          <QueryClientProvider client={makeQueryClient()}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <AirgapProvider>
                <MemoryRouter>
                  <PersonalStyleProfileCard tenantId="ten-1" />
                  <CompanionGardenSection
                    expert
                    status={companionStatus}
                    tenantId="ten-1"
                  />
                  <LivePanelShareDialog
                    onClose={vi.fn()}
                    open
                    tenantId="ten-1"
                    widget={{
                      id: "w-1",
                      tenant_id: "ten-1",
                      owner_actor_id: "user-1",
                      source_room_id: "room-1",
                      source_message_id: "msg-1",
                      title: "Metrics Panel",
                      size_preset: "medium",
                      html_fragment: "<p>hi</p>",
                      summary_json: {},
                      desktop_pinned: false,
                      dock_home: false,
                      dock_sidebar: false,
                      created_at: "2026-12-25T00:00:00Z",
                      updated_at: "2026-12-25T00:00:00Z",
                    }}
                  />
                  <UsageTelemetryView tenantId="ten-1" />
                </MemoryRouter>
              </AirgapProvider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        // Style Profile load error surfaced with Retry.
        expect(
          await screen.findByTestId("personal-style-profile-error"),
        ).toBeVisible();

        // LivePanelShareDialog load error surfaced with Retry.
        expect(
          await screen.findByTestId("live-panel-shares-load-error"),
        ).toBeVisible();

        // Companion Garden copy link failure surfaces visible error banner.
        fireEvent.click(screen.getByRole("button", { name: "Copy URL" }));
        expect(
          await screen.findByText(
            "Could not copy to clipboard. Copy the value manually.",
          ),
        ).toBeVisible();

        // Usage Telemetry background refresh error surfaces inline banner with Retry.
        await screen.findByTestId("usage-kpi-ribbon");
        failUsage = true;
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        expect(await screen.findByTestId("usage-refresh-error")).toBeVisible();
      } finally {
        restoreClipboard();
      }
    });
  });
});
