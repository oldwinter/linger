import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import { test } from "./fixtures.ts";
import {
  MOCK_RESEARCH_DM_ROOM_ID,
  MOCK_TENANT_ID,
} from "./support/mock-teamhub.ts";

describe(
  "briefing and live studio journeys",
  { tags: ["briefing", "studio"] },
  () => {
    test("redirects legacy voice-companion route, generates a script-only briefing, and handles Barge-In", async ({
      app,
      browser,
      screen,
    }) => {
      // Legacy URL redirects to /briefing while preserving query parameters.
      await app.open(
        `/t/${MOCK_TENANT_ID}/settings/voice-companion?tab=bot-fm`,
      );
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/briefing\\?tab=bot-fm$`),
      );
      await expect(
        browser.locator('[data-voice-companion-section="bot-fm-controls"]'),
      ).toBeVisible();

      // Return to Commute Briefing tab and confirm header privacy badge + context counts.
      await screen.getByRole("tab", "Commute Briefing").tap();
      await expect(screen.getByTestId("briefing-route-main")).toBeVisible();
      await expect(
        screen.getByTestId("local-only-privacy-badge"),
      ).toBeVisible();
      await expect(
        screen.getByText("100% Local Audio — Zero Cloud Upload"),
      ).toBeVisible();
      await expect(screen.getByTestId("briefing-context-counts")).toBeVisible();

      // Live Meeting Coach stays hidden until toggled inline in the Briefing header.
      await expect(
        screen.getByRole("complementary", "Live Meeting Coach"),
      ).toBeHidden();

      // Generate a script_only briefing and verify synchronized transcript + audio node.
      await screen.getByRole("button", "Generate briefing").tap();
      await expect(
        screen.getByRole("region", "Synchronized Transcript"),
      ).toBeVisible();
      await expect(
        screen.getByTestId("briefing-script-only-notice"),
      ).toBeVisible();
      const hasAudioNode = await browser.evaluate(
        () =>
          document.querySelector(
            'audio[data-testid="briefing-chapter-audio"]',
          ) !== null,
      );
      expect(hasAudioNode).toBe(true);

      // Send a keyboard Barge-In request to Another Me and verify the handoff receipt.
      await screen.getByRole("button", "Interrupt & Ask Another Me").tap();
      const bargeInPanel = screen.getByTestId("barge-in-handoff-panel");
      await expect(bargeInPanel).toBeVisible();
      await bargeInPanel
        .getByLabel("Ask Another Me")
        .fill("Summarize release blockers");
      await bargeInPanel.getByRole("button", "Send to Another Me").tap();
      await expect(screen.getByTestId("barge-in-receipt-card")).toBeVisible();
    });

    test("mounts persistent BotFmMiniBar across route navigation until paused and hidden", async ({
      app,
      browser,
      screen,
    }) => {
      await app.open(`/t/${MOCK_TENANT_ID}/briefing?tab=bot-fm`);
      await expect(
        browser.locator('[data-voice-companion-section="bot-fm-controls"]'),
      ).toBeVisible();

      // Before starting, configured tracks show "Enabled" (not "On air").
      await expect(screen.getByRole("button", "Ambient bed")).toHaveText(
        /Enabled/,
      );
      await expect(screen.getByRole("button", "Status earcons")).toHaveText(
        /Enabled/,
      );

      await screen.getByRole("button", "Start Bot FM").tap();
      const miniBar = screen.getByTestId("bot-fm-mini-bar");
      await expect(miniBar).toBeVisible();

      // Navigate away to Messages and verify BotFmMiniBar stays mounted.
      await screen.getByRole("link", "Messages").tap();
      await expect(browser).toHaveURL(
        new RegExp(`/t/${MOCK_TENANT_ID}/rooms/`),
      );
      await expect(miniBar).toBeVisible();
      await expect(miniBar.getByRole("link", "Open full view")).toBeVisible();

      // Pause and hide the mini-bar cleanly.
      const pauseButton = miniBar.getByRole("button", "Pause Bot FM");
      if (await pauseButton.isVisible()) {
        await pauseButton.tap();
      }
      await miniBar.getByRole("button", "Hide Bot FM bar").tap();
      await expect(miniBar).toBeHidden();
    });

    test("enforces fail-closed high-risk approval guard and Supervisor Whip cooldown in Live Studio", async ({
      app,
      authenticatedTeamhub,
      browser,
      screen,
    }) => {
      await app.open(`/t/${MOCK_TENANT_ID}/studio`);
      await expect(screen.getByTestId("live-studio-page")).toBeVisible();
      const floor = screen.getByTestId("live-studio-floor");
      await expect(floor).toBeVisible();
      await expect(floor).toHaveAttribute("data-lighting", "day");
      await expect(floor).toHaveAttribute("data-whip-mode", "false");

      // Clicking the high-risk needs_you desk opens the approval drawer WITHOUT an Approve button.
      await screen.getByTestId("studio-desk-actor-linger").tap();
      const drawer = screen.getByTestId("live-studio-approval-drawer");
      await expect(drawer).toBeVisible();
      await expect(drawer.getByTestId("high-risk-review-guard")).toBeVisible();
      await expect(drawer.getByRole("button", "Approve")).toBeHidden();
      await drawer.getByRole("button", "Close panel").tap();
      await expect(drawer).toBeHidden();

      // Enter Supervisor Whip mode and crack the idle desk twice (second crack stacks Turbo x2 without duplicate message).
      await screen.getByTestId("studio-whip-mode-toggle").tap();
      await expect(floor).toHaveAttribute("data-whip-mode", "true");
      await expect(screen.getByTestId("studio-whip-mode-hint")).toBeVisible();

      const idleDesk = screen.getByTestId("studio-desk-actor-research");
      await idleDesk.tap();
      await expect(screen.getByTestId("studio-overdrive-badge")).toBeVisible();
      await expect(screen.getByTestId("studio-whip-delivery-badge")).toHaveText(
        "Woken up",
      );

      await idleDesk.tap();
      await expect(screen.getByTestId("studio-overdrive-badge")).toHaveText(
        /Turbo\s*[×x]2/,
      );
      expect(
        authenticatedTeamhub.requestsTo(
          "POST",
          new RegExp(`^/v0/rooms/${MOCK_RESEARCH_DM_ROOM_ID}/messages$`),
        ).length,
      ).toBe(1);

      // Escape exits Whip mode cleanly.
      await browser.keyboard.press("Escape");
      await expect(floor).toHaveAttribute("data-whip-mode", "false");
    });

    test("guards timelapse unredaction, previews sample layout, and respects reduced motion", async ({
      app,
      browser,
      screen,
    }) => {
      await app.open(`/t/${MOCK_TENANT_ID}/studio`);
      const panel = screen.getByTestId("studio-timelapse-panel");
      await panel.scrollIntoView();
      await expect(panel).toBeVisible();

      // Redaction starts enabled and requires two-step confirmation before disabling.
      const redactCheckbox = screen.getByTestId("timelapse-redact-checkbox");
      await expect(redactCheckbox).toBeChecked();
      await redactCheckbox.tap();

      const warning = screen.getByTestId("timelapse-unredact-warning");
      await expect(warning).toBeVisible();
      await expect(redactCheckbox).toBeChecked();
      await warning.getByRole("button", "Keep hidden").tap();
      await expect(warning).toBeHidden();
      await expect(redactCheckbox).toBeChecked();

      // Preview sample layout on an empty overnight window and toggle 16:9 <-> 9:16.
      await panel.getByRole("button", "Preview sample layout").tap();
      const canvas = screen.getByTestId("timelapse-canvas");
      await expect(canvas).toBeVisible();
      await expect(canvas).toHaveAttribute("data-aspect-ratio", "16:9");
      await expect(canvas).toHaveAttribute("data-redacted", "true");

      await screen.getByTestId("aspect-ratio-9-16").tap();
      await expect(canvas).toHaveAttribute("data-aspect-ratio", "9:16");
      await screen.getByTestId("aspect-ratio-16-9").tap();
      await expect(canvas).toHaveAttribute("data-aspect-ratio", "16:9");

      // Under prefers-reduced-motion: reduce, animated replay and soundscape are disabled.
      await browser.emulateMedia({ reducedMotion: "reduce" });
      await browser.reload();
      await screen.getByTestId("studio-timelapse-panel").scrollIntoView();
      await screen
        .getByTestId("studio-timelapse-panel")
        .getByRole("button", "Preview sample layout")
        .tap();
      await expect(screen.getByRole("button", "Play replay")).toBeDisabled();
      await expect(screen.getByTestId("timelapse-sound-toggle")).toBeDisabled();
    });
  },
);
