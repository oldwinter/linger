// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AdaptiveMessageBody } from "../adaptive-message-body";
import { InterfaceContext } from "../../interface-mode/workspace-context";
import { FollowupChipsStrip } from "./followup-chips-strip";
import {
  containsSensitiveCredential,
  extractFollowupChips,
  truncateCodePointsSafe,
} from "./followup-extractor";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeInterfaceContextValue(overrides: {
  readonly simple: boolean;
  readonly replyRhythm?: "concise" | "detailed";
}) {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    createRoom: () => undefined,
    direct: true,
    inChat: true,
    openActions: () => undefined,
    openSearch: () => undefined,
    openSettings: () => undefined,
    pending: 0,
    replyRhythm: overrides.replyRhythm ?? "concise",
    rooms: [],
    setReplyRhythm: () => undefined,
    simple: overrides.simple,
  } as unknown as React.ContextType<typeof InterfaceContext>;
}

function renderWithMode(
  ui: ReactNode,
  mode: {
    readonly simple: boolean;
    readonly replyRhythm?: "concise" | "detailed";
  },
) {
  return render(
    <InterfaceContext.Provider value={makeInterfaceContextValue(mode)}>
      {ui}
    </InterfaceContext.Provider>,
  );
}

describe("followup-extractor", () => {
  it("extracts unchecked task list items across -, *, + bullets while skipping checked items", () => {
    const body = [
      "Audit summary ready.",
      "",
      "- [x] Completed step that must be skipped",
      "- [X] Uppercase checked step skipped too",
      "- [ ] Review [canary dashboard](https://metrics.example.com/canary)",
      "* [ ] Run `pnpm verify:quick` on **web**",
      "+ [ ] Share release notes draft",
      "- [ ] Fourth item capped at 3",
    ].join("\n");

    const chips = extractFollowupChips(body);
    expect(chips).toHaveLength(3);
    expect(chips.map((c) => c.kind)).toEqual(["task", "task", "task"]);
    expect(chips.map((c) => c.label)).toEqual([
      "Review canary dashboard",
      "Run pnpm verify:quick on web",
      "Share release notes draft",
    ]);
  });

  it("does not scrape ordinary numbered prose lists into follow-up chips", () => {
    const body = [
      "Here is a concise summary of the benchmark findings across all three environments.",
      "Everything remained within memory and latency targets.",
      "",
      "1. Compare Brotli sizes against baseline",
      "2) Verify mobile 390px layout overflow",
      "3. Open the draft pull request for review",
      "4. Fourth step capped at 3",
    ].join("\n");

    expect(extractFollowupChips(body)).toEqual([]);
  });

  it("returns empty for ordinary prose, single numbered item, early TOC lists, and fenced code blocks", () => {
    expect(
      extractFollowupChips(
        "All checks passed cleanly. Let me know if you want to deploy next.",
      ),
    ).toEqual([]);

    expect(
      extractFollowupChips("Only one numbered line:\n1. Single step only"),
    ).toEqual([]);

    const earlyToc = [
      "1. Overview",
      "2. Architecture",
      "",
      "Detailed explanation paragraph. ".repeat(30),
    ].join("\n");
    expect(extractFollowupChips(earlyToc)).toEqual([]);

    const fencedOnly = [
      "Example snippet:",
      "```markdown",
      "- [ ] Inside backtick fence",
      "1. Numbered inside fence",
      "2. Second inside fence",
      "```",
      "~~~md",
      "- [ ] Inside tilde fence",
      "~~~",
      "Inline code `- [ ] not a list item` in prose.",
    ].join("\n");
    expect(extractFollowupChips(fencedOnly)).toEqual([]);
  });

  it("drops candidates containing sensitive credentials while keeping safe URLs and safe items", () => {
    const secretCases = [
      "Sync via Authorization: Bearer raw_opaque_tok_987654",
      "Fetch Authorization: Basic dXNlcjpwYXNz report",
      "Call Authorization: Token 9944abcdef endpoint",
      "Use Authorization = Bearer spaced_tok_111",
      "Rotate `sk-proj-secret1234567890` before deploy",
      "Revoke ghp_1234567890abcdef and gho_abcdef123456 and ghs_987654321",
      "Update xoxb-123-456-789 and xoxp-123-456-789",
      "Verify webhook whsec_abcdef987654321",
      "Check Google key AIzaSyD1234567890abcdef",
      "Compare sha256:deadbeef12345678 digest",
      "Decode eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.sig",
      "Check api_key live_key_999 right now",
      "Set password hunter2 in staging",
      "Export https://admin:superpass123@db.acme.example/export",
      "Click [DB dump](postgres://svc:s3cr3t@10.0.0.5:5432/prod?ssl=1)",
    ];

    for (const item of secretCases) {
      expect(containsSensitiveCredential(item), item).toBe(true);
      expect(extractFollowupChips(`- [ ] ${item}`), item).toEqual([]);
    }

    // Safe query-string email URL is NOT falsely dropped.
    const safeUrlBody =
      "- [ ] Read https://docs.acme.example/guide?contact=alice@acme.example safely";
    const safeChips = extractFollowupChips(safeUrlBody);
    expect(safeChips).toHaveLength(1);
    expect(safeChips[0]!.label).toContain("Read https://docs.acme.example");
  });

  it("blocks glued env-vars, header:value pairs, colon-less PAT URLs, and query-param / Markdown-link secrets while allowing safe pairs", () => {
    const bypassCases = [
      "Export OPENAI_API_KEY=sk-proj-abc1234567890",
      "Set GITHUB_TOKEN=ghp_1234567890abcdef in CI",
      "Configure AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
      "Rotate STRIPE_KEY=rk_live_51N9x8y7z6w5v4u3t",
      "Update WEBHOOK_SIGNING=whsec_abcdef987654321",
      "Verify MY_JWT=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig",
      "Check MY_SECRET=supersecretvalue before rollout",
      "Update DB_PASSWORD=hunter2 in vault",
      "Pass X-Custom:sk-proj-secret1234567890 header",
      "Verify sha256=deadbeef12345678 checksum",
      "Check sha1=0123456789abcdef and sha512=fedcba9876543210",
      "Inspect X-Hub-Signature-256:sha256=deadbeef12345678",
      'Set OPENAI_API_KEY="sk-proj-quoted123456"',
      "Run (GITHUB_TOKEN=ghp_wrapped1234567890) check",
      "Check DB_PASSWORD='hunter2'; in staging",
      "Set API_TOKEN=abc12345 and ACCESS_SECRET=xyz98765",
      "Update PRIVATE_KEY=myprivkeyvalue and AUTH_CREDENTIAL=credval123",
      "Send X-Auth-Token:abc12345 or X-Api-Key:abc12345",
      "Clone https://ghp_1234567890abcdef@github.com/org/repo.git",
      "Call https://sk-proj-secret123456@api.example.com/v1",
      "Clone https://github_pat_11ABCDEF012345@github.com/org/repo.git",
      "Clone https://glpat-abcdef1234567890@gitlab.com/org/repo.git",
      "Fetch https://x-access-token:tok12345@github.com/org/repo.git",
      "Open [prod link](https://api.example.com/hook?key=whsec_1234567890)",
      "Inspect [doc](https://api.example.com/v1?auth=eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sig)",
      "Fetch https://api.example.com/v1?p=sk-proj-secret123456",
      "Fetch https://api.example.com/v1?q=ghp_1234567890abcdef",
      "Check https://api.example.com/v1?sig=9f86d081884c7d65",
    ];

    for (const item of bypassCases) {
      expect(containsSensitiveCredential(item), item).toBe(true);
      expect(extractFollowupChips(`- [ ] ${item}`), item).toEqual([]);
    }

    const safeCases = [
      "Check https://example.com/support?contact=alice@acme.example&page=2&tab=overview",
      "Inspect [status](https://example.com/runs?env=prod&limit=10)",
      "Clone ssh://git@github.com/org/repo cleanly",
      "Run checks with mode=strict and timeout=30s",
      "Confirm step:1 on port=8080 with env=staging and status:ready",
    ];

    for (const item of safeCases) {
      expect(containsSensitiveCredential(item), item).toBe(false);
      expect(extractFollowupChips(`- [ ] ${item}`), item).toHaveLength(1);
    }
  });

  it("tracks long-message (> 24 KB) fence state before tail scan so open fences never leak chips", () => {
    const longFiller = "const fillerLine = 'ordinary code line';\n".repeat(700);
    expect(longFiller.length).toBeGreaterThan(24_000);

    const openLongFence = [
      "```markdown",
      longFiller,
      "- [ ] Inside unclosed long code fence",
      "```",
    ].join("\n");
    expect(extractFollowupChips(openLongFence)).toEqual([]);

    const closedThenTask = [
      "```markdown",
      "short code block",
      "```",
      longFiller,
      "- [ ] Legitimate task after long prose",
    ].join("\n");
    const chips = extractFollowupChips(closedThenTask);
    expect(chips).toHaveLength(1);
    expect(chips[0]!.label).toBe("Legitimate task after long prose");
  });

  it("truncates safely by Unicode code point without splitting non-BMP UTF-16 surrogate pairs", () => {
    const emojiBlock = "\u{1F680}\u{1F4CC}\u2705\u{1F6E1}\uFE0F";
    const longTask = `${"A".repeat(29)}${emojiBlock}${"B".repeat(250)}`;
    const chips = extractFollowupChips(`- [ ] ${longTask}`);
    expect(chips).toHaveLength(1);
    const chip = chips[0]!;
    expect(hasLoneSurrogate(chip.label)).toBe(false);
    expect(hasLoneSurrogate(chip.prompt)).toBe(false);
    expect([...chip.label].length).toBeLessThanOrEqual(33);
    expect([...chip.prompt].length).toBeLessThanOrEqual(241);
    expect(chip.label.endsWith("\u2026")).toBe(true);
    expect(chip.prompt.endsWith("\u2026")).toBe(true);

    // Pre-existing lone surrogate is stripped cleanly.
    const withLone = `Hello\uD800World${emojiBlock}`;
    const cleaned = truncateCodePointsSafe(withLone, 12);
    expect(hasLoneSurrogate(cleaned)).toBe(false);
  });

  it("runs in strict O(n) linear time (< 50 ms) on 10,000-character adversarial inputs", () => {
    const fencedAdversarial = `${"```markdown\n- [ ] fenced\n```\n".repeat(400)}ordinary prose`;
    const adversarial = [
      `${"[a](b".repeat(2_000)}\n- [ ] ${"(".repeat(2_000)}[x](y`,
      `- [ ] ${"`".repeat(10_000)}`,
      `${"1. ".repeat(3_500)}\n${" ".repeat(2_000)}`,
      `https://${"u".repeat(4_000)}:${"p".repeat(4_000)}@${"h".repeat(2_000)}/x`,
      fencedAdversarial,
    ];

    for (const input of adversarial) {
      const start = performance.now();
      extractFollowupChips(input);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(50);
    }

    // Verify AdaptiveMessageBody skips fenced-only markers without loading chips.
    renderWithMode(
      <AdaptiveMessageBody
        authorKind="agent"
        body={fencedAdversarial}
        documentTitles={{}}
        hasCard={false}
        onOpenMessageFile={() => undefined}
        onQuickFollowUp={() => undefined}
      />,
      { simple: false },
    );
    expect(screen.queryByTestId("followup-chips-strip")).toBeNull();
  });
});

