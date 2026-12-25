import { readFileSync } from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppLogo } from "@/features/apps/app-logo";
import { CrewAnalysisProgressCard } from "@/features/crew/crew-analysis-progress";
import { LIVE_CENTER_LIVE_DOT } from "@/features/rooms/action-center/live-center-ui";
import { listRoomDocumentParticipants } from "@/features/rooms/documents/room-document-presence-model";

const webSrcRoot = path.resolve(import.meta.dirname, "..");

function readSource(relPath: string): string {
  return readFileSync(path.join(webSrcRoot, relPath), "utf8");
}

describe("UX Wave 3B motion, Town semantic tokens, emoji, and tabular-nums invariants", () => {
  it("keeps all 6 swept status-dot files free of animate-pulse while preserving legitimate REC indicator", () => {
    const sweptFiles = [
      "features/rooms/primary-navigation/ambient-status-bar.tsx",
      "features/rooms/action-center/live-center-ui.ts",
      "features/rooms/action-center/live-center-rows.tsx",
      "features/crew/crew-analysis-progress.tsx",
      "features/crew/crew-background-pill.tsx",
      "features/settings/point-chat-settings-page.tsx",
    ] as const;

    for (const file of sweptFiles) {
      const content = readSource(file);
      expect(
        content,
        `${file} must not regress animate-pulse on status indicators`,
      ).not.toContain("animate-pulse");
    }

    expect(LIVE_CENTER_LIVE_DOT).not.toContain("animate-pulse");
    expect(LIVE_CENTER_LIVE_DOT).toContain("bg-app-success");

    // Render CrewAnalysisProgressCard and assert calm status dot with zero animate-pulse.
    const { container } = render(
      <CrewAnalysisProgressCard
        job={{
          evidence_count: 5,
          helper_count: 2,
          job_id: "job_calm_1",
          stage: "analyzing_model",
          started_at: new Date().toISOString(),
          status: "running",
          template_lens: "auto",
          updated_at: new Date().toISOString(),
        }}
      />,
    );
    expect(
      container.querySelector("[data-calm-status='running']"),
    ).not.toBeNull();
    expect(container.innerHTML).not.toContain("animate-pulse");

    // Legitimate active hardware recording indicator remains intact.
    const teachStudio = readSource("features/teach-task/teach-task-studio.tsx");
    expect(teachStudio).toContain("animate-pulse");
  });

  it("keeps Evolution Atlas, Decision Secure Form, Debug Drawer, and Crew Dialog on Town semantic tokens without double borders", () => {
    const theater = readSource(
      "features/evolution-atlas/atlas-release-theater-modal.tsx",
    );
    expect(theater).not.toMatch(
      /\b(?:bg|text|border)-(?:zinc|emerald|amber|red|white)\b|border-white\/|bg-white\/|text-white\b|#(FF6363|F59E0B|8E929B|34D399)\b/u,
    );
    expect(theater).toContain("bg-card");
    expect(theater).toContain("bg-app-surface-soft");
    expect(theater).toContain("text-foreground");
    expect(theater).toContain("var(--app-status-success-text)");

    const specimenDrawer = readSource(
      "features/evolution-atlas/evolution-specimen-drawer.tsx",
    );
    expect(specimenDrawer).not.toContain("bg-amber-500");
    expect(specimenDrawer).toContain("bg-app-warning");

    const genesisStrip = readSource(
      "features/evolution-atlas/evolution-genesis-strip.tsx",
    );
    expect(genesisStrip).not.toMatch(/#(?:34D399|F59E0B)\b/iu);
    expect(genesisStrip).toContain("var(--app-status-success-text)");
    expect(genesisStrip).toContain("var(--app-status-warning-text)");

    const secureForm = readSource(
      "features/rooms/cards/decision-secure-form-view.tsx",
    );
    expect(secureForm).not.toMatch(/\b(?:bg|text|border)-emerald-/u);
    expect(secureForm).toContain("bg-(--app-status-success-surface)");
    expect(secureForm).toContain("border-(--app-status-success-border)");
    expect(secureForm).toContain("text-(--app-status-success-text)");

    const debugDrawer = readSource(
      "features/developer-mode/debug-panel/debug-panel-drawer.tsx",
    );
    expect(debugDrawer).not.toContain("bg-black/35");
    expect(debugDrawer).toContain("bg-(--app-overlay)");

    const crewDialog = readSource("features/crew/crew-organizer-dialog.tsx");
    expect(crewDialog).not.toMatch(
      /data-testid="crew-(?:analyzing|preview)-footer"[\s\S]{0,120}border-t/u,
    );
    expect(crewDialog).not.toMatch(
      /border-t[^"]*"\s*\n\s*data-testid="crew-(?:analyzing|preview)-footer"/u,
    );
  });

  it("renders intact non-BMP and ZWJ emojis in AppLogo monogram and document presence initials", () => {
    render(<AppLogo name="👨‍👩‍👧‍👦 Family App" />);
    expect(screen.getByText("👨‍👩‍👧‍👦")).toBeInTheDocument();

    const awareness = {
      clientID: 1,
      getStates: () =>
        new Map<number, Record<string, unknown>>([
          [
            2,
            {
              user: {
                actorId: "actor-2",
                color: "#4e9ba2",
                name: "🚀 Rocket 🛡️ Guard",
              },
            },
          ],
        ]),
    };
    const participants = listRoomDocumentParticipants({
      awareness: awareness as never,
      currentActor: {
        color: "#698cc7",
        displayName: "👨‍👩‍👧‍👦 Crew Lead",
        id: "actor-1",
      },
      members: undefined,
    });
    expect(participants[0]?.initials).toBe("👨‍👩‍👧‍👦C");
    expect(participants[1]?.initials).toBe("🚀R");
  });

  it("applies tabular-nums across all updated counter and timer components", () => {
    const tabularTargets = [
      "app/unreachable-surface.tsx",
      "features/developer-mode/trace/trace-inspector-view.tsx",
      "features/rooms/action-center/handoff-brief-panel.tsx",
      "features/rooms/chat/model-recovery-lingerx/local-queue-bar.tsx",
      "features/rooms/chat/message-pins/pinned-messages-control.tsx",
      "features/rooms/members/agent-memory-panel.tsx",
      "features/agents/batch-rows/batch-results.tsx",
      "features/work-items/work-item-acceptance-review.tsx",
      "features/autoreview/autoreview-console-section.tsx",
      "features/look-around/agent-look-around-section.tsx",
      "features/skills/rehearsal/skill-rehearsal.tsx",
      "features/local-vaults/local-vaults-panel.tsx",
      "features/local-vaults/local-vault-search-box.tsx",
      "features/vault-recovery/vault-recovery-page.tsx",
      "features/vault-recovery/recovery-timeline-panel.tsx",
    ] as const;

    for (const file of tabularTargets) {
      expect(
        readSource(file),
        `${file} must keep tabular-nums on numeric counters/timers`,
      ).toContain("tabular-nums");
    }
  });
});
