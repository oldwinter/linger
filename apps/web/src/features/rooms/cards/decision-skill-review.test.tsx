import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/i18n/language";

import { RoomMessageCard } from "./room-message-card";
import type { DecisionMessageCard } from "./room-message-card-contract";

const sponsor = {
  display_name: "Alice",
  id: "actor_alice",
  kind: "human" as const,
};
const agent = {
  display_name: "Nova",
  id: "actor_nova",
  kind: "agent" as const,
};

function makeSkillCard(
  overrides: Partial<
    NonNullable<
      NonNullable<DecisionMessageCard["agent_change"]>["skill_review"]
    >
  > = {},
  action: "skill_install" | "skill_publish" = "skill_install",
): DecisionMessageCard {
  return {
    agent_change: {
      action,
      agent_name: "Nova",
      changes: [],
      skill_review: {
        action: action === "skill_install" ? "install" : "publish",
        allowed_tools: ["Read", "Bash(git status)", "mcp__computer__*"],
        allowed_tools_status: "elevated",
        description: "Automates release verification checks.",
        elevated_tools: ["Bash(git status)", "mcp__computer__*"],
        file_count: 4,
        manifest_version: "1.2.0",
        package_sha256: "a".repeat(64),
        skill_name: "release-verifier",
        source: "https://github.com/acme/skills/release-verifier",
        ...overrides,
      },
    },
    card_type: "personal_notice",
    decision_id: "decision_skill_1",
    decision_owner: sponsor,
    expires_at: new Date(Date.now() + 23 * 3600_000).toISOString(),
    intent: "decision_requested",
    kind: "agent_change",
    requester: agent,
    status: "pending",
    title: "Install Skill \u201crelease-verifier\u201d",
    version: 1,
  };
}

describe("Skill publish and install confirmation card", () => {
  afterEach(async () => {
    cleanup();
    await setLanguage("en");
  });

  it("renders install review details with elevated allowed-tools warning and dispatches approve/deny", async () => {
    const onDecision = vi.fn();
    render(
      <RoomMessageCard
        card={makeSkillCard()}
        currentActorId={sponsor.id}
        messageId="msg_skill_1"
        onDecision={onDecision}
        roomId="room_1"
        tenantId="tenant_acme"
      />,
    );

    expect(
      await screen.findByTestId("skill-confirm-review-summary"),
    ).toBeTruthy();
    expect(screen.getByTestId("skill-confirm-action-badge").textContent).toBe(
      "Install skill",
    );
    expect(screen.getByTestId("skill-confirm-name").textContent).toContain(
      "release-verifier",
    );
    expect(screen.getByTestId("skill-confirm-source").textContent).toBe(
      "https://github.com/acme/skills/release-verifier",
    );
    const toolsSection = screen.getByTestId("skill-confirm-allowed-tools");
    expect(toolsSection.textContent).toContain(
      "Includes elevated or unbounded tools",
    );
    expect(toolsSection.textContent).toContain("Bash(git status)");
    expect(toolsSection.textContent).toContain("mcp__computer__*");

    fireEvent.click(screen.getByRole("button", { name: "Approve & install" }));
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "approve",
        expectedVersion: 1,
        requestId: "decision_skill_1",
      }),
    );
  });

  it("explicitly calls out empty allowed-tools on publish review in zh-CN", async () => {
    await setLanguage("zh-CN");
    const onDecision = vi.fn();
    render(
      <RoomMessageCard
        card={makeSkillCard(
          {
            action: "publish",
            allowed_tools: [],
            allowed_tools_status: "empty",
            elevated_tools: undefined,
            source: "local-folder",
          },
          "skill_publish",
        )}
        currentActorId={sponsor.id}
        messageId="msg_skill_2"
        onDecision={onDecision}
        roomId="room_1"
        tenantId="tenant_acme"
      />,
    );

    expect(
      await screen.findByTestId("skill-confirm-allowed-tools-empty"),
    ).toBeTruthy();
    expect(screen.getByTestId("skill-confirm-action-badge").textContent).toBe(
      "\u53d1\u5e03\u6280\u80fd",
    );
    expect(
      screen.getByTestId("skill-confirm-allowed-tools-empty").textContent,
    ).toContain("\u672a\u58f0\u660e");

    fireEvent.click(
      screen.getByRole("button", { name: "\u62d2\u7edd\u53d1\u5e03" }),
    );
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "deny",
        expectedVersion: 1,
        requestId: "decision_skill_1",
      }),
    );
  });

  it("degrades cleanly in StrictMode when Go serializes allowed_tools or package_sha256 as null", async () => {
    const onDecision = vi.fn();
    render(
      <StrictMode>
        <RoomMessageCard
          card={makeSkillCard({
            allowed_tools: null as unknown as string[],
            allowed_tools_status: "scoped" as unknown as "declared",
            elevated_tools: null as unknown as string[],
            package_sha256: null as unknown as string,
          })}
          currentActorId={sponsor.id}
          messageId="msg_skill_null_1"
          onDecision={onDecision}
          roomId="room_1"
          tenantId="tenant_acme"
        />
      </StrictMode>,
    );

    expect(
      await screen.findByTestId("skill-confirm-review-summary"),
    ).toBeTruthy();
    expect(
      screen.getByTestId("skill-confirm-allowed-tools-status"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Package details/i }));
    expect(screen.getByTestId("skill-confirm-digest").textContent).toBe("—");
  });

  it("filters null entries in allowed_tools and handles undefined package_sha256 in StrictMode", async () => {
    render(
      <StrictMode>
        <RoomMessageCard
          card={makeSkillCard({
            allowed_tools: ["Read", null, "", "Glob"] as unknown as string[],
            allowed_tools_status: "declared",
            package_sha256: undefined as unknown as string,
          })}
          currentActorId={sponsor.id}
          messageId="msg_skill_null_2"
          onDecision={vi.fn()}
          roomId="room_1"
          tenantId="tenant_acme"
        />
      </StrictMode>,
    );

    const toolsSection = await screen.findByTestId(
      "skill-confirm-allowed-tools",
    );
    expect(toolsSection.textContent).toContain("Read");
    expect(toolsSection.textContent).toContain("Glob");
    expect(toolsSection.querySelectorAll("li")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: /Package details/i }));
    expect(screen.getByTestId("skill-confirm-digest").textContent).toBe("—");
  });
});
