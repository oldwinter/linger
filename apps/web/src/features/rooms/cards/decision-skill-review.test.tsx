import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/i18n/language";

import { ApprovalUxCardProvider } from "./approval-ux-lingerx/approval-ux-card-context";
import {
  getActiveApprovalCard,
  makeApprovalUxScopeKey,
  registerApprovalUxHost,
  resetApprovalUxStoreForTest,
} from "./approval-ux-lingerx/approval-ux-store";
import { isSkillReviewConsistentForApproval } from "./decision-skill-review-validation";
import { SkillReviewDecision } from "./decision-skill-review-view";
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
    resetApprovalUxStoreForTest();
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

  it("degrades cleanly in StrictMode when Go serializes allowed_tools or package_sha256 as null and blocks approval", async () => {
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
      screen.getByTestId("skill-confirm-allowed-tools-status").textContent,
    ).toContain("incomplete or inconsistent");
    expect(
      screen.getByTestId("skill-confirm-incomplete-warning"),
    ).toHaveAttribute("role", "alert");
    expect(
      screen.getByRole("button", { name: "Approve & install" }),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /Package details/i }));
    expect(screen.getByTestId("skill-confirm-digest").textContent).toBe("—");

    // Deny remains clickable even when approval is blocked.
    fireEvent.click(screen.getByRole("button", { name: "Don't install" }));
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "deny",
        expectedVersion: 1,
        requestId: "decision_skill_1",
      }),
    );
  });

  it("blocks approval and avoids misleading wording on action: null, missing status, elevated_tools, null file_count, and invalid SHA-256 in StrictMode", async () => {
    const onDecision = vi.fn();
    render(
      <StrictMode>
        <RoomMessageCard
          card={makeSkillCard(
            {
              action: null as unknown as "install",
              allowed_tools: null as unknown as string[],
              allowed_tools_status: undefined as unknown as "declared",
              elevated_tools: ["Bash"],
              file_count: null as unknown as number,
              package_sha256: "not-a-sha",
            },
            "skill_install",
          )}
          currentActorId={sponsor.id}
          messageId="msg_skill_inconsistent_1"
          onDecision={onDecision}
          roomId="room_1"
          tenantId="tenant_acme"
        />
      </StrictMode>,
    );

    expect(
      await screen.findByTestId("skill-confirm-review-summary"),
    ).toBeTruthy();
    // Never defaults null action to Publish wording on an install decision.
    expect(screen.getByTestId("skill-confirm-action-badge").textContent).toBe(
      "Install skill",
    );
    expect(
      screen.queryByRole("button", { name: "Approve & publish" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Approve & install" }),
    ).toBeDisabled();

    // Never renders reassuring scoped-tools assurance; displays elevated tool visibly.
    const toolsSection = screen.getByTestId("skill-confirm-allowed-tools");
    expect(toolsSection.textContent).not.toContain(
      "Scoped pre-allowed tools declared",
    );
    expect(toolsSection.textContent).toContain("incomplete or inconsistent");
    expect(toolsSection.textContent).toContain("Bash");

    fireEvent.click(screen.getByRole("button", { name: /Package details/i }));
    expect(screen.getByTestId("skill-confirm-files").textContent).toBe("—");
    expect(screen.getByTestId("skill-confirm-digest").textContent).toBe("—");

    // Clicking disabled Approve does not dispatch; Deny still works.
    fireEvent.click(screen.getByRole("button", { name: "Approve & install" }));
    expect(onDecision).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Don't install" }));
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "deny" }),
    );
  });

  it("validates consistency rules for action mismatch, negative/missing file_count, malformed allowed_tools, and invalid digests", () => {
    const validReview = makeSkillCard({
      allowed_tools: ["Read", "Glob"],
      allowed_tools_status: "declared",
      elevated_tools: [],
      file_count: 3,
      package_sha256: "b".repeat(64),
    }).agent_change!.skill_review!;

    expect(
      isSkillReviewConsistentForApproval(validReview, "skill_install"),
    ).toBe(true);
    // Parent action mismatch blocks approval.
    expect(
      isSkillReviewConsistentForApproval(validReview, "skill_publish"),
    ).toBe(false);
    // Null action blocks approval.
    expect(
      isSkillReviewConsistentForApproval(
        { ...validReview, action: null as unknown as "install" },
        "skill_install",
      ),
    ).toBe(false);
    // Malformed entries in allowed_tools block approval.
    expect(
      isSkillReviewConsistentForApproval(
        {
          ...validReview,
          allowed_tools: ["Read", null as unknown as string],
        },
        "skill_install",
      ),
    ).toBe(false);
    // Negative or undefined file_count blocks approval.
    expect(
      isSkillReviewConsistentForApproval(
        { ...validReview, file_count: -1 },
        "skill_install",
      ),
    ).toBe(false);
    expect(
      isSkillReviewConsistentForApproval(
        { ...validReview, file_count: undefined as unknown as number },
        "skill_install",
      ),
    ).toBe(false);
    // Short / non-hex package_sha256 blocks approval.
    expect(
      isSkillReviewConsistentForApproval(
        { ...validReview, package_sha256: "abc123" },
        "skill_install",
      ),
    ).toBe(false);
    expect(
      isSkillReviewConsistentForApproval(
        { ...validReview, package_sha256: "z".repeat(64) },
        "skill_install",
      ),
    ).toBe(false);
  });

  it("blocks approval on click and registered keyboard shortcut for malformed containers, disjoint lists, unknown parent action, and padded SHA-256 while keeping decline enabled", async () => {
    const validBase = {
      action: "install" as const,
      allowed_tools: ["Read"],
      allowed_tools_status: "declared" as const,
      description: "Automates release verification checks.",
      elevated_tools: [] as string[],
      file_count: 4,
      manifest_version: "1.2.0",
      package_sha256: "a".repeat(64),
      skill_name: "release-verifier",
      source: "https://github.com/acme/skills/release-verifier",
    };

    const negativeCases: ReadonlyArray<{
      readonly directView?: boolean;
      readonly label: string;
      readonly parentAction: string;
      readonly review: Record<string, unknown>;
      readonly expectedApproveName: string;
      readonly expectedDenyName: string;
    }> = [
      {
        expectedApproveName: "Approve & install",
        expectedDenyName: "Don't install",
        label: "string elevated_tools under declared status",
        parentAction: "skill_install",
        review: { ...validBase, elevated_tools: "Bash" },
      },
      {
        expectedApproveName: "Approve & install",
        expectedDenyName: "Don't install",
        label: "string allowed_tools under empty status",
        parentAction: "skill_install",
        review: {
          ...validBase,
          allowed_tools: "Bash",
          allowed_tools_status: "empty",
        },
      },
      {
        expectedApproveName: "Approve & install",
        expectedDenyName: "Don't install",
        label: "disjoint elevated_tools not in allowed_tools",
        parentAction: "skill_install",
        review: {
          ...validBase,
          allowed_tools: ["Read"],
          allowed_tools_status: "elevated",
          elevated_tools: ["Bash"],
        },
      },
      {
        directView: true,
        expectedApproveName: "Approve",
        expectedDenyName: "Deny",
        label: "unknown parent action with valid review action",
        parentAction: "skill_unknown",
        review: { ...validBase },
      },
      {
        expectedApproveName: "Approve & install",
        expectedDenyName: "Don't install",
        label: "whitespace-padded 64-hex digest",
        parentAction: "skill_install",
        review: { ...validBase, package_sha256: ` ${"a".repeat(64)} ` },
      },
    ];

    for (const testCase of negativeCases) {
      resetApprovalUxStoreForTest();
      const scopeKey = makeApprovalUxScopeKey("tenant_acme", "room_1");
      const unregisterHost = registerApprovalUxHost(scopeKey);
      const onDecision = vi.fn();
      const card = makeSkillCard(
        testCase.review,
        testCase.parentAction as "skill_install",
      );

      try {
        if (testCase.directView) {
          render(
            <StrictMode>
              <ApprovalUxCardProvider
                card={card}
                currentActorId={sponsor.id}
                forceActive
                roomId="room_1"
                tenantId="tenant_acme"
              >
                <SkillReviewDecision
                  agentName="Nova"
                  card={card}
                  decision={{
                    canDecide: true,
                    card,
                    currentCard: () => card,
                    error: "",
                    isCurrent: () => true,
                    owner: true,
                    submit: async (input) => {
                      onDecision({
                        decision: input.decision,
                        expectedVersion: card.version,
                        requestId: card.decision_id,
                      });
                      return true;
                    },
                    submitting: false,
                  }}
                  onOpenChange={() => undefined}
                  open={false}
                  review={card.agent_change!.skill_review!}
                />
              </ApprovalUxCardProvider>
            </StrictMode>,
          );
        } else {
          render(
            <StrictMode>
              <RoomMessageCard
                card={card}
                currentActorId={sponsor.id}
                messageId={`msg_${testCase.label}`}
                onDecision={onDecision}
                roomId="room_1"
                tenantId="tenant_acme"
              />
            </StrictMode>,
          );
        }

        expect(
          await screen.findByTestId("skill-confirm-incomplete-warning"),
        ).toHaveAttribute("role", "alert");

        const approveButton = screen.getByRole("button", {
          name: testCase.expectedApproveName,
        });
        expect(approveButton).toBeDisabled();
        fireEvent.click(approveButton);
        expect(onDecision).not.toHaveBeenCalled();

        // Registered keyboard shortcut action for approve MUST be disabled and no-op.
        await waitFor(() => {
          const registered = getActiveApprovalCard(scopeKey);
          const approveShortcut = registered?.actions.find(
            (action) => action.kind === "approve",
          );
          expect(approveShortcut?.disabled).toBe(true);
        });
        const approveShortcut = getActiveApprovalCard(scopeKey)?.actions.find(
          (action) => action.kind === "approve",
        );
        approveShortcut?.invoke();
        expect(onDecision).not.toHaveBeenCalled();

        // Decline remains clickable when canDecide is true.
        fireEvent.click(
          screen.getByRole("button", { name: testCase.expectedDenyName }),
        );
        expect(onDecision).toHaveBeenCalledTimes(1);
        expect(onDecision).toHaveBeenCalledWith(
          expect.objectContaining({ decision: "deny" }),
        );
      } finally {
        unregisterHost();
        cleanup();
      }
    }
  });

  it("uses plain permission wording without developer jargon and gates decline guidance on canDecide", async () => {
    const degradedReview = {
      allowed_tools: null as unknown as string[],
      allowed_tools_status: "scoped" as unknown as "declared",
      elevated_tools: null as unknown as string[],
      package_sha256: null as unknown as string,
    };

    // Pending (canDecide=true): plain language, no "metadata", includes decline guidance.
    render(
      <StrictMode>
        <RoomMessageCard
          card={makeSkillCard(degradedReview)}
          currentActorId={sponsor.id}
          messageId="msg_copy_pending"
          onDecision={vi.fn()}
          roomId="room_1"
          tenantId="tenant_acme"
        />
      </StrictMode>,
    );

    const summary = await screen.findByTestId("skill-confirm-review-summary");
    expect(summary.textContent?.toLowerCase()).not.toContain("metadata");
    expect(
      screen.getByTestId("skill-confirm-incomplete-warning").textContent,
    ).toContain("You can still decline");
    cleanup();

    // Historical succeeded and denied cards (canDecide=false): never promises unavailable decline action.
    for (const terminalStatus of ["succeeded", "denied"] as const) {
      const card: DecisionMessageCard = {
        ...makeSkillCard(degradedReview),
        status: terminalStatus,
      };
      render(
        <StrictMode>
          <RoomMessageCard
            card={card}
            currentActorId={sponsor.id}
            messageId={`msg_copy_${terminalStatus}`}
            onDecision={vi.fn()}
            roomId="room_1"
            tenantId="tenant_acme"
          />
        </StrictMode>,
      );

      const warning = await screen.findByTestId(
        "skill-confirm-incomplete-warning",
      );
      expect(warning.textContent).not.toContain("You can still decline");
      expect(
        screen
          .getByTestId("skill-confirm-review-summary")
          .textContent?.toLowerCase(),
      ).not.toContain("metadata");
      cleanup();
    }
  });
});
