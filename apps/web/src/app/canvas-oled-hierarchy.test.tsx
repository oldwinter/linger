import { readFileSync } from "node:fs";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { AboutDirectoriesSection } from "@/features/settings/about-data-migration-row";
import { BrowserPreferencesSettings } from "@/features/settings/browser-preferences-settings";
import { DesktopNotificationsSettings } from "@/features/settings/desktop-notifications-settings";
import { DesktopUpdatesSettings } from "@/features/settings/desktop-updates-settings";
import { PointChatSettingsCard } from "@/features/settings/point-chat-settings-card";
import { PersonalStyleProfileCard } from "@/features/style-profile/personal-style-profile-card";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

const webSrcRoot = path.resolve(import.meta.dirname, "..");

function readSource(relPath: string): string {
  return readFileSync(path.join(webSrcRoot, relPath), "utf8");
}

describe("canvas-vs-card & Pure Black OLED surface hierarchy", () => {
  it("keeps L0 page canvases on bg-app-canvas across standalone and shared shells", () => {
    const requiredCanvasFiles = [
      "features/library/library-subpage-shell.tsx",
      "features/library/library-documents-page.tsx",
      "features/library/library-loading-skeletons.tsx",
      "features/library/guides/library-guide-page.tsx",
      "features/settings/settings-page.tsx",
      "features/personal-pulse/goals-page.tsx",
      "features/personal-pulse/ideas-page.tsx",
      "features/personal-pulse/moments-page.tsx",
      "features/memory/day-review-page.tsx",
      "features/memory/day-shape-page.tsx",
      "features/memory/up-next-page.tsx",
      "features/memory/week-memory-page.tsx",
      "features/memory/wiki-graph-page.tsx",
      "features/memory/meeting-page.tsx",
      "features/work-items/work-items-page.tsx",
      "features/work-items/work-item-pair-page.tsx",
      "features/work-items/work-item-story-page.tsx",
      "features/jump/jump-page.tsx",
      "features/life-alchemy/life-alchemy-page.tsx",
      "features/wiki/wiki-collection-page.tsx",
      "features/wiki-garden-share/shared-wiki-garden-page.tsx",
      "features/pinned-widgets/shared-live-panel-page.tsx",
      "features/rooms/sharing/shared-room-history-page.tsx",
    ];

    for (const relPath of requiredCanvasFiles) {
      const content = readSource(relPath);
      expect(content, `${relPath} should render on bg-app-canvas`).toContain(
        "bg-app-canvas",
      );
      expect(
        content,
        `${relPath} should not host <main> on flat bg-app-surface`,
      ).not.toMatch(/<main\b[^>]*\bbg-app-surface\b/u);
    }
  });

  it("renders Settings section cards on elevated L1 bg-card rather than sunken bg-background", () => {
    const runtime = createTestTeamHubRuntime();
    const router = createMemoryRouter(
      [
        {
          element: (
            <div>
              <BrowserPreferencesSettings actors={undefined} />
              <DesktopUpdatesSettings />
              <DesktopNotificationsSettings />
              <AboutDirectoriesSection
                copiedKey={null}
                headingId="about-paths"
                onCopyPath={vi.fn()}
                onRevealPath={vi.fn()}
                pathError={null}
                pathRows={[]}
              />
              <PointChatSettingsCard />
            </div>
          ),
          path: "/t/:tenantId/settings",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/settings"] },
    );

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const sections = document.querySelectorAll("section");
    expect(sections.length).toBeGreaterThanOrEqual(3);
    for (const section of sections) {
      expect(section).toHaveClass("rounded-2xl", "bg-card", "shadow-outline");
      expect(section).not.toHaveClass("bg-background");
    }

    for (const relPath of [
      "features/settings/browser-preferences-settings.tsx",
      "features/settings/desktop-updates-settings.tsx",
      "features/settings/desktop-notifications-settings.tsx",
      "features/settings/about-data-migration-row.tsx",
      "features/settings/point-chat-settings-card.tsx",
      "features/settings/about-settings-page.tsx",
      "features/settings/shortcuts-settings-page.tsx",
      "features/settings/my-rules-page.tsx",
      "features/settings/desktop-mobile-companion-section.tsx",
    ]) {
      const content = readSource(relPath);
      expect(
        content,
        `${relPath} should not use sunken rounded-2xl bg-background cards`,
      ).not.toMatch(/rounded-2xl[^"']*bg-background/u);
    }
  });

  it("renders PersonalStyleProfileCard with rounded-2xl bg-card elevation and an h2 heading", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/style-profile", () => ({
      exists: false,
      markdown: "",
    }));

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <PersonalStyleProfileCard tenantId="tenant-northstar" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const card = screen.getByTestId("personal-style-profile-card");
    expect(card).toHaveClass(
      "rounded-2xl",
      "border-border/70",
      "bg-card",
      "shadow-outline",
    );
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: /personal writing style/i,
      }),
    ).toBeVisible();
  });
});