describe("FollowupChipsStrip & AdaptiveMessageBody integration", () => {
  const checklistBody = [
    "Release verification complete.",
    "",
    "- [ ] Review canary error rate",
    "- [ ] Draft changelog notes",
  ].join("\n");

  it("renders follow-up chips in Expert mode and Simple Detailed mode, filling draft only with scoped confirmation", async () => {
    const onQuickFollowUp = vi.fn();

    // Expert mode
    const { rerender } = renderWithMode(
      <AdaptiveMessageBody
        authorKind="agent"
        body={checklistBody}
        documentTitles={{}}
        hasCard={false}
        onOpenMessageFile={() => undefined}
        onQuickFollowUp={onQuickFollowUp}
      />,
      { simple: false },
    );

    const strip = await screen.findByTestId("followup-chips-strip");
    expect(strip).toBeVisible();
    const buttons = strip.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).not.toHaveAttribute("data-voice-risk");
    }

    fireEvent.click(buttons[0]!);
    expect(onQuickFollowUp).toHaveBeenCalledTimes(1);
    expect(onQuickFollowUp).toHaveBeenCalledWith("Review canary error rate");
    expect(buttons[0]).toHaveAttribute("data-followup-staged", "true");
    expect(screen.getByTestId("followup-chips-status")).toHaveTextContent(
      "Added to draft",
    );

    // Simple Detailed mode also mounts follow-up chips.
    rerender(
      <InterfaceContext.Provider
        value={makeInterfaceContextValue({
          simple: true,
          replyRhythm: "detailed",
        })}
      >
        <AdaptiveMessageBody
          authorKind="agent"
          body={checklistBody}
          documentTitles={{}}
          hasCard={false}
          onOpenMessageFile={() => undefined}
          onQuickFollowUp={onQuickFollowUp}
        />
      </InterfaceContext.Provider>,
    );

    expect(await screen.findByTestId("followup-chips-strip")).toBeVisible();
  });

  it("does not treat inline triple-backtick code lines as opening a fenced block in AdaptiveMessageBody", async () => {
    const onQuickFollowUp = vi.fn();
    const inlineTripleBacktickBody = [
      "```inline-code``` is a single-line inline code span.",
      "",
      "- [ ] Verify rollout metrics",
    ].join("\n");

    renderWithMode(
      <AdaptiveMessageBody
        authorKind="agent"
        body={inlineTripleBacktickBody}
        documentTitles={{}}
        hasCard={false}
        onOpenMessageFile={() => undefined}
        onQuickFollowUp={onQuickFollowUp}
      />,
      { simple: false },
    );

    const strip = await screen.findByTestId("followup-chips-strip");
    expect(strip).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Verify rollout metrics",
      }),
    ).toBeVisible();
  });

  it("suppresses follow-up chips when streaming, for human messages, card messages, prose, or read-only rooms", async () => {
    const onQuickFollowUp = vi.fn();

    const { rerender } = renderWithMode(
      <AdaptiveMessageBody
        authorKind="agent"
        body={checklistBody}
        documentTitles={{}}
        hasCard={false}
        onOpenMessageFile={() => undefined}
        onQuickFollowUp={onQuickFollowUp}
        streaming
      />,
      { simple: false },
    );
    expect(screen.queryByTestId("followup-chips-strip")).toBeNull();

    // Human message
    rerender(
      <InterfaceContext.Provider
        value={makeInterfaceContextValue({ simple: false })}
      >
        <AdaptiveMessageBody
          authorKind="human"
          body={checklistBody}
          documentTitles={{}}
          hasCard={false}
          onOpenMessageFile={() => undefined}
          onQuickFollowUp={onQuickFollowUp}
        />
      </InterfaceContext.Provider>,
    );
    expect(screen.queryByTestId("followup-chips-strip")).toBeNull();

    // Card message
    rerender(
      <InterfaceContext.Provider
        value={makeInterfaceContextValue({ simple: false })}
      >
        <AdaptiveMessageBody
          authorKind="agent"
          body={checklistBody}
          documentTitles={{}}
          hasCard
          onOpenMessageFile={() => undefined}
          onQuickFollowUp={onQuickFollowUp}
        />
      </InterfaceContext.Provider>,
    );
    expect(screen.queryByTestId("followup-chips-strip")).toBeNull();

    // Read-only room (`onQuickFollowUp` omitted)
    rerender(
      <InterfaceContext.Provider
        value={makeInterfaceContextValue({ simple: false })}
      >
        <AdaptiveMessageBody
          authorKind="agent"
          body={checklistBody}
          documentTitles={{}}
          hasCard={false}
          onOpenMessageFile={() => undefined}
        />
      </InterfaceContext.Provider>,
    );
    expect(screen.queryByTestId("followup-chips-strip")).toBeNull();

    // Ordinary narrative prose
    rerender(
      <InterfaceContext.Provider
        value={makeInterfaceContextValue({ simple: false })}
      >
        <AdaptiveMessageBody
          authorKind="agent"
          body="Everything looks clean and ready for the team review."
          documentTitles={{}}
          hasCard={false}
          onOpenMessageFile={() => undefined}
          onQuickFollowUp={onQuickFollowUp}
        />
      </InterfaceContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("followup-chips-strip")).toBeNull();
    });
  });

  it("resets staged confirmation immediately on body switch and clears timer cleanly", () => {
    vi.useFakeTimers();
    const onQuickFollowUp = vi.fn();

    const firstBody = "- [ ] First message action\n- [ ] Second action";
    const secondBody = "- [ ] Different message action\n- [ ] Another step";

    const { rerender, unmount } = render(
      <FollowupChipsStrip body={firstBody} onQuickFollowUp={onQuickFollowUp} />,
    );

    const firstButton = screen.getByRole("button", {
      name: "First message action",
    });
    fireEvent.click(firstButton);
    expect(firstButton).toHaveAttribute("data-followup-staged", "true");
    expect(screen.getByTestId("followup-chips-status")).toHaveTextContent(
      "Added to draft",
    );

    // Switching body clears staged state immediately (zero cross-message leak).
    rerender(
      <FollowupChipsStrip
        body={secondBody}
        onQuickFollowUp={onQuickFollowUp}
      />,
    );
    const secondButton = screen.getByRole("button", {
      name: "Different message action",
    });
    expect(secondButton).not.toHaveAttribute("data-followup-staged");
    expect(screen.getByTestId("followup-chips-status")).toHaveTextContent("");

    // Clicking on the new message sets staged state and auto-clears after 1.4s.
    fireEvent.click(secondButton);
    expect(secondButton).toHaveAttribute("data-followup-staged", "true");
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    expect(secondButton).not.toHaveAttribute("data-followup-staged");
    expect(screen.getByTestId("followup-chips-status")).toHaveTextContent("");

    // Unmount with pending timer leaves zero active timers.
    fireEvent.click(secondButton);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renders FollowupChipsStrip only on the latest Agent message inside a timeline and updates when a newer message arrives", async () => {
    const onQuickFollowUp = vi.fn();
    const olderBody = "- [ ] Older action";
    const latestBody = "- [ ] Latest action";

    const { rerender } = render(
      <div data-latest-agent-message-id="msg-2">
        <div data-message-id="msg-1">
          <FollowupChipsStrip
            body={olderBody}
            onQuickFollowUp={onQuickFollowUp}
          />
        </div>
        <div data-message-id="msg-2">
          <FollowupChipsStrip
            body={latestBody}
            onQuickFollowUp={onQuickFollowUp}
          />
        </div>
      </div>,
    );

    expect(screen.getAllByTestId("followup-chips-strip")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Latest action" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Older action" })).toBeNull();

    // When a newer Agent message arrives, msg-2 hides and msg-3 renders.
    rerender(
      <div data-latest-agent-message-id="msg-3">
        <div data-message-id="msg-1">
          <FollowupChipsStrip
            body={olderBody}
            onQuickFollowUp={onQuickFollowUp}
          />
        </div>
        <div data-message-id="msg-2">
          <FollowupChipsStrip
            body={latestBody}
            onQuickFollowUp={onQuickFollowUp}
          />
        </div>
        <div data-message-id="msg-3">
          <FollowupChipsStrip
            body="- [ ] Brand new step"
            onQuickFollowUp={onQuickFollowUp}
          />
        </div>
      </div>,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId("followup-chips-strip")).toHaveLength(1);
      expect(
        screen.getByRole("button", { name: "Brand new step" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Latest action" }),
      ).toBeNull();
    });
  });
});
