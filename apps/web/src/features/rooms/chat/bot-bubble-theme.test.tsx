import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ActorAvatarImageProvider } from "../members/actor-avatar-image";
import {
  AGENT_AVATAR_KEYS,
  agentAvatarAppearance,
} from "../members/agent-avatar";
import {
  computeBotBubblePalette,
  resolveTargetBotForMessage,
} from "./bot-bubble-theme";
import { MessageRow, PendingMessageRow } from "./message-row";

function parseRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/u, "");
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function luminance(hex: string): number {
  const [r, g, b] = parseRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(bgHex: string, fgHex: string): number {
  const l1 = luminance(bgHex);
  const l2 = luminance(fgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function compositeRgbaOverHex(rgba: string, bgHex: string): string {
  const match =
    /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/u.exec(
      rgba.trim(),
    );
  if (!match) {
    throw new Error(`Expected rgba() codeBg, received: ${rgba}`);
  }
  const [br, bg, bb] = parseRgb(bgHex);
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  const alpha = Number(match[4]);
  const toHex = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value)))
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  return `#${toHex(br * (1 - alpha) + r * alpha)}${toHex(bg * (1 - alpha) + g * alpha)}${toHex(bb * (1 - alpha) + b * alpha)}`;
}

describe("bot-bubble-theme", () => {
  it("resolves target bot from direct peer, mentioned agent, or reference segment", () => {
    const fox = {
      id: "actor_fox",
      kind: "agent" as const,
      display_name: "Fox",
    };
    const human = {
      id: "actor_me",
      kind: "human" as const,
      display_name: "Me",
    };

    expect(resolveTargetBotForMessage({ directAgentPeer: fox })).toEqual({
      id: "actor_fox",
      displayName: "Fox",
    });

    expect(
      resolveTargetBotForMessage({
        mentions: [human, fox],
      }),
    ).toEqual({
      id: "actor_fox",
      displayName: "Fox",
    });

    expect(
      resolveTargetBotForMessage({
        segments: [
          {
            type: "reference",
            target_type: "agent",
            target: "actor_fox",
            content: "@Fox",
          },
        ],
        actorDisplayNames: { actor_fox: "Fox Scout" },
      }),
    ).toEqual({
      id: "actor_fox",
      displayName: "Fox Scout",
    });

    expect(
      resolveTargetBotForMessage({
        mentions: [human],
        segments: [{ type: "text", content: "Hello team" }],
      }),
    ).toBeUndefined();
  });

  it("maintains WCAG AA text contrast across all 24 curated bot colors in both light and dark modes", () => {
    for (const key of AGENT_AVATAR_KEYS) {
      const { color } = agentAvatarAppearance(key);
      for (const theme of ["light", "dark"] as const) {
        const palette = computeBotBubblePalette(color, theme);
        expect(palette).toBeDefined();
        const ratio = contrastRatio(palette!.background, palette!.text);
        expect(
          ratio,
          `${key} (${color}) in ${theme} mode -> bg=${palette!.background} text=${palette!.text} ratio=${ratio.toFixed(2)}`,
        ).toBeGreaterThanOrEqual(4.5);
        const compositedCodeHex = compositeRgbaOverHex(
          palette!.codeBg,
          palette!.background,
        );
        const codeRatio = contrastRatio(compositedCodeHex, palette!.text);
        expect(
          codeRatio,
          `${key} (${color}) inline code in ${theme} mode -> codeBg=${palette!.codeBg} composited=${compositedCodeHex} text=${palette!.text} ratio=${codeRatio.toFixed(2)}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("maintains WCAG AA inline-code contrast for pastel, mid-tone, and extreme custom colors in both light and dark modes", () => {
    const customColors = [
      "#356B70",
      "#BA4734",
      "#E6D1CE",
      "#FFFFFF",
      "#000000",
      "#777777",
      "#808080",
      "#00FF00",
      "#FFFF00",
      "#FF00FF",
    ];
    for (const color of customColors) {
      for (const theme of ["light", "dark"] as const) {
        const palette = computeBotBubblePalette(color, theme);
        expect(palette).toBeDefined();
        const textRatio = contrastRatio(palette!.background, palette!.text);
        expect(
          textRatio,
          `${color} text in ${theme} mode -> bg=${palette!.background} text=${palette!.text} ratio=${textRatio.toFixed(2)}`,
        ).toBeGreaterThanOrEqual(4.5);
        const compositedCodeHex = compositeRgbaOverHex(
          palette!.codeBg,
          palette!.background,
        );
        const codeRatio = contrastRatio(compositedCodeHex, palette!.text);
        expect(
          codeRatio,
          `${color} inline code in ${theme} mode -> codeBg=${palette!.codeBg} composited=${compositedCodeHex} text=${palette!.text} ratio=${codeRatio.toFixed(2)}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("adds a subtle outline for very light custom colors in light mode and tames neon colors in dark mode", () => {
    const whiteLight = computeBotBubblePalette("#FFFFFF", "light")!;
    expect(whiteLight.tone).toBe("light");
    expect(whiteLight.text).toBe("#1A1A16");
    expect(whiteLight.border).not.toBe("none");

    const whiteDark = computeBotBubblePalette("#FFFFFF", "dark")!;
    expect(whiteDark.background).not.toBe("#FFFFFF");
    expect(
      contrastRatio(whiteDark.background, whiteDark.text),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("applies the bot primary color to own MessageRow and PendingMessageRow bubbles", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor: {
            id: "actor_pelican",
            tenant_id: "tenant_1",
            kind: "agent",
            display_name: "Pelican",
            created_at: "2026-09-20T00:00:00Z",
          },
          agent_management_id: "mgmt_pelican",
          agent_type: "general",
          avatar_key: "image:AC5E4F",
          avatar_image_url:
            "/v0/tenants/tenant_1/agents/actor_pelican/avatar-image?v=1",
          configuration_revision: 1,
          created_at: "2026-09-20T00:00:00Z",
          created_by: {
            id: "actor_human",
            tenant_id: "tenant_1",
            kind: "human",
            display_name: "Owner",
          },
          description: "",
          instructions: "Help out.",
          runtime: {
            model: "gpt-5",
            placement: {
              computer_id: "comp_1",
              local_runtime_type: "codex",
              workspace_grant_id: "grant_1",
            },
          },
          skill_bindings: [],
          updated_at: "2026-09-20T00:00:00Z",
          visibility_scope: "sponsor",
        },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const peer = {
      id: "actor_pelican",
      tenant_id: "tenant_1",
      kind: "agent" as const,
      display_name: "Pelican",
    };

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ActorAvatarImageProvider
            identity={{
              account: {
                id: "acct_1",
                email: "owner@example.test",
                created_at: "2026-09-20T00:00:00Z",
              },
              actors: [
                {
                  id: "actor_human",
                  tenant_id: "tenant_1",
                  kind: "human",
                  display_name: "Owner",
                  created_at: "2026-09-20T00:00:00Z",
                },
              ],
            }}
            tenantId="tenant_1"
          >
            <MessageRow
              actorDisplayNames={{
                actor_human: "Owner",
                actor_pelican: "Pelican",
              }}
              currentActorId="actor_human"
              directAgentPeer={peer}
              documentMetadata={{}}
              documentTitles={{}}
              message={{
                id: "msg_1",
                room_id: "room_1",
                tenant_id: "tenant_1",
                author: {
                  id: "actor_human",
                  tenant_id: "tenant_1",
                  kind: "human",
                  display_name: "Owner",
                },
                message_kind: "conversation",
                attachments: [],
                raw_message: "Check deployment status",
                segments: [
                  { type: "text", content: "Check deployment status" },
                ],
                created_at: "2026-09-20T00:01:00Z",
                reactions: [],
              }}
              onCardDecision={vi.fn()}
              onOpenArtifact={vi.fn()}
              onOpenMessageFile={vi.fn()}
              onOpenProfile={vi.fn()}
              tenantId="tenant_1"
              workspaceAgentIds={new Set(["actor_pelican"])}
            />
            <PendingMessageRow
              actorId="actor_human"
              actorName="Owner"
              directAgentPeer={peer}
              message={{
                attachments: [],
                body: "Sending right now",
                clientId: "pending_1",
                contextMessages: [],
                createdAt: Date.parse("2026-09-20T00:02:00Z"),
                mentions: [],
                status: "sending",
              }}
              onCancel={vi.fn()}
              onOpenProfile={vi.fn()}
              onRetry={vi.fn()}
              startsGroup={false}
            />
          </ActorAvatarImageProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const bubbles = container.querySelectorAll<HTMLElement>(
        '.room-message-bubble[data-bot-bubble="true"]',
      );
      expect(bubbles).toHaveLength(2);
      expect(bubbles[0]!.style.getPropertyValue("--bot-bubble-bg")).toBe(
        "#AC5E4F",
      );
      expect(bubbles[1]!.style.getPropertyValue("--bot-bubble-bg")).toBe(
        "#AC5E4F",
      );
    });
  });
});
