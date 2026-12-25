import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { DesktopPowerAwakeIndicator } from "@/features/local-computer/desktop-power-awake-indicator";
import { ReplyTelemetryFooter } from "@/features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-footer";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountProfileHero } from "./account-profile-hero";

vi.mock("@/features/local-computer/use-desktop-power-awake", () => ({
  useDesktopPowerAwake: () => ({
    available: true,
    blockingSessionSeq: 1,
    saving: false,
    setTemporaryPause: vi.fn(),
    state: {
      blockingMode: "prevent-app-suspension",
      effectiveState: "blocking",
    },
  }),
}));

describe("Mobile 390px touch-reachable controls and viewport-clamped popovers", () => {
  it("renders an explicit accessible Edit button beside the profile name without data-voice-risk='never'", () => {
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AccountProfileHero
              account={{
                avatar_image: "",
                background_image: "",
                bio: "",
                bio_user_managed: false,
                email: "alice@example.invalid",
                name: "Alice Chen",
                name_user_managed: false,
                organization: "",
                organization_user_managed: false,
              }}
              client={runtime.client}
              onChangeAccountClick={vi.fn()}
              onChangePasswordClick={vi.fn()}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editButton = screen.getByTestId("account-profile-edit-name-button");
    expect(editButton).toHaveAttribute("aria-label", "Edit name");
    expect(editButton).toHaveClass("min-h-8", "min-w-8");
    expect(editButton).not.toHaveAttribute("data-voice-risk");

    fireEvent.click(editButton);
    const input = screen.getByRole("textbox", { name: "Display name" });
    expect(input).toHaveValue("Alice Chen");
  });

  it("clamps DesktopPowerAwakeIndicator popover width inside narrow viewports", () => {
    render(
      <MemoryRouter>
        <DesktopPowerAwakeIndicator tenantId="tenant-northstar" />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("power-awake-status-trigger"));
    const popover = screen.getByTestId("power-awake-popover");
    expect(popover).toHaveClass("max-w-[calc(100vw-2rem)]");
  });

  it("reveals hover-only ReplyTelemetryFooter on touch devices with >= 32px hit targets", () => {
    const message: TeamHubMessage = {
      attachments: [],
      author: {
        display_name: "Helper",
        id: "agent-1",
        kind: "agent",
        tenant_id: "tenant-1",
      },
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-touch-1",
      message_kind: "conversation",
      raw_message: "Telemetry test",
      room_id: "room-1",
      segments: [{ content: "Telemetry test", type: "text" }],
      tenant_id: "tenant-1",
    };

    render(
      <ReplyTelemetryFooter
        message={message}
        telemetry={{
          duration_ms: 1200,
          final: true,
          model: "gpt-5.4",
          output_tokens: 120,
          total_tokens: 420,
        }}
        visibility="hover"
      />,
    );

    const footer = screen.getByTestId("reply-telemetry-footer");
    expect(footer).toHaveClass(
      "[@media(hover:none)]:opacity-100",
      "focus-within:opacity-100",
    );
    const trigger = screen.getByTestId("reply-telemetry-trigger");
    expect(trigger).toHaveClass("min-h-8", "min-w-8");
  });

  it("keeps hover-only refresh and process-tree row controls touch-reachable with >= 32px hit targets", () => {
    const settingsDir = path.dirname(fileURLToPath(import.meta.url));
    const featuresDir = path.resolve(settingsDir, "..");

    const wikiHome = readFileSync(
      path.join(featuresDir, "wiki/wiki-home-page.tsx"),
      "utf8",
    );
    expect(wikiHome).toContain("[@media(hover:none)]:opacity-100");
    expect(wikiHome).toContain("focus-within:opacity-100");
    expect(wikiHome).toContain("size-8 min-h-8 min-w-8");

    const processTree = readFileSync(
      path.join(featuresDir, "resource-manager/expert-process-tree.tsx"),
      "utf8",
    );
    expect(processTree).toContain("[@media(hover:none)]:opacity-100");
    expect(processTree).toContain("[@media(hover:none)]:pointer-events-auto");
    expect(processTree).toContain("focus-within:opacity-100");
    expect(processTree).toContain("min-h-8 min-w-8");
  });
});
